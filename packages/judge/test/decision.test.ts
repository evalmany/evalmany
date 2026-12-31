import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  type DecisionAnswer,
  type DecisionClient,
  type DecisionReply,
  type DecisionRequest,
  defineEval,
  fromDecisionFunction,
  infrastructureError,
  isInfrastructureError,
  jsonlSink,
  runEval,
} from '@evalmany/core';
import { describe, expect, it } from 'vitest';
import {
  calibrate,
  type DecisionJudgeOptions,
  type DecisionJudgeQuestion,
  decisionJudge,
} from '../src/index.js';
import { openaiDecisions } from '../src/openai.js';
import { typesafeDecisions } from '../src/typesafe.js';
import { aCase, fakeContext } from './helpers.js';

interface Row {
  id: string;
  answers: DecisionAnswer[];
  value: number;
  pass: boolean;
  confidence: number;
  reason: string;
  strict?: boolean;
}
interface Fixture {
  questions: DecisionJudgeQuestion[];
  questionsHash: string;
  choiceCreditRead: {
    first: number;
    later: number;
    invalidFirst: [number, number];
    answer: DecisionAnswer;
  };
  unreadableReply: { fields: ('model' | 'answers')[]; inputTokens: number; message: string };
  cases: Row[];
  emptyApplicable: {
    questions: DecisionJudgeQuestion[];
    answers: DecisionAnswer[];
    value: number;
    reason: string;
  };
  invalidAnswers: DecisionAnswer[][];
  invalidDistributions: { questions: DecisionJudgeQuestion[]; answers: DecisionAnswer[] }[];
  invalidConfidences: unknown[];
  distributionTotals: { id: string; values: number[]; valid: boolean }[];
  invalidQuestionText: { question: DecisionJudgeQuestion; path: string }[];
  invalidProviderUsages: unknown[];
  invalidProviderUsageJson: string[];
  validProviderUsages: unknown[];
  openaiScoreReplies: { id: string; bodyText: string }[];
  openaiStates: { state: DecisionRequest['state']; part: unknown }[];
  wire: {
    request: DecisionRequest;
    typesafeRequest: unknown;
    typesafeReply: unknown;
    openaiRequest: unknown;
    openaiReply: unknown;
    reply: DecisionReply;
  };
}
const fixture = JSON.parse(
  readFileSync(new URL('../../../spec/fixtures/decisions/cases.json', import.meta.url), 'utf8'),
) as Fixture;
const one: DecisionJudgeQuestion[] = [{ kind: 'yesNo', text: 'Useful?' }];
const answer: DecisionAnswer = { kind: 'yesNo', name: 'q1', probability: 0.8 };
const model = (answers: DecisionAnswer[], requests: DecisionRequest[] = []): DecisionClient =>
  fromDecisionFunction('fake:model', (request) => {
    requests.push(request);
    return { model: 'snapshot', answers, usage: { inputTokens: 3, outputTokens: 1 } };
  });
const score = async (client: DecisionClient, options: Partial<DecisionJudgeOptions> = {}) => {
  const ctx = fakeContext();
  const judge = decisionJudge({ decisions: client, questions: one, ...options });
  const result = await judge.score({
    evalCase: { id: 'case', input: 'hello', expected: 'secret' },
    output: 'world',
    ctx,
  });
  return { result, ctx, judge };
};

describe('shared decision scoring contract', () => {
  for (const row of fixture.cases)
    it(row.id, async () => {
      const requests: DecisionRequest[] = [];
      const { result, ctx } = await score(model(row.answers, requests), {
        questions: fixture.questions,
        strict: row.strict,
      });
      expect(result.value).toBeCloseTo(row.value, 12);
      expect(result.pass).toBe(row.pass);
      expect(result.reason).toBe(row.reason);
      const data = result.data as {
        questions: { value: number | null; applicable: boolean; passed?: boolean | null }[];
        confidence: number;
        judge: Record<string, string>;
      };
      expect(data.confidence).toBeCloseTo(row.confidence, 12);
      if (row.strict) expect(data).not.toHaveProperty('threshold');
      else expect(data).toHaveProperty('threshold', 0.5);
      expect(data.questions).toHaveLength(3);
      expect(data.questions[2]?.applicable).toBe(row.id !== 'not-applicable');
      if (row.strict)
        expect(data.questions.map((q) => q.passed)).toEqual(
          row.pass ? [true, true, true] : [true, false, true],
        );
      expect(data.judge).toMatchObject({
        model: 'fake:model',
        replyModel: 'snapshot',
        template: 'decision@1',
      });
      expect(data.judge['questionsHash']).toBe(fixture.questionsHash);
      expect(requests).toHaveLength(1);
      expect(requests[0]?.state).toEqual({ input: 'hello', output: 'world' });
      expect(ctx.usage).toEqual([{ inputTokens: 3, outputTokens: 1 }]);
    });
  it('gives one when no question applies, including strict mode', async () => {
    for (const strict of [false, true]) {
      const row = fixture.emptyApplicable;
      const { result } = await score(model(row.answers), { questions: row.questions, strict });
      expect(result.value).toBe(row.value);
      expect(result.pass).toBe(true);
      expect(result.reason).toBe(row.reason);
      const data = result.data as { questions: { value: unknown }[] };
      expect(data.questions[0]?.value).toBeNull();
    }
  });
  it('uses threshold only outside strict mode and selects explicit state and spans', async () => {
    const requests: DecisionRequest[] = [];
    const { result } = await score(model([answer], requests), {
      threshold: 0.9,
      state: (c, output, spans) => ({
        expected: c.expected as string,
        output: output as string,
        count: spans.length,
      }),
    });
    expect(result.pass).toBe(false);
    expect(requests[0]?.state).toEqual({ expected: 'secret', output: 'world', count: 0 });
    expect((await score(model([answer]), { strict: true, threshold: 1 })).result.pass).toBe(true);
  });
  it('handles large and tiny positive weights without overflow', async () => {
    const questions: DecisionJudgeQuestion[] = [
      { kind: 'yesNo', text: 'A', weight: 1e308 },
      { kind: 'yesNo', text: 'B', weight: 1e308 },
    ];
    const replies: DecisionAnswer[] = [answer, { kind: 'yesNo', name: 'q2', probability: 0.2 }];
    expect((await score(model(replies), { questions })).result.value).toBeCloseTo(0.5);
  });
  it('grades and records the choice credit read during validation', async () => {
    const { first, later, answer: choiceAnswer } = fixture.choiceCreditRead;
    let reads = 0;
    const options = {
      bad: 0,
      get good() {
        return reads++ === 0 ? first : later;
      },
    };
    const { result } = await score(model([choiceAnswer]), {
      questions: [{ kind: 'choice', text: 'Which outcome?', options }],
    });
    expect(result).toMatchObject({
      pass: false,
      value: first,
      data: { questions: [{ value: first }] },
    });
    expect(reads).toBe(1);
  });
  it('reports the invalid choice credit without rereading it', () => {
    const [invalid, valid] = fixture.choiceCreditRead.invalidFirst;
    let reads = 0;
    const options = {
      bad: 0,
      get good() {
        return reads++ === 0 ? invalid : valid;
      },
    };
    const requests: DecisionRequest[] = [];
    expect(() =>
      decisionJudge({
        decisions: model([], requests),
        questions: [{ kind: 'choice', text: 'Which outcome?', options }],
      }),
    ).toThrow(/got .*good.*2/);
    expect(reads).toBe(1);
    expect(requests).toHaveLength(0);
  });
});

