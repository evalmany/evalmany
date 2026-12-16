import { readFileSync } from 'node:fs';
import {
  type DecisionClient,
  type DecisionReply,
  type DecisionRequest,
  defineEval,
  type EvalCase,
  type EvalDefinition,
  fromDecisionFunction,
  isInfrastructureError,
  runEval,
  type Scorer,
} from '@trialkit/core';
import { MeteredResponseError } from '@trialkit/core/internal';
import { canonicalJson, sha256Hex } from '@trialkit/core/util';
import { expect, expectTypeOf, it } from 'vitest';
import {
  type Conversation,
  calibrate,
  conversationStepsJudge,
  type ScoreBand,
  stepsJudge,
} from '../src/index.js';
import { fakeContext, fakeModel, judgeData } from './helpers.js';

interface WeightedRow {
  id: string;
  probabilities: number[];
  grade: number;
  value: number;
  strictValue: number;
  confidence: number;
}
interface BandRow {
  id: string;
  probabilities: number[];
  grade?: number;
  value?: number;
  strict?: boolean;
  scoreBands?: ScoreBand[];
  grades?: number[];
  error?: string;
}
const fixture = JSON.parse(
  readFileSync(new URL('../../../spec/fixtures/steps-judge.json', import.meta.url), 'utf8'),
) as {
  steps: string[];
  scoreBands: ScoreBand[];
  case: EvalCase<string, string>;
  output: string;
  conversation: Conversation;
};
const weighted = JSON.parse(
  readFileSync(new URL('../../../spec/fixtures/steps-decisions.json', import.meta.url), 'utf8'),
) as {
  questionText: string;
  levelDescriptions: string[];
  bandGrades: number[];
  cases: WeightedRow[];
  bands: BandRow[];
};
const best = [0, 0, 0, 0, 0, 0, 0, 0, 0, 1];
function client(
  probabilities?: number[],
  requests: DecisionRequest[] = [],
  patch: Partial<DecisionReply> = {},
): DecisionClient {
  return fromDecisionFunction('fake:decisions', (request) => {
    requests.push(request);
    const question = request.questions[0];
    if (question?.kind !== 'score') throw new Error('the judge must send a score question');
    const distribution =
      probabilities ??
      question.levels.map((_level, index) => Number(index === question.levels.length - 1));
    return {
      model: 'snapshot',
      answers: [{ kind: 'score', name: 'grade', probabilities: distribution }],
      usage: { inputTokens: 3, outputTokens: 2 },
      ...patch,
    };
  });
}
const score = (judge: Scorer<unknown, unknown, unknown>, output: unknown = fixture.output) =>
  judge.score({ evalCase: fixture.case, output, ctx: fakeContext() });

it.each(weighted.cases)('weights $id and uses its modal level in strict mode', async (row) => {
  for (const strict of [false, true]) {
    const requests: DecisionRequest[] = [];
    const ctx = fakeContext();
    const judge = stepsJudge({
      decisions: client(row.probabilities, requests),
      steps: fixture.steps,
      strict,
      threshold: 0.5,
    });
    const result = await judge.score({ evalCase: fixture.case, output: fixture.output, ctx });
    const value = strict ? row.strictValue : row.value;
    expect(result.value).toBeCloseTo(value, 14);
    expect(result.pass).toBe(strict ? value === 1 : value >= 0.5);
    expect(result.data).toMatchObject({
      grade: row.grade,
      probabilities: row.probabilities,
      confidence: row.confidence,
    });
    if (strict) expect(result.data).not.toHaveProperty('threshold');
    else expect(result.data).toHaveProperty('threshold', 0.5);
    expect(result.reason).toBe(
      `Expected grade: ${canonicalJson(row.grade)}. Decision score: ${result.pass ? 'pass' : 'fail'}.`,
    );
    expect(judgeData(result)).toMatchObject({
      template: 'steps@1',
      threshold: strict ? 1 : 0.5,
      strict,
    });
    expect(ctx.usage).toEqual([{ inputTokens: 3, outputTokens: 2 }]);
    expect(requests).toHaveLength(1);
  }
});