describe('validation and errors', () => {
  const invalid: [string, unknown][] = [
    ['decisions', null],
    ['questions', []],
    ['name', ''],
    ['version', ''],
    ['state', 3],
    ['threshold', -1],
    ['threshold', NaN],
    ['strict', 'true'],
  ];
  for (const [key, value] of invalid)
    it(`rejects ${key}: ${String(value)}`, () => {
      expect(() =>
        decisionJudge({
          decisions: model([answer]),
          questions: one,
          [key]: value,
        } as DecisionJudgeOptions),
      ).toThrow(key === 'threshold' ? 'threshold must be a finite number from 0 to 1' : key);
    });
  const badQuestions: unknown[] = [
    {},
    { kind: 'yesNo', text: '' },
    { kind: 'yesNo', text: 'x', weight: 0 },
    { kind: 'yesNo', text: 'x', weight: Infinity },
    { kind: 'yesNo', text: 'x', typo: 1 },
    { kind: 'score', text: 'x', levels: ['a'] },
    { kind: 'score', text: 'x', levels: ['a', 'a'] },
    { kind: 'score', text: 'x', levels: Array.from({ length: 11 }, (_, i) => String(i)) },
    { kind: 'choice', text: 'x', options: { a: 2, b: 0 } },
    { kind: 'choice', text: 'x', options: { a: 1 } },
    { kind: 'choice', text: 'x', options: { '': 1, b: 0 } },
  ];
  it.each(badQuestions)('rejects an invalid question %#', (q) => {
    expect(() =>
      decisionJudge({ decisions: model([answer]), questions: [q] } as DecisionJudgeOptions),
    ).toThrow('questions[0]');
  });
  it('rejects sparse decision levels before calling the client', () => {
    const levels: string[] = [];
    levels[1] = 'best';
    const requests: DecisionRequest[] = [];
    expect(() =>
      decisionJudge({
        decisions: model([], requests),
        questions: [{ kind: 'score', text: 'Grade?', levels }],
      }),
    ).toThrow('questions[0].levels[0]');
    expect(requests).toHaveLength(0);
  });
  it('rejects sparse decision questions before calling the client', () => {
    const questions: DecisionJudgeQuestion[] = [];
    questions[1] = { kind: 'yesNo', text: 'Useful?' };
    const requests: DecisionRequest[] = [];
    expect(() => decisionJudge({ decisions: model([], requests), questions })).toThrow(
      'questions[0]',
    );
    expect(requests).toHaveLength(0);
  });
  it('rejects a question array shortened during a read before calling the client', () => {
    const first = { kind: 'yesNo', text: 'Useful?' } as const;
    const questions: DecisionJudgeQuestion[] = [first, { kind: 'yesNo', text: 'Clear?' }];
    Object.defineProperty(questions, '0', {
      get() {
        questions.length = 1;
        return first;
      },
    });
    const requests: DecisionRequest[] = [];
    expect(() =>
      decisionJudge({ decisions: model([answer], requests), questions, strict: true }),
    ).toThrow('questions[1]');
    expect(requests).toHaveLength(0);
  });
  it('rejects a score level array shortened during a read before calling the client', () => {
    const levels = ['worst', 'best'];
    Object.defineProperty(levels, '0', {
      get() {
        levels.length = 1;
        return 'worst';
      },
    });
    const requests: DecisionRequest[] = [];
    expect(() =>
      decisionJudge({
        decisions: model([], requests),
        questions: [{ kind: 'score', text: 'Grade?', levels }],
      }),
    ).toThrow('questions[0].levels[1]');
    expect(requests).toHaveLength(0);
  });
  it.each([NaN, 2.5, 2 ** 32])('rejects a reported length of %s for questions', (length) => {
    const requests: DecisionRequest[] = [];
    const questions = new Proxy(one, {
      get: (target, key) => (key === 'length' ? length : Reflect.get(target, key)),
    });
    expect(() =>
      decisionJudge({ decisions: model([], requests), questions, strict: true }),
    ).toThrow('questions must be a nonempty array');
    expect(requests).toHaveLength(0);
  });
  it.each([NaN, 2.5, 2 ** 32])('rejects a reported length of %s for levels', (length) => {
    const requests: DecisionRequest[] = [];
    const levels = new Proxy(['worst', 'best'], {
      get: (target, key) => (key === 'length' ? length : Reflect.get(target, key)),
    });
    expect(() =>
      decisionJudge({
        decisions: model([], requests),
        questions: [{ kind: 'score', text: 'Grade?', levels }],
        strict: true,
      }),
    ).toThrow('questions[0].levels must have');
    expect(requests).toHaveLength(0);
  });
  it('rejects unknown top-level options', () => {
    expect(() =>
      decisionJudge({
        decisions: model([answer]),
        questions: one,
        typo: 1,
      } as DecisionJudgeOptions),
    ).toThrow('typo');
  });
  it('rejects the former client option', () => {
    const options = { client: model([answer]), questions: one };
    expect(() => decisionJudge(options as unknown as DecisionJudgeOptions)).toThrow(/client/);
  });
  it('rejects each shared invalid reply as infrastructure', async () => {
    for (const [index, replies] of fixture.invalidAnswers.entries()) {
      const questions = index === 1 ? fixture.questions : one;
      const error = await score(model(replies), { questions }).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(isInfrastructureError(error)).toBe(true);
    }
    for (const row of fixture.invalidDistributions) {
      const error = await score(model(row.answers), { questions: row.questions }).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(isInfrastructureError(error)).toBe(true);
    }
  });
  it('rejects duplicate, malformed distributions, option sets and confidence', async () => {
    const cases: [DecisionJudgeQuestion[], unknown[]][] = [
      [one, [answer, answer]],
      [
        [{ kind: 'score', text: 'x', levels: ['a', 'b'] }],
        [{ kind: 'score', name: 'q1', probabilities: [0.1, 0.2] }],
      ],
      [
        [{ kind: 'score', text: 'x', levels: ['a', 'b'] }],
        [{ kind: 'score', name: 'q1', probabilities: [0.5, NaN] }],
      ],
      [
        [{ kind: 'choice', text: 'x', options: { a: 1, b: 0 } }],
        [{ kind: 'choice', name: 'q1', probabilities: { a: 1, c: 0 } }],
      ],
      [
        [{ kind: 'choice', text: 'x', options: { a: 1, b: 0 } }],
        [{ kind: 'choice', name: 'q1', probabilities: { a: 1, b: 0 }, confidence: 2 }],
      ],
    ];
    for (const [questions, replies] of cases) {
      const error = await score(model(replies as DecisionAnswer[]), { questions }).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(isInfrastructureError(error)).toBe(true);
    }
  });
  it.each(['score', 'choice'] as const)(
    'validates the original %s question after the client mutates its request',
    async (kind) => {
      const questions: DecisionJudgeQuestion[] =
        kind === 'score'
          ? [
              {
                kind,
                text: 'Grade?',
                levels: Array.from({ length: 10 }, (_, index) => `level ${index}`),
              },
            ]
          : [{ kind, text: 'Pick?', options: { a: 0, b: 1 } }];
      let mutated = false;
      const mutatingClient = fromDecisionFunction('fake:mutating', (request): DecisionReply => {
        const question = request.questions[0];
        let reply: DecisionAnswer;
        if (question?.kind === 'score') {
          (question.levels as string[]).splice(2);
          reply = { kind: 'score', name: 'q1', probabilities: [0.5, 0.5] };
        } else if (question?.kind === 'choice') {
          (question.options as string[]).splice(0, 1, 'intruder');
          reply = { kind: 'choice', name: 'q1', probabilities: { intruder: 0.5, b: 0.5 } };
        } else {
          throw new Error('the fixture must ask a score or choice question');
        }
        mutated = true;
        return { model: 'snapshot', answers: [reply], usage: { inputTokens: 3, outputTokens: 1 } };
      });
      const ctx = fakeContext();
      const judge = decisionJudge({ decisions: mutatingClient, questions });
      await expect(
        judge.score({
          evalCase: { id: 'mutation', input: 'request' },
          output: 'answer',
          ctx,
        }),
      ).rejects.toThrow(kind === 'score' ? 'wrong levels' : 'wrong options');
      expect(mutated).toBe(true);
      expect(ctx.usage).toEqual([{ inputTokens: 3, outputTokens: 1 }]);
    },
  );

  it('wraps client errors and passes the trial signal', async () => {
    let seen: AbortSignal | undefined;
    const client = fromDecisionFunction('fake:model', (_request, signal) => {
      seen = signal;
      throw new Error('offline');
    });
    const ctx = fakeContext();
    const judge = decisionJudge({ decisions: client, questions: one });
    const error = await Promise.resolve(
      judge.score({ evalCase: { id: 'case', input: 'x' }, output: 'y', ctx }),
    ).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(seen).toBe(ctx.signal);
    expect(isInfrastructureError(error)).toBe(true);
    expect(String(error)).toContain('offline');
  });
  it.each(['direct score', 'calibration'])(
    'does not dispatch after a state picker aborts %s',
    async (mode) => {
      const controller = new AbortController();
      const reason = { message: 'stop before dispatch' };
      let calls = 0;
      const client = fromDecisionFunction('fake:model', () => {
        calls++;
        return { model: 'snapshot', answers: [answer] };
      });
      const judge = decisionJudge({
        decisions: client,
        questions: one,
        state: () => {
          controller.abort(reason);
          return { answer: 'y' };
        },
      });
      const item = { evalCase: { id: 'case', input: 'x' }, output: 'y' };
      const result =
        mode === 'direct score'
          ? judge.score({ ...item, ctx: { ...fakeContext(), signal: controller.signal } })
          : calibrate(judge, [{ ...item, label: true }], { signal: controller.signal });
      const error = await Promise.resolve(result).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(calls).toBe(0);
      expect(error).toBe(reason);
    },
  );

  it.each(['before reply', 'after metering'])('does not score after an abort %s', async (when) => {
    const controller = new AbortController();
    const reason = new Error('caller stopped grading');
    const log = fakeContext();
    const ctx = {
      ...log,
      signal: controller.signal,
      addUsage(usage: Parameters<typeof log.addUsage>[0]) {
        log.addUsage(usage);
        if (when === 'after metering') queueMicrotask(() => controller.abort(reason));
      },
    };
    const client = fromDecisionFunction('fake:model', () => {
      if (when === 'before reply') controller.abort(reason);
      return { model: 'snapshot', answers: [answer], usage: { inputTokens: 7 } };
    });
    await expect(
      decisionJudge({ decisions: client, questions: one }).score({
        evalCase: aCase('case', 'x'),
        output: 'y',
        ctx,
      }),
    ).rejects.toBe(reason);
    expect(log.usage).toEqual([{ inputTokens: 7 }]);
  });

  it('aborts an in-flight decision', async () => {
    const controller = new AbortController();
    const ctx = { ...fakeContext(), signal: controller.signal };
    const client = fromDecisionFunction('fake:model', (_request, signal) => {
      const { promise, reject } = Promise.withResolvers<DecisionReply>();
      signal?.addEventListener('abort', () => reject(new Error('cancelled')));
      return promise;
    });
    const pending = decisionJudge({ decisions: client, questions: one }).score({
      evalCase: { id: 'case', input: 'x' },
      output: 'y',
      ctx,
    });
    controller.abort();
    const error = await Promise.resolve(pending).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(isInfrastructureError(error)).toBe(true);
  });
});

describe('provider wire mappings', () => {
  for (const provider of ['typesafe', 'openai'] as const)
    it(provider, async () => {
      const w = fixture.wire;
      let seenUrl = '';
      let seen: RequestInit | undefined;
      const fetcher: typeof fetch = async (input, init) => {
        seenUrl = String(input);
        seen = init;
        return new Response(
          JSON.stringify(provider === 'typesafe' ? w.typesafeReply : w.openaiReply),
          { status: 200 },
        );
      };
      const client =
        provider === 'typesafe'
          ? typesafeDecisions({ apiKey: 'test-key', model: 'demo', fetch: fetcher })
          : openaiDecisions({ apiKey: 'test-key', model: 'demo', fetch: fetcher });
      const reply = await client.decide(w.request);
      expect(seenUrl).toBe(
        provider === 'typesafe'
          ? 'https://api.typesafe.ai/v1/systemone'
          : 'https://api.openai.com/v1/decisions',
      );
      expect(JSON.parse(String(seen?.body))).toEqual(
        provider === 'typesafe' ? w.typesafeRequest : w.openaiRequest,
      );
      expect(seen?.headers).toEqual({
        'Content-Type': 'application/json',
        Authorization: 'Bearer test-key',
      });
      expect(reply).toEqual({ ...w.reply, usage: { inputTokens: 10, outputTokens: 2 } });
      expect(client.id).toBe(`${provider}:demo`);
    });
  it('treats HTTP errors and refusals as infrastructure', async () => {
    const bad: typeof fetch = async () => new Response('{}', { status: 401 });
    const refused: typeof fetch = async () =>
      new Response(JSON.stringify({ model: 'm', answers: [{ type: 'refusal', name: 'q1' }] }));
    for (const fetcher of [bad, refused]) {
      const client = openaiDecisions({ apiKey: 'test-key', model: 'm', fetch: fetcher });
      const error = await client.decide(fixture.wire.request).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(isInfrastructureError(error)).toBe(true);
    }
  });
  it('retains the provider HTTP error details', async () => {
    const fetcher: typeof fetch = async () =>
      new Response(
        JSON.stringify({ error: { type: 'invalid_request_error', message: 'Unknown model' } }),
        { status: 400, statusText: 'Bad Request' },
      );
    for (const make of [typesafeDecisions, openaiDecisions]) {
      const client = make({ apiKey: 'test-key', model: 'm', fetch: fetcher });
      await expect(client.decide(fixture.wire.request)).rejects.toThrow(
        `${client.id}: HTTP 400 invalid_request_error: Unknown model`,
      );
    }
  });
});