it.each(weighted.bands)('applies bands to the expected grade: $id', async (row) => {
  const ctx = fakeContext();
  const requests: DecisionRequest[] = [];
  const judge = stepsJudge({
    decisions: client(row.probabilities, requests),
    steps: fixture.steps,
    scoreBands: row.scoreBands ?? fixture.scoreBands,
    strict: row.strict,
  });
  expect(judge.version).toBe('steps@1:decision');
  const pending = judge.score({ evalCase: fixture.case, output: fixture.output, ctx });
  if (row.error) {
    await expect(pending).rejects.toThrow(row.error);
  } else {
    expect(await pending).toMatchObject({
      value: row.value,
      data: { grade: row.grade, probabilities: row.probabilities },
    });
  }
  expect(ctx.usage).toHaveLength(1);
  const question = requests[0]?.questions[0];
  if (question?.kind !== 'score') throw new Error('the judge must send a score question');
  expect(question.levels.map((level) => Number(/^Grade (\d+):/.exec(level)?.[1]))).toEqual(
    row.grades ?? weighted.bandGrades,
  );
});

it('uses inclusive thresholds and provider confidence, including zero', async () => {
  const probabilities = [0.25, 0, 0, 0, 0, 0, 0, 0, 0, 0.75];
  for (const threshold of [0, 0.75, 1]) {
    for (const confidence of [0, 0.9]) {
      const decisions = client(probabilities, [], {
        answers: [{ kind: 'score', name: 'grade', probabilities, confidence }],
      });
      const result = await score(stepsJudge({ decisions, steps: fixture.steps, threshold }));
      expect(result.pass).toBe(threshold <= 0.75);
      expect(result.data).toMatchObject({ confidence });
    }
  }
});

it.each([false, true])(
  'isolates client question mutations between trials: conversation=%s',
  async (conversation) => {
    const requests: DecisionRequest[] = [];
    const snapshots: DecisionRequest['questions'][] = [];
    const decisions = fromDecisionFunction('fake:mutable', (request) => {
      requests.push(request);
      snapshots.push(structuredClone(request.questions));
      const question = request.questions[0];
      if (question?.kind !== 'score') throw new Error('the judge must send a score question');
      const mutable = question as unknown as { text: string; levels: string[] };
      mutable.text = 'MUTATED';
      mutable.levels[0] = 'MUTATED LEVEL';
      return {
        model: 'snapshot',
        answers: [{ kind: 'score', name: 'grade', probabilities: best }],
      };
    });
    const judge = conversation
      ? conversationStepsJudge({ decisions, steps: fixture.steps })
      : stepsJudge({ decisions, steps: fixture.steps });
    const output = conversation ? fixture.conversation : fixture.output;
    const first = await score(judge, output);
    const second = await score(judge, output);
    expect(snapshots).toHaveLength(2);
    expect(snapshots[1]).toEqual(snapshots[0]);
    expect(canonicalJson(snapshots[0])).not.toContain('MUTATED');
    expect(requests[0]?.questions).not.toBe(requests[1]?.questions);
    const questionsHash = `sha256:${await sha256Hex(canonicalJson(snapshots[0]))}`;
    expect(judgeData(first)['questionsHash']).toBe(questionsHash);
    expect(judgeData(second)).toEqual(judgeData(first));
    expect(first.value).toBe(1);
    expect(second.value).toBe(1);
  },
);

it.each([false, true])(
  'rejects client-shortened grade levels: conversation=%s',
  async (conversation) => {
    for (const scoreBands of [undefined, fixture.scoreBands]) {
      const snapshots: DecisionRequest['questions'][] = [];
      const decisions = fromDecisionFunction('fake:shorten', (request) => {
        snapshots.push(structuredClone(request.questions));
        const question = request.questions[0];
        if (question?.kind !== 'score') throw new Error('the judge must send a score question');
        let probabilities: number[];
        if (snapshots.length === 1) {
          (question.levels as string[]).splice(2);
          probabilities = [0.5, 0.5];
        } else {
          probabilities = question.levels.map((_level, index) =>
            Number(index === question.levels.length - 1),
          );
        }
        return { model: 'snapshot', answers: [{ kind: 'score', name: 'grade', probabilities }] };
      });
      const judge = conversation
        ? conversationStepsJudge({ decisions, steps: fixture.steps, scoreBands })
        : stepsJudge({ decisions, steps: fixture.steps, scoreBands });
      const output = conversation ? fixture.conversation : fixture.output;
      await expect(score(judge, output)).rejects.toThrow('wrong levels');
      const valid = await score(judge, output);
      expect(valid.value).toBe(1);
      expect(snapshots[1]).toEqual(snapshots[0]);
      expect(judgeData(valid)['questionsHash']).toBe(
        `sha256:${await sha256Hex(canonicalJson(snapshots[0]))}`,
      );
    }
  },
);