it('infers inside defineEval and calibrates its identity', async () => {
  const judge = decisionJudge({ decisions: model([answer]), questions: one });
  const definition = defineEval({
    name: 'decision',
    dataset: { cases: [{ id: 'a', input: { text: 'hello' } }] },
    task: (input) => input.text,
    scorers: [judge],
  });
  const run = await runEval(definition);
  expect(run.cases[0]?.outcome).toBe('pass');
  const report = await calibrate(judge, [
    { evalCase: { id: 'a', input: 'hello' }, output: 'world', label: true },
  ]);
  expect(report.judge).toMatchObject({
    model: 'fake:model',
    replyModel: 'snapshot',
    template: 'decision@1',
  });
  expect(report.judge?.questionsHash).toMatch(/^sha256:/);
});

it('records quality failures separately from invalid-reply errors', async () => {
  for (const [answers, outcome] of [
    [[{ kind: 'yesNo', name: 'q1', probability: 0.2 }], 'fail'],
    [[], 'error'],
  ] as const) {
    const judge = decisionJudge({ decisions: model([...answers]), questions: one });
    const definition = defineEval({
      name: 'decision-outcome',
      dataset: { cases: [{ id: 'a', input: 'x' }] },
      task: (input) => input,
      scorers: [judge],
    });
    const result = await runEval(definition);
    expect(result.cases[0]?.outcome).toBe(outcome);
    expect(result.summary.usage.inputTokens).toBe(3);
  }
});

const unreadableCases = fixture.unreadableReply.fields.flatMap((field) =>
  ['plain', 'infrastructure', 'transient status'].map((kind) => ({ field, kind })),
);
it.each(unreadableCases)(
  'reports unreadable decision $field ($kind) as infrastructure',
  async ({ field, kind }) => {
    const { inputTokens, message } = fixture.unreadableReply;
    const cause = kind === 'infrastructure' ? infrastructureError(message) : new Error(message);
    if (kind === 'transient status') {
      let reads = 0;
      Object.defineProperty(cause, 'status', {
        get() {
          return reads++ === 0 ? 503 : undefined;
        },
      });
    }
    const reply: DecisionReply = { model: 'snapshot', answers: [answer], usage: { inputTokens } };
    Object.defineProperty(reply, field, {
      get() {
        throw cause;
      },
    });
    const client = fromDecisionFunction('fake:model', () => reply);
    const result = await runEval(
      defineEval({
        name: 'unreadable decision',
        dataset: { cases: [{ id: 'a', input: 'x' }] },
        task: (input) => input,
        scorers: [decisionJudge({ decisions: client, questions: one })],
      }),
    );
    expect(result.cases[0]?.outcome).toBe('error');
    expect(result.cases[0]?.trials[0]).toMatchObject({
      scores: [],
      errorClass: 'infrastructure',
      error: { name: 'InfrastructureError', cause: { message } },
      usageBy: { scorers: { inputTokens } },
    });
  },
);

it('reports sparse decision probabilities as infrastructure and retains usage', async () => {
  const probabilities: number[] = [];
  probabilities[1] = 1;
  const judge = decisionJudge({
    decisions: model([{ kind: 'score', name: 'q1', probabilities, confidence: 1 }]),
    questions: [{ kind: 'score', text: 'Grade?', levels: ['worst', 'best'] }],
  });
  const result = await runEval(
    defineEval({
      name: 'sparse decision',
      dataset: { cases: [{ id: 'a', input: 'x' }] },
      task: (input) => input,
      scorers: [judge],
    }),
  );
  expect(result.cases[0]?.outcome).toBe('error');
  expect(result.cases[0]?.trials[0]).toMatchObject({
    scores: [],
    errorClass: 'infrastructure',
    usageBy: { scorers: { inputTokens: 3, outputTokens: 1 } },
  });
});

it('rejects a decision probability snapshot shortened during a read', async () => {
  const probabilities = [0, 0, 0];
  Object.defineProperty(probabilities, '1', {
    get() {
      probabilities.length = 2;
      return 1;
    },
  });
  const judge = decisionJudge({
    decisions: model([{ kind: 'score', name: 'q1', probabilities }]),
    questions: [{ kind: 'score', text: 'Grade?', levels: ['worst', 'middle', 'best'] }],
  });
  const result = await runEval(
    defineEval({
      name: 'shortened decision distribution',
      dataset: { cases: [{ id: 'a', input: 'x' }] },
      task: (input) => input,
      scorers: [judge],
    }),
  );
  expect(result.cases[0]?.outcome).toBe('error');
  expect(result.cases[0]?.trials[0]).toMatchObject({
    scores: [],
    errorClass: 'infrastructure',
    usageBy: { scorers: { inputTokens: 3, outputTokens: 1 } },
  });
});

it.each(['missing', 'invalid', 'unreadable'] as const)(
  'reports the %s score probability before reading a later slot',
  async (problem) => {
    const probabilities = new Array<number>(2);
    if (problem === 'invalid') probabilities[0] = -1;
    if (problem === 'unreadable')
      Object.defineProperty(probabilities, '0', {
        get() {
          throw new Error('unreadable first slot');
        },
      });
    let laterReads = 0;
    Object.defineProperty(probabilities, '1', {
      get() {
        laterReads++;
        throw new Error('unreadable later slot');
      },
    });
    await expect(
      score(model([{ kind: 'score', name: 'q1', probabilities }]), {
        questions: [{ kind: 'score', text: 'Grade?', levels: ['worst', 'best'] }],
      }),
    ).rejects.toMatchObject({
      name: 'InfrastructureError',
      message: expect.stringContaining('probabilities[0]'),
    });
    expect(laterReads).toBe(0);
  },
);

it('uses one decision probability snapshot for grade, confidence and evidence', async () => {
  const probabilities = [0, 0];
  let reads = 0;
  Object.defineProperty(probabilities, '1', {
    get() {
      reads++;
      return reads === 1 ? 1 : 0.25;
    },
  });
  const { result } = await score(model([{ kind: 'score', name: 'q1', probabilities }]), {
    questions: [{ kind: 'score', text: 'Grade?', levels: ['worst', 'best'] }],
  });
  expect(result).toMatchObject({
    value: 1,
    pass: true,
    data: { confidence: 1, questions: [{ probabilities: [0, 1] }] },
  });
  expect(reads).toBe(1);
});

it.each(['yesNo', 'choice'] as const)(
  'grades the checked %s probability only once',
  async (kind) => {
    let reads = 0;
    function probability() {
      return ++reads === 1 ? 0.75 : 0;
    }
    const reply: DecisionAnswer =
      kind === 'yesNo'
        ? {
            kind,
            name: 'q1',
            get probability() {
              return probability();
            },
          }
        : {
            kind,
            name: 'q1',
            probabilities: {
              bad: 0.25,
              get good() {
                return probability();
              },
            },
          };
    const { result } = await score(model([reply]), {
      questions: kind === 'yesNo' ? one : [{ kind, text: 'Pick?', options: { bad: 0, good: 1 } }],
    });
    const probabilities = kind === 'yesNo' ? { yes: 0.75, no: 0.25 } : { bad: 0.25, good: 0.75 };
    expect(result).toMatchObject({
      value: 0.75,
      pass: true,
      data: { confidence: 0.5, questions: [{ probabilities }] },
    });
    expect(reads).toBe(1);
  },
);