it('keeps single-grade bands valid for model grading in both forms', async () => {
  for (const conversation of [false, true]) {
    const model = fakeModel([{ json: { reason: 'evidence', grade: 4 } }]);
    const options = {
      model,
      steps: fixture.steps,
      scoreBands: [{ min: 4, max: 4, description: 'Grade four.' }],
    };
    const judge = conversation ? conversationStepsJudge(options) : stepsJudge(options);
    expect((await score(judge, conversation ? fixture.conversation : fixture.output)).value).toBe(
      1 / 3,
    );
  }
});

it('sends one question from copied policy and only selected evidence, with reproducible identity', async () => {
  const requests: DecisionRequest[] = [];
  const steps = [...fixture.steps];
  const bands = fixture.scoreBands.map((band) => ({ ...band }));
  const judge = stepsJudge({
    decisions: client(undefined, requests),
    steps,
    scoreBands: bands,
    name: 'quality',
  });
  steps[0] = 'MUTATED';
  const firstBand = bands[0];
  if (firstBand === undefined) throw new Error('the fixture needs score bands');
  firstBand.description = 'MUTATED';
  const result = await score(judge);
  const request = requests[0];
  if (request === undefined) throw new Error('the judge must send a decision request');
  const levels = weighted.bandGrades.map((grade) => {
    const description = weighted.levelDescriptions[grade - 1];
    const band = fixture.scoreBands.find(({ min, max }) => grade >= min && grade <= max);
    return `Grade ${grade}: ${description}${band ? ` Band ${band.min}-${band.max}: ${band.description}` : ''}`;
  });
  expect(request).toEqual({
    state: {
      input: fixture.case.input,
      output: fixture.output,
      expected: fixture.case.expected,
      context: '(none)',
    },
    questions: [
      {
        kind: 'score',
        name: 'grade',
        text:
          weighted.questionText +
          canonicalJson({ steps: fixture.steps, scoreBands: fixture.scoreBands }),
        levels,
      },
    ],
  });
  const questionsHash = `sha256:${await sha256Hex(canonicalJson(request.questions))}`;
  expect(judgeData(result)).toMatchObject({
    model: 'fake:decisions',
    replyModel: 'snapshot',
    questionsHash,
    promptHash: questionsHash,
    stepsHash: `sha256:${await sha256Hex(canonicalJson(fixture.steps))}`,
    scoreBands: fixture.scoreBands,
  });
  expect(judge.name).toBe('quality');
  const identity = judgeData(result);
  const settings = Object.fromEntries(
    Object.entries(identity).filter(
      ([key]) =>
        !['model', 'replyModel', 'template', 'promptHash', 'promptSource', 'settingsHash'].includes(
          key,
        ),
    ),
  );
  expect(identity['settingsHash']).toBe(`sha256:${await sha256Hex(canonicalJson(settings))}`);
});

it('prevents a returned score from changing the recorded bands or next question', async () => {
  const requests: DecisionRequest[] = [];
  const band = { min: 9, max: 10, description: 'High grades.' };
  const judge = stepsJudge({
    decisions: client(undefined, requests),
    steps: fixture.steps,
    scoreBands: [band],
  });
  const first = await score(judge);
  const identity = judgeData(first);
  const recorded = identity['scoreBands'] as ScoreBand[];
  const recordedBand = recorded[0];
  if (!recordedBand) throw new Error('the score must record its band');
  expect(() => {
    recordedBand.min = 1;
  }).toThrow(TypeError);
  expect(() => {
    recorded[0] = { ...band, min: 1 };
  }).toThrow(TypeError);

  const next = await score(judge);
  expect(next).toMatchObject({ value: 1, pass: true, data: { grade: 10 } });
  expect(judgeData(next)).toEqual(identity);
  expect(judgeData(next)['scoreBands']).toEqual([band]);
  expect(requests[0]?.questions[0]).toMatchObject({
    levels: [expect.stringMatching(/^Grade 9:/), expect.stringMatching(/^Grade 10:/)],
  });
  expect(requests[1]).toEqual(requests[0]);
});