it('uses checked provider confidence on the row and the score', async () => {
  let reads = 0;
  const reply: DecisionAnswer = {
    kind: 'choice',
    name: 'q1',
    probabilities: { bad: 0.25, good: 0.75 },
    get confidence() {
      return ++reads === 1 ? 0.8 : 0.1;
    },
  };
  const { result } = await score(model([reply]), {
    questions: [{ kind: 'choice', text: 'Pick?', options: { bad: 0, good: 1 } }],
  });
  expect(result.data).toMatchObject({ confidence: 0.8, questions: [{ confidence: 0.8 }] });
  expect(reads).toBe(1);
});

it('infers a state picker that forwards conversations and recorded spans', async () => {
  const requests: DecisionRequest[] = [];
  const judge = decisionJudge({
    decisions: model([answer], requests),
    questions: one,
    state: (_case, output, spans) => ({ conversation: output, spans }),
  });
  const definition = defineEval({
    name: 'conversation',
    dataset: { cases: [{ id: 'a', input: [{ role: 'user', text: 'hello' }] }] },
    task: (input, ctx) => {
      ctx.span({ name: 'tool', spanId: 's1', status: 'ok', attributes: {} });
      return input;
    },
    scorers: [judge],
  });
  const result = await runEval(definition);
  expect(result.cases[0]?.outcome).toBe('pass');
  expect(requests[0]?.state).toEqual({
    conversation: [{ role: 'user', text: 'hello' }],
    spans: [{ name: 'tool', spanId: 's1', status: 'ok', attributes: {} }],
  });
});

it('rejects a change of reply model in calibration', async () => {
  let calls = 0;
  const client = fromDecisionFunction('fake:model', () => ({
    model: `snapshot-${++calls}`,
    answers: [answer],
  }));
  const judge = decisionJudge({ decisions: client, questions: one });
  const labeled = ['a', 'b'].map((id) => ({
    evalCase: { id, input: 'x' },
    output: 'y',
    label: true,
  }));
  await expect(calibrate(judge, labeled, { concurrency: 1 })).rejects.toThrow('replyModel');
});

it('writes a decision score that evalmany report reads', async () => {
  const lines: string[] = [];
  const judge = decisionJudge({ decisions: model([answer]), questions: one });
  const definition = defineEval({
    name: 'decision-report',
    dataset: { cases: [{ id: 'a', input: 'x' }] },
    task: (input) => input,
    scorers: [judge],
  });
  await runEval(definition, {
    reporters: [
      jsonlSink({
        write: (line) => {
          lines.push(line);
        },
      }),
    ],
  });
  const dir = mkdtempSync(join(tmpdir(), 'decision-report-'));
  try {
    const path = join(dir, 'run.jsonl');
    writeFileSync(path, lines.join(''));
    const cli = fileURLToPath(new URL('../../cli/dist/esm/bin.js', import.meta.url));
    // The report process has 120 s. The Vitest limit is three such children plus 60 s.
    const report = execFileSync(process.execPath, [cli, 'report', path, '--format', 'json'], {
      encoding: 'utf8',
      timeout: 120_000,
    });
    expect(report).toContain('decision-report');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it('rejects non-JSON picker values without calling the client', async () => {
  for (const state of [
    undefined,
    { x: undefined },
    [undefined],
    [() => 1],
    { x: NaN },
    new Map(),
  ]) {
    let calls = 0;
    const client = fromDecisionFunction('fake:model', () => {
      calls++;
      return { model: 'snapshot', answers: [answer] };
    });
    await expect(score(client, { state: () => state })).rejects.toThrow('state must be JSON');
    expect(calls).toBe(0);
  }
});

it('classifies malformed client usage as infrastructure, not misuse or failure', async () => {
  const usages: unknown[] = [
    false,
    [],
    {},
    { typo: 1 },
    { inputTokens: -1 },
    { outputTokens: '1' },
    { cachedInputTokens: Infinity },
    { reasoningTokens: NaN },
    { cost: -1 },
    { inputTokens: 1e308, outputTokens: 1e308 },
  ];
  for (const usage of usages) {
    const client = fromDecisionFunction(
      'fake:model',
      () => ({ model: 'snapshot', answers: [answer], usage }) as DecisionReply,
    );
    const result = await runEval(
      defineEval({
        name: 'bad-usage',
        dataset: { cases: [{ id: 'a', input: 'x' }] },
        task: (input) => input,
        scorers: [decisionJudge({ decisions: client, questions: one })],
      }),
    );
    expect(result.cases[0]?.outcome).toBe('error');
    expect(result.cases[0]?.trials[0]?.error?.name).toBe('InfrastructureError');
    expect(result.cases[0]?.trials[0]?.error?.message).toContain('invalid usage');
    expect(result.summary.usage.inputTokens).toBe(0);
  }
});

it('maps all shared OpenAI states to supported input parts', async () => {
  for (const row of fixture.openaiStates) {
    let body: { input: { content: unknown[] }[] } | undefined;
    const client = openaiDecisions({
      apiKey: 'test-key',
      model: 'demo',
      fetch: async (_input, init) => {
        body = JSON.parse(String(init?.body));
        return new Response(JSON.stringify(fixture.wire.openaiReply));
      },
    });
    await client.decide({ ...fixture.wire.request, state: row.state });
    expect(body?.input[0]?.content).toEqual([row.part]);
  }
});

it.each([
  ['typesafe', 'score', { '0': 0.3, '1': 0.7 }],
  ['typesafe', 'choice', { a: 0.3, b: 0.7 }],
  [
    'openai',
    'score',
    [
      { value: 0, probability: 0.3 },
      { value: 1, probability: 0.7 },
    ],
  ],
  [
    'openai',
    'choice',
    [
      { value: 'a', probability: 0.3 },
      { value: 'b', probability: 0.7 },
    ],
  ],
] as const)(
  'passes invalid %s %s confidence to the validator',
  async (provider, kind, probabilities) => {
    for (const confidence of fixture.invalidConfidences) {
      const questions: DecisionJudgeQuestion[] =
        kind === 'score'
          ? [{ kind, text: 'Quality?', levels: ['low', 'high'] }]
          : [{ kind, text: 'Category?', options: { a: 0, b: 1 } }];
      const wireQuestion =
        kind === 'score'
          ? { kind, name: 'q1', text: 'Quality?', levels: ['low', 'high'] }
          : { kind, name: 'q1', text: 'Category?', options: ['a', 'b'] };
      const rawAnswer = { type: kind, probabilities, confidence };
      const payload = {
        model: 'snapshot',
        answers: provider === 'typesafe' ? { q1: rawAnswer } : [{ name: 'q1', ...rawAnswer }],
        usage: { input_tokens: 10, output_tokens: 2 },
      };
      const make = provider === 'typesafe' ? typesafeDecisions : openaiDecisions;
      const client = make({
        apiKey: 'test-key',
        model: 'demo',
        fetch: async () => new Response(JSON.stringify(payload)),
      });
      const reply = await client.decide({ state: {}, questions: [wireQuestion] });
      expect((reply.answers[0] as { confidence: unknown }).confidence).toEqual(confidence);
      const error = await score(client, { questions }).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(isInfrastructureError(error)).toBe(true);
      expect(String(error)).toContain('invalid confidence');
    }
  },
);

it.each(['typesafe', 'openai'] as const)('retains %s usage on bad answers', async (provider) => {
  for (const failure of ['refusal', 'wrong-type', 'invalid-probability', 'missing-model']) {
    const wireKind = provider === 'typesafe' ? 'noul' : 'predicate';
    let rawAnswer: Record<string, unknown>;
    if (failure === 'refusal') rawAnswer = { type: 'refusal' };
    else if (failure === 'wrong-type') rawAnswer = { type: 'choice' };
    else rawAnswer = { type: wireKind, noul: 2, probability: 2 };
    const payload = {
      model: failure === 'missing-model' ? null : 'snapshot',
      answers: provider === 'typesafe' ? { q1: rawAnswer } : [{ name: 'q1', ...rawAnswer }],
      usage: { input_tokens: 11, output_tokens: 3 },
    };
    const make = provider === 'typesafe' ? typesafeDecisions : openaiDecisions;
    const client = make({
      apiKey: 'test-key',
      model: 'demo',
      fetch: async () => new Response(JSON.stringify(payload)),
    });
    const result = await runEval(
      defineEval({
        name: 'bad-decision-response',
        dataset: { cases: [{ id: 'a', input: 'x' }] },
        task: (input) => input,
        scorers: [decisionJudge({ decisions: client, questions: one })],
      }),
    );
    expect(result.cases[0]?.outcome).toBe('error');
    expect(result.cases[0]?.trials[0]?.error?.name).toBe('InfrastructureError');
    expect(result.summary.usage.inputTokens).toBe(11);
    expect(result.summary.usage.outputTokens).toBe(3);
    expect(result.cases[0]?.trials[0]?.usageBy?.scorers?.inputTokens).toBe(11);
  }
});

it.each(['typesafe', 'openai'] as const)('validates %s yes/no confidence', async (provider) => {
  for (const confidence of fixture.invalidConfidences) {
    const rawAnswer = {
      type: provider === 'typesafe' ? 'noul' : 'predicate',
      noul: 0.8,
      probability: 0.8,
      confidence,
    };
    const payload = {
      model: 'snapshot',
      answers: provider === 'typesafe' ? { q1: rawAnswer } : [{ name: 'q1', ...rawAnswer }],
    };
    const make = provider === 'typesafe' ? typesafeDecisions : openaiDecisions;
    const client = make({
      apiKey: 'test-key',
      model: 'demo',
      fetch: async () => new Response(JSON.stringify(payload)),
    });
    const error = await score(client).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(isInfrastructureError(error)).toBe(true);
    expect(String(error)).toContain('invalid confidence');
  }
});

it.each(['typesafe', 'openai'] as const)(
  'rejects invalid %s provider usage as infrastructure',
  async (provider) => {
    for (const usage of fixture.invalidProviderUsages) {
      const wireAnswer = {
        type: provider === 'typesafe' ? 'noul' : 'predicate',
        noul: 0.8,
        probability: 0.8,
      };
      const payload = {
        model: 'snapshot',
        answers: provider === 'typesafe' ? { q1: wireAnswer } : [{ name: 'q1', ...wireAnswer }],
        usage,
      };
      const make = provider === 'typesafe' ? typesafeDecisions : openaiDecisions;
      const client = make({
        apiKey: 'test-key',
        model: 'demo',
        fetch: async () => new Response(JSON.stringify(payload)),
      });
      const result = await runEval(
        defineEval({
          name: 'invalid-provider-usage',
          dataset: { cases: [{ id: 'a', input: 'x' }] },
          task: (input) => input,
          scorers: [decisionJudge({ decisions: client, questions: one })],
        }),
      );
      expect(result.cases[0]?.outcome).toBe('error');
      expect(result.cases[0]?.trials[0]?.error?.name).toBe('InfrastructureError');
      expect(result.cases[0]?.trials[0]?.error?.message).toContain('invalid usage');
    }
  },
);

it.each(['typesafe', 'openai'] as const)('accepts valid %s provider usage', async (provider) => {
  for (const usage of fixture.validProviderUsages) {
    const wireAnswer = {
      type: provider === 'typesafe' ? 'noul' : 'predicate',
      noul: 0.8,
      probability: 0.8,
    };
    const payload = {
      model: 'snapshot',
      answers: provider === 'typesafe' ? { q1: wireAnswer } : [{ name: 'q1', ...wireAnswer }],
      usage,
    };
    const make = provider === 'typesafe' ? typesafeDecisions : openaiDecisions;
    const client = make({
      apiKey: 'test-key',
      model: 'demo',
      fetch: async () => new Response(JSON.stringify(payload)),
    });
    const result = await runEval(
      defineEval({
        name: 'valid-provider-usage',
        dataset: { cases: [{ id: 'a', input: 'x' }] },
        task: (input) => input,
        scorers: [decisionJudge({ decisions: client, questions: one })],
      }),
    );
    const reported = usage as {
      input_tokens?: number | null;
      output_tokens?: number | null;
    } | null;
    expect(result.cases[0]?.outcome).toBe('pass');
    expect(result.summary.usage.inputTokens).toBe(reported?.input_tokens ?? 0);
    expect(result.summary.usage.outputTokens).toBe(reported?.output_tokens ?? 0);
    if (reported?.input_tokens === 12) {
      expect(result.summary.usage.cachedInputTokens).toBe(2);
      expect(result.summary.usage.reasoningTokens).toBe(1);
    }
  }
});

it.each(['typesafe', 'openai'] as const)(
  'rejects non-finite %s provider counts',
  async (provider) => {
    for (const usage of fixture.invalidProviderUsageJson) {
      const wireAnswer = {
        type: provider === 'typesafe' ? 'noul' : 'predicate',
        noul: 0.8,
        probability: 0.8,
      };
      const payload = {
        model: 'snapshot',
        answers: provider === 'typesafe' ? { q1: wireAnswer } : [{ name: 'q1', ...wireAnswer }],
      };
      const body = `${JSON.stringify(payload).slice(0, -1)},"usage":${usage}}`;
      const make = provider === 'typesafe' ? typesafeDecisions : openaiDecisions;
      const client = make({
        apiKey: 'test-key',
        model: 'demo',
        fetch: async () => new Response(body),
      });
      const result = await runEval(
        defineEval({
          name: 'non-finite-provider-usage',
          dataset: { cases: [{ id: 'a', input: 'x' }] },
          task: (input) => input,
          scorers: [decisionJudge({ decisions: client, questions: one })],
        }),
      );
      expect(result.cases[0]?.outcome).toBe('error');
      expect(result.cases[0]?.trials[0]?.error?.name).toBe('InfrastructureError');
      expect(result.cases[0]?.trials[0]?.error?.message).toContain('invalid usage');
    }
  },
);

it('normalizes shared integer and integral-float OpenAI score indexes', async () => {
  for (const row of fixture.openaiScoreReplies) {
    const client = openaiDecisions({
      apiKey: 'test-key',
      model: 'demo',
      fetch: async () => new Response(row.bodyText),
    });
    const reply = await client.decide(fixture.wire.request);
    expect(reply.answers, row.id).toStrictEqual([
      { kind: 'score', name: 'q2', probabilities: [0.25, 0.75] },
    ]);
  }
});

it('bounds decision HTTP error bodies and cancels the unread remainder', async () => {
  const bytes = new TextEncoder().encode(
    JSON.stringify({ error: { type: 'bad', message: 'oversized' }, padding: 'x'.repeat(131072) }),
  );
  let read = 0;
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        const chunk = bytes.subarray(read, read + 16384);
        read += chunk.byteLength;
        if (chunk.byteLength) controller.enqueue(chunk);
        else controller.close();
      },
      cancel() {
        cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  const client = openaiDecisions({
    apiKey: 'test-key',
    model: 'demo',
    fetch: async () => new Response(stream, { status: 400, statusText: 'Bad Request' }),
  });
  await expect(client.decide(fixture.wire.request)).rejects.toThrow(
    'openai:demo: HTTP 400 Bad Request',
  );
  // One additional stream chunk distinguishes an exact-limit body from an oversized one.
  expect(read).toBeLessThanOrEqual(65536 + 16384);
  expect(cancelled).toBe(true);
});

it.each(fixture.distributionTotals)('uses inclusive distribution bounds: $id', async (row) => {
  for (const kind of ['score', 'choice'] as const) {
    const questions: DecisionJudgeQuestion[] =
      kind === 'score'
        ? [{ kind, text: 'Quality?', levels: ['low', 'high'] }]
        : [{ kind, text: 'Quality?', options: { low: 0, high: 1 } }];
    const answers: DecisionAnswer[] =
      kind === 'score'
        ? [{ kind, name: 'q1', probabilities: row.values }]
        : [
            {
              kind,
              name: 'q1',
              probabilities: { low: row.values[0] ?? 0, high: row.values[1] ?? 0 },
            },
          ];
    if (row.valid) expect((await score(model(answers), { questions })).result.pass).toBe(true);
    else await expect(score(model(answers), { questions })).rejects.toThrow('invalid distribution');
  }
});

it.each(fixture.invalidQuestionText)(
  'refuses invalid policy Unicode at $path before calls',
  (row) => {
    let calls = 0;
    const client = fromDecisionFunction('unused:model', () => {
      calls += 1;
      return { model: 'snapshot', answers: [answer] };
    });
    expect(() => decisionJudge({ decisions: client, questions: [row.question] })).toThrow(row.path);
    expect(calls).toBe(0);
  },
);

it('scores a choice question with more options than a call can spread', async () => {
  const options = Object.fromEntries(
    Array.from({ length: 150_000 }, (_, i) => [`o${i}`, +(i === 0)]),
  );
  const client = fromDecisionFunction('fake:model', () => ({
    model: 'snapshot',
    answers: [{ name: 'q1', kind: 'choice' as const, probabilities: options }],
  }));
  const judge = decisionJudge({
    decisions: client,
    questions: [{ kind: 'choice', text: 'Which?', options }],
  });
  const result = await judge.score({
    evalCase: aCase('case', 'x'),
    output: 'x',
    ctx: fakeContext(),
  });
  expect(result.value).toBe(1);
});