it('shares picker defaults and evaluates each explicit picker once without leaking structured expected', async () => {
  const requests: DecisionRequest[] = [];
  const decisions = client(best, requests);
  await stepsJudge({ decisions, steps: fixture.steps }).score({
    evalCase: { id: 'c', input: { z: 2, a: 1 }, expected: { secret: 'PRIVATE' } },
    output: { text: 'answer' },
    ctx: fakeContext(),
  });
  expect(requests[0]?.state).toEqual({
    input: '{"a":1,"z":2}',
    output: '{"text":"answer"}',
    expected: '(none)',
    context: '(none)',
  });
  const calls = { input: 0, output: 0, expected: 0, context: 0 };
  await stepsJudge({
    decisions,
    steps: fixture.steps,
    input: (input: { q: string }) => {
      calls.input++;
      return input.q;
    },
    output: (output: { text: string }) => {
      calls.output++;
      return output.text;
    },
    expected: (expected: { ref: string }) => {
      calls.expected++;
      return expected.ref;
    },
    context: () => {
      calls.context++;
      return 'sources';
    },
  }).score({
    evalCase: { id: 'c', input: { q: 'question </input>' }, expected: { ref: 'reference' } },
    output: { text: 'answer' },
    ctx: fakeContext(),
  });
  expect(requests[1]?.state).toEqual({
    input: 'question </input>',
    output: 'answer',
    expected: 'reference',
    context: 'sources',
  });
  expect(calls).toEqual({ input: 1, output: 1, expected: 1, context: 1 });
  await expect(
    score(stepsJudge({ decisions, steps: fixture.steps, output: () => undefined })),
  ).rejects.toThrow('output picker returned undefined');
  await expect(score(stepsJudge({ decisions, steps: fixture.steps }), null)).rejects.toThrow(
    'cannot render the output',
  );
  expect(requests).toHaveLength(2);
});

it('grades only the validated conversation transcript and uses a conversation output picker', async () => {
  const requests: DecisionRequest[] = [];
  const decisions = client(best, requests);
  const judge = conversationStepsJudge({ decisions, steps: fixture.steps, strict: true });
  const result = await score(judge, fixture.conversation);
  expect(result).toMatchObject({ value: 1, pass: true });
  expect(judgeData(result)).toMatchObject({
    template: 'conversation-steps@1',
    evidence: 'conversation@1',
  });
  const state = requests[0]?.state as { output: string };
  expect(Object.keys(state)).toEqual(['output']);
  expect(state.output).toContain('"id":"a2"');
  expect(state.output).toContain('"number":4');
  expect(state.output).not.toContain('PRIVATE');
  const selected = conversationStepsJudge({
    decisions,
    steps: fixture.steps,
    output: (value: { chat: Conversation }) => value.chat,
  });
  await selected.score({
    evalCase: fixture.case,
    output: { chat: fixture.conversation },
    ctx: fakeContext(),
  });
  await expect(
    score(judge, { turns: [{ id: 'u', role: 'user', content: 'request' }] }),
  ).rejects.toThrow('invalid conversation');
  expect(requests).toHaveLength(2);
});

it.each([0, 1, 2])('rejects model-only temperature with step decisions: %s', (temperature) => {
  const requests: DecisionRequest[] = [];
  const decisions = client(undefined, requests);
  expect(() => stepsJudge({ decisions, steps: fixture.steps, temperature })).toThrow(
    'stepsJudge: temperature is only valid with model',
  );
  expect(() => conversationStepsJudge({ decisions, steps: fixture.steps, temperature })).toThrow(
    'conversationStepsJudge: temperature is only valid with model',
  );
  expect(() =>
    stepsJudge({ decisions, steps: fixture.steps, temperature: undefined }),
  ).not.toThrow();
  expect(() =>
    conversationStepsJudge({
      decisions,
      steps: fixture.steps,
      temperature: undefined,
    }),
  ).not.toThrow();
  expect(requests).toHaveLength(0);
});

it('requires exactly one grading port and validates decision controls at creation for both forms', () => {
  const factories = [stepsJudge, conversationStepsJudge] as unknown as ((
    options: Record<string, unknown>,
  ) => unknown)[];
  for (const create of factories) {
    const model = fakeModel([]);
    expect(() => create({ steps: fixture.steps })).toThrow('exactly one of model or decisions');
    expect(() => create({ model, decisions: client(), steps: fixture.steps })).toThrow(
      'exactly one of model or decisions',
    );
    for (const decisions of [
      null,
      {},
      { id: '', decide() {} },
      { id: 'x' },
      { id: 'x', decide: 3 },
    ])
      expect(() => create({ decisions, steps: fixture.steps })).toThrow('decisions');
    for (const patch of [
      { temperature: 0 },
      { threshold: NaN },
      { threshold: Infinity },
      { threshold: -1 },
      { threshold: 1.1 },
      { strict: 1 },
      { steps: [] },
      { scoreBands: [] },
      { name: ' ' },
      { output: 3 },
      { typo: true },
      { strict: true, scoreBands: [{ min: 1, max: 9, description: 'not best' }] },
      { scoreBands: [{ min: 4, max: 4, description: 'one grade' }] },
      { strict: true, scoreBands: [{ min: 10, max: 10, description: 'one best grade' }] },
    ])
      expect(() => create({ decisions: client(), steps: fixture.steps, ...patch })).toThrow();
    expect(model.requests).toHaveLength(0);
  }
  const loose = stepsJudge as unknown as (options: Record<string, unknown>) => unknown;
  for (const patch of [{ input: false }, { expected: 3 }, { context: false }])
    expect(() => loose({ decisions: client(), steps: fixture.steps, ...patch })).toThrow();
});

it.each([
  { answers: [] },
  { model: '' },
  { answers: [{ kind: 'score', name: 'wrong', probabilities: best }] },
  { answers: [{ kind: 'yesNo', name: 'grade', probability: 1 }] },
  { answers: [{ kind: 'score', name: 'grade', probabilities: [1] }] },
  { answers: [{ kind: 'score', name: 'grade', probabilities: Array(10).fill(0.05) }] },
  { answers: [{ kind: 'score', name: 'grade', probabilities: [NaN, ...best.slice(1)] }] },
  { answers: [{ kind: 'score', name: 'grade', probabilities: best, confidence: null }] },
  { answers: [{ kind: 'score', name: 'grade', probabilities: best, confidence: 2 }] },
  {
    answers: [
      { kind: 'score', name: 'grade', probabilities: best },
      { kind: 'score', name: 'grade', probabilities: best },
    ],
  },
])('classifies invalid decision replies as errors and records their usage: %j', async (patch) => {
  const ctx = fakeContext();
  const judge = stepsJudge({
    decisions: client(best, [], patch as Partial<DecisionReply>),
    steps: fixture.steps,
  });
  const error = await Promise.resolve(
    judge.score({ evalCase: fixture.case, output: fixture.output, ctx }),
  ).catch((caught: unknown) => caught);
  expect(isInfrastructureError(error)).toBe(true);
  expect(ctx.usage).toEqual([{ inputTokens: 3, outputTokens: 2 }]);
});

it('records valid usage on refusals, rejects invalid usage, and leaves picker throws as quality failures', async () => {
  const refusal = fromDecisionFunction('fake:refusal', () => {
    throw new MeteredResponseError('refused', { inputTokens: 7, outputTokens: 1 });
  });
  for (const [decisions, errors, failures, tokens] of [
    [refusal, 1, 0, 7],
    [client(best, [], { usage: { inputTokens: -1 } }), 1, 0, 0],
    [
      fromDecisionFunction('fake:down', () => {
        throw new Error('offline');
      }),
      1,
      0,
      0,
    ],
  ] as const) {
    const result = await runEval(
      defineEval({
        name: 'usage',
        dataset: { cases: [fixture.case] },
        task: () => fixture.output,
        scorers: [stepsJudge({ decisions, steps: fixture.steps })],
      }),
    );
    expect(result.summary.cases).toMatchObject({ error: errors, fail: failures });
    expect(result.summary.usage.inputTokens).toBe(tokens);
  }
  const decisions = client();
  const result = await runEval(
    defineEval({
      name: 'picker',
      dataset: { cases: [fixture.case] },
      task: () => fixture.output,
      scorers: [
        stepsJudge({
          decisions,
          steps: fixture.steps,
          output: () => {
            throw new Error('bad picker');
          },
        }),
      ],
    }),
  );
  expect(result.summary.cases).toMatchObject({ error: 0, fail: 1 });
});

it('forwards the exact abort signal and aborts an in-flight decision', async () => {
  const controller = new AbortController();
  let seen: AbortSignal | undefined;
  const decisions = fromDecisionFunction('fake:pending', (_request, signal) => {
    seen = signal;
    if (signal === undefined) throw new Error('missing trial signal');
    const { promise, reject } = Promise.withResolvers<DecisionReply>();
    signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true });
    return promise;
  });
  const pending = stepsJudge({ decisions, steps: fixture.steps }).score({
    evalCase: fixture.case,
    output: fixture.output,
    ctx: { ...fakeContext(), signal: controller.signal },
  });
  controller.abort();
  const error = await Promise.resolve(pending).catch((caught: unknown) => caught);
  expect(seen).toBe(controller.signal);
  expect(isInfrastructureError(error)).toBe(true);
  expect(String(error)).toContain('cancelled');
});

it('keeps distributions detached and distinguishes client, reply model, steps, bands and controls in calibration', async () => {
  const probabilities = [...best];
  const result = await score(
    stepsJudge({ decisions: client(probabilities), steps: fixture.steps }),
  );
  probabilities[9] = 0;
  expect(result.data).toMatchObject({ probabilities: best });
  const identities = [];
  for (const patch of [
    {},
    { steps: ['Different.'] },
    { scoreBands: fixture.scoreBands },
    { threshold: 0.9 },
    { strict: true },
  ]) {
    const report = await calibrate(
      stepsJudge({ decisions: client(), steps: fixture.steps, ...patch }),
      [{ evalCase: fixture.case, output: fixture.output, label: true }],
    );
    expect(report.errors).toEqual([]);
    expect(report.agreement).toBe(1);
    expect(report.judge).toMatchObject({
      template: 'steps@1',
      model: 'fake:decisions',
      replyModel: 'snapshot',
      questionsHash: expect.stringMatching(/^sha256:/),
    });
    identities.push(report.judge?.settingsHash);
  }
  expect(new Set(identities).size).toBe(identities.length);
  const replies = [];
  for (const replyModel of ['snapshot', 'other-snapshot']) {
    const report = await calibrate(
      stepsJudge({ decisions: client(best, [], { model: replyModel }), steps: fixture.steps }),
      [{ evalCase: fixture.case, output: fixture.output, label: true }],
    );
    expect(report.judge?.replyModel).toBe(replyModel);
    replies.push(report.judge);
  }
  expect(replies[0]).not.toEqual(replies[1]);
  const other = await score(
    stepsJudge({
      decisions: fromDecisionFunction('fake:other', () => ({
        model: 'snapshot',
        answers: [{ kind: 'score', name: 'grade', probabilities: best }],
      })),
      steps: fixture.steps,
    }),
  );
  expect(judgeData(other)['model']).toBe('fake:other');
});

it('infers decision-backed output and conversation types in defineEval without generics', async () => {
  const definition = defineEval({
    name: 'decision-types',
    dataset: { cases: [{ id: 'c', input: { question: 'q' }, expected: { reference: 'a' } }] },
    task: (input) => ({ answer: input.question, chat: fixture.conversation }),
    scorers: [
      stepsJudge({
        decisions: client(),
        steps: fixture.steps,
        input: (input: { question: string }) => input.question,
        output: (output: { answer: string }) => output.answer,
        expected: (expected: { reference: string }) => expected.reference,
      }),
      conversationStepsJudge({
        decisions: client(),
        steps: fixture.steps,
        output: (output: { chat: Conversation }) => output.chat,
      }),
    ],
  });
  expectTypeOf(definition).toEqualTypeOf<
    EvalDefinition<
      { question: string },
      { answer: string; chat: Conversation },
      { reference: string }
    >
  >();
  expect((await runEval(definition)).summary.ok).toBe(true);
});
