import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
  defineEval,
  fromFunction,
  infrastructureError,
  isInfrastructureError,
  type ModelClient,
  type ModelReply,
  runEval,
  type Scorer,
  type TokenUsage,
} from '@evalmany/core';
import { describe, expect, it, vi } from 'vitest';
import { type AnthropicClient, anthropicModel } from '../src/anthropic.js';
import { classifierJudge, type DagNode, dagJudge, rubricJudge, rubricV1 } from '../src/index.js';
import { type OpenaiChatClient, openaiModel } from '../src/openai.js';
import {
  aCase,
  caseIn,
  choiceText,
  evalOf,
  fakeContext,
  fakeModel,
  promptHashOf,
  type Reply,
  rejection,
  verdictText,
} from './helpers.js';

const RUBRIC = 'The answer says that a refund is possible within 30 days.';
const CHOICES = { polite: 1, neutral: 0.5, rude: 0 };
const refund = aCase('refund', 'Can I get a refund?', 'Yes, within 30 days.');

const rejectedEnvelopes = JSON.parse(
  readFileSync(new URL('../../../spec/fixtures/text-envelope-usage.json', import.meta.url), 'utf8'),
) as { id: string; reply: ModelReply; error: string; inputTokens?: number }[];

it.each(rejectedEnvelopes)('accounts for a rejected reply: $id', async (row) => {
  const judge = rubricJudge({ model: fromFunction('fake:judge', () => row.reply), rubric: RUBRIC });
  const result = await runEval(evalOf([judge], ['refund']));
  const trial = result.cases[0]?.trials[0];
  expect(trial).toMatchObject({ outcome: 'error', errorClass: 'infrastructure', scores: [] });
  expect(trial?.error?.message).toContain(row.error);
  expect(trial?.usage?.inputTokens).toBe(row.inputTokens);
  expect(result.summary.usage.inputTokens).toBe(row.inputTokens ?? 0);
});

describe('judges in a real run', () => {
  it('pass, fail and end in error, depending on the reply', async () => {
    const ids = ['good', 'bad', 'garbled'];
    const model = fakeModel((request) => {
      const id = caseIn(request, ids);
      if (id === 'good') return verdictText(true, 'meets it');
      if (id === 'bad') return verdictText(false, 'misses it');
      return 'I cannot decide';
    });
    const judge = rubricJudge({ model, rubric: RUBRIC });
    const result = await runEval(evalOf([judge], ids), { concurrency: 3 });

    expect(result.cases.map((c) => [c.caseId, c.outcome])).toEqual([
      ['good', 'pass'],
      ['bad', 'fail'],
      ['garbled', 'error'],
    ]);
    expect(result.cases[0]?.trials[0]?.scores[0]).toMatchObject({
      name: 'rubric',
      version: 'rubric@1:reply',
      value: 1,
      pass: true,
      reason: 'meets it',
      data: { judge: { model: 'fake:judge', template: 'rubric@1' } },
    });
    expect(result.cases[1]?.reason).toContain('misses it');
    // An unreadable reply is an infrastructure error: not a fail, and it has no score.
    const garbled = result.cases[2];
    expect(garbled).toMatchObject({ passes: 0, failures: 0, errors: 1 });
    expect(garbled?.trials[0]?.error?.name).toBe('InfrastructureError');
    expect(garbled?.trials[0]?.error?.message).toMatch(/^judge reply unreadable: /);
    expect(garbled?.trials[0]?.scores).toEqual([]);
    expect(result.summary).toMatchObject({ cases: { pass: 1, fail: 1, error: 1 }, ok: false });
  });

  // The third column has what the reason must name.
  it.each([
    ['a label that is not a choice', choiceText('friendly', 'It is nice.'), 'friendly'],
    ['a pass field instead of a label', verdictText(true), '"label"'],
    ['text that is not JSON', 'polite', 'JSON'],
  ])('end in error for %s', async (_name, reply, mention) => {
    const judge = classifierJudge({
      model: fakeModel([reply]),
      rubric: 'Rate the tone.',
      choices: CHOICES,
    });
    const result = await runEval(evalOf([judge], ['a']));
    expect(result.cases[0]).toMatchObject({ outcome: 'error', passes: 0, failures: 0, errors: 1 });
    expect(result.cases[0]?.reason).toContain('judge reply unreadable: ');
    expect(result.cases[0]?.reason).toContain(mention);
    expect(result.cases[0]?.trials[0]?.error?.name).toBe('InfrastructureError');
    expect(result.summary.ok).toBe(false);
  });

  it('record the label of a classifier on the trial', async () => {
    const judge = classifierJudge({
      model: fakeModel([choiceText('neutral')]),
      rubric: 'Rate the tone.',
      choices: CHOICES,
      name: 'tone',
    });
    const result = await runEval(evalOf([judge], ['a']));
    expect(result.cases[0]?.trials[0]?.scores[0]).toMatchObject({
      name: 'tone',
      version: 'classifier@1:reply',
      value: 0.5,
      pass: true,
      data: { label: 'neutral' },
    });
  });

  it('can be retried after an unreadable reply: the error does not count toward trials', async () => {
    const model = fakeModel(['garbage', verdictText(true)]);
    const judge = rubricJudge({ model, rubric: RUBRIC });
    const policy = { trials: 1, verdict: 'all', errorRetries: 1 } as const;
    const result = await runEval(evalOf([judge], ['a'], policy));
    expect(result.cases[0]).toMatchObject({ outcome: 'pass', passes: 1, failures: 0, errors: 1 });
    expect(model.requests).toHaveLength(2);
  });
});

describe('a failed model call', () => {
  // What a model client can throw, and the message that the judge gives. Core knows an HTTP error
  // and an abort without the wrap. A plain `Error` that has no `status` and no `code`, and a value
  // that is not an error, it would sort as a failure of quality.
  const thrown: [string, unknown, string][] = [
    [
      'an HTTP error',
      Object.assign(new Error('Service Unavailable'), { status: 503 }),
      'Service Unavailable',
    ],
    [
      'an abort',
      new DOMException('The operation was aborted.', 'AbortError'),
      'The operation was aborted.',
    ],
    ['a plain error', new Error('socket hang up'), 'socket hang up'],
    [
      'an error that is about infrastructure already',
      infrastructureError('bad gateway'),
      'bad gateway',
    ],
    ['a value that is not an error', 'quota exceeded', '"quota exceeded"'],
  ];
  const judges: [string, (model: ModelClient) => Scorer<string, string, string>][] = [
    ['rubricJudge', (model) => rubricJudge({ model, rubric: RUBRIC })],
    [
      'classifierJudge',
      (model) => classifierJudge({ model, rubric: 'Rate the tone.', choices: CHOICES }),
    ],
  ];

  describe.each(judges)('of %s', (_name, make) => {
    it.each(thrown)('wraps %s, and keeps it as the cause', async (_what, error, message) => {
      const model = fakeModel(() => {
        throw error;
      });
      const rejected = await rejection(
        Promise.resolve(make(model).score({ evalCase: refund, output: 'x', ctx: fakeContext() })),
      );
      expect(isInfrastructureError(rejected)).toBe(true);
      expect(rejected.name).toBe('InfrastructureError');
      expect(rejected.message).toBe(`judge model call failed: ${message}`);
      expect(rejected.cause).toBe(error);
      expect(model.requests).toHaveLength(1);
    });

    it('ends a case in error, not in fail, also for a plain error', async () => {
      const model = fakeModel(() => {
        throw new Error('socket hang up');
      });
      const result = await runEval(evalOf([make(model)], ['a']));
      expect(result.cases[0]).toMatchObject({
        outcome: 'error',
        passes: 0,
        failures: 0,
        errors: 1,
      });
      expect(result.cases[0]?.reason).toContain('judge model call failed: socket hang up');
      const [trial] = result.cases[0]?.trials ?? [];
      expect(trial?.scores).toEqual([]);
      expect(trial?.error).toMatchObject({
        name: 'InfrastructureError',
        cause: { message: 'socket hang up' },
      });
      expect(result.summary.ok).toBe(false);
    });
  });

  it('can be retried: the failed call does not count toward trials', async () => {
    const model = fakeModel(() => {
      if (model.requests.length === 1) throw new Error('socket hang up');
      return verdictText(true);
    });
    const judge = rubricJudge({ model, rubric: RUBRIC });
    const policy = { trials: 1, verdict: 'all', errorRetries: 1 } as const;
    const result = await runEval(evalOf([judge], ['a'], policy));
    expect(result.cases[0]).toMatchObject({ outcome: 'pass', passes: 1, failures: 0, errors: 1 });
    expect(model.requests).toHaveLength(2);
  });

  it('counts no tokens, because the model sent no reply', async () => {
    const model = fakeModel(() => {
      throw new Error('socket hang up');
    });
    const ctx = fakeContext();
    await rejection(
      Promise.resolve(
        rubricJudge({ model, rubric: RUBRIC }).score({ evalCase: refund, output: 'x', ctx }),
      ),
    );
    expect(ctx.usage).toEqual([]);
  });
});

describe('a picker that returns undefined, or throws', () => {
  // The mistake is in the picker or in the dataset, so the case ends in `error`: it is no answer.
  it.each(['input', 'output', 'expected', 'context'] as const)(
    'ends the case in error, as a TypeError, for the %s picker',
    async (picker) => {
      const model = fakeModel([verdictText(true)]);
      const judge = rubricJudge<string, string, string>({
        model,
        rubric: RUBRIC,
        [picker]: () => undefined,
      });
      const result = await runEval(evalOf([judge], ['a']));
      expect(result.cases[0]).toMatchObject({
        outcome: 'error',
        passes: 0,
        failures: 0,
        errors: 1,
      });
      expect(result.cases[0]?.trials[0]?.error).toMatchObject({
        name: 'TypeError',
        message: `rubricJudge: the ${picker} picker returned undefined for case a`,
      });
      expect(model.requests).toHaveLength(0);
    },
  );

  // The judge is a scorer: code of the user that throws gives a score that does not pass.
  it('gives a score that does not pass when a picker throws', async () => {
    const model = fakeModel([verdictText(true)]);
    const judge = rubricJudge<string, string, string>({
      model,
      rubric: RUBRIC,
      output: () => {
        throw new TypeError('the output has no summary');
      },
    });
    const result = await runEval(evalOf([judge], ['a']));
    expect(result.cases[0]).toMatchObject({ outcome: 'fail', passes: 0, failures: 1, errors: 0 });
    expect(result.cases[0]?.trials[0]?.scores[0]).toMatchObject({
      name: 'rubric',
      pass: false,
      value: 0,
      reason: 'the output has no summary',
    });
    expect(model.requests).toHaveLength(0);
  });
});

describe('usage', () => {
  type UsageCase = {
    id: string;
    raw?: unknown;
    counts?: unknown;
    outcome: 'pass' | 'error';
    recorded?: TokenUsage;
  };
  const fixtures = JSON.parse(
    readFileSync(
      new URL('../../../spec/fixtures/custom-model-usage.json', import.meta.url),
      'utf8',
    ),
  ) as UsageCase[];
  const rows: UsageCase[] = [
    ...fixtures,
    { id: 'map-shape', raw: new Map([['inputTokens', 7]]), outcome: 'error' },
    {
      id: 'sdk-metadata-without-counts',
      counts: { inputTokenDetails: { noCacheTokens: 3 } },
      outcome: 'error',
    },
    {
      id: 'sdk-token-details',
      counts: {
        inputTokens: 7,
        outputTokens: 2,
        inputTokenDetails: { cacheReadTokens: 3 },
        outputTokenDetails: { reasoningTokens: 1 },
      },
      outcome: 'pass',
      recorded: { inputTokens: 7, outputTokens: 2, cachedInputTokens: 3, reasoningTokens: 1 },
    },
    {
      id: 'flat-zero-overrides-sdk-details',
      counts: {
        inputTokens: 8,
        inputTokenDetails: { cacheReadTokens: 5 },
        outputTokenDetails: { reasoningTokens: 4 },
        cachedInputTokens: 0,
        reasoningTokens: 0,
      },
      outcome: 'pass',
      recorded: { inputTokens: 8, outputTokens: 0, cachedInputTokens: 0, reasoningTokens: 0 },
    },
    {
      id: 'unreadable-detail',
      counts: {
        inputTokens: 7,
        outputTokenDetails: {
          get reasoningTokens() {
            throw new Error('usage detail is not readable');
          },
        },
      },
      outcome: 'error',
    },
    {
      id: 'unreadable-count',
      counts: {
        inputTokens: 7,
        get outputTokens() {
          throw new Error('usage is not readable');
        },
      },
      outcome: 'error',
    },
  ];
  it.each(rows)('checks custom reply usage: $id', async (row) => {
    const usage = 'raw' in row ? row.raw : row.counts;
    const model = fakeModel([
      { text: verdictText(true), ...(usage === undefined ? {} : { usage: usage as TokenUsage }) },
    ]);
    const judge = rubricJudge({ model, rubric: RUBRIC });
    const result = await runEval(evalOf([judge], [row.id]));
    const trial = result.cases[0]?.trials[0];
    expect(result.cases[0]?.outcome).toBe(row.outcome);
    expect(trial?.usageBy?.scorers).toEqual(row.recorded);
    expect(result.summary.usage).toEqual(row.recorded ?? { inputTokens: 0, outputTokens: 0 });
    if (row.outcome === 'error')
      expect(trial).toMatchObject({
        errorClass: 'infrastructure',
        error: { name: 'InfrastructureError' },
        scores: [],
      });
  });

  it('classifies an unreadable reply usage property as infrastructure', async () => {
    const cause = new Error('usage property is not readable');
    const model = fromFunction('fake:judge', () => ({
      text: verdictText(true),
      model: 'fake',
      get usage(): TokenUsage {
        throw cause;
      },
    }));
    const judge = rubricJudge({ model, rubric: RUBRIC });
    const result = await runEval(evalOf([judge], ['unreadable-usage-property']));
    expect(result.cases[0]).toMatchObject({
      outcome: 'error',
      trials: [
        {
          errorClass: 'infrastructure',
          error: { name: 'InfrastructureError', cause: { message: cause.message } },
          scores: [],
        },
      ],
    });
    expect(result.cases[0]?.trials[0]?.usageBy).toBeUndefined();
  });

  it('retains the original cause of an unreadable count', async () => {
    const cause = new Error('unreadable count');
    const model = fromFunction('fake:judge', () => ({
      text: verdictText(true),
      model: 'fake',
      usage: {
        inputTokens: 8,
        get outputTokens(): number {
          throw cause;
        },
      },
    }));
    const ctx = fakeContext();
    const judge = rubricJudge({ model, rubric: RUBRIC });
    const error = await rejection(
      Promise.resolve(judge.score({ evalCase: refund, output: 'x', ctx })),
    );
    expect(isInfrastructureError(error)).toBe(true);
    expect(error.cause).toBe(cause);
    expect(ctx.usage).toEqual([]);
  });

  it.each([undefined, 5])(
    'keeps the invalid text error when usage is unreadable: %s',
    async (text) => {
      const usage = vi.fn(() => {
        throw new Error('usage property is not readable');
      });
      const json = vi.fn(() => ({ pass: true, reason: 'valid' }));
      const model = fromFunction(
        'fake:judge',
        () =>
          ({
            text,
            model: 'fake',
            get usage() {
              return usage();
            },
            get json() {
              return json();
            },
          }) as unknown as ModelReply,
      );
      const ctx = fakeContext();
      const judge = rubricJudge({ model, rubric: RUBRIC });
      const error = await rejection(
        Promise.resolve(judge.score({ evalCase: refund, output: 'x', ctx })),
      );
      expect(isInfrastructureError(error)).toBe(true);
      expect(error.message).toContain('text must be a string');
      expect(usage).toHaveBeenCalledTimes(1);
      expect(json).not.toHaveBeenCalled();
      expect(ctx.usage).toEqual([]);
    },
  );

  it.each(['text', 'model'] as const)('does not format invalid envelope %s', async (field) => {
    const reads: string[] = [];
    const reply = {
      get usage() {
        reads.push('usage');
        return { inputTokens: 7 };
      },
      get json() {
        reads.push('json');
        return { pass: true, reason: 'valid' };
      },
      text: '',
      model: 'fake',
    };
    Object.defineProperty(reply, field, { value: reply });
    const ctx = fakeContext();
    const judge = rubricJudge({ model: fromFunction('fake:judge', () => reply), rubric: RUBRIC });
    const error = await rejection(
      Promise.resolve(judge.score({ evalCase: refund, output: 'x', ctx })),
    );
    expect(isInfrastructureError(error)).toBe(true);
    expect(error.message).toContain(`${field} must be`);
    expect(reads).toEqual(['usage']);
    expect(ctx.usage).toEqual([{ inputTokens: 7 }]);
  });

  it('records usage before a structured-output getter throws and preserves its cause', async () => {
    const cause = new Error('json property is not readable');
    const ctx = fakeContext();
    const usage = { inputTokens: 7, outputTokens: 2 };
    const model = fromFunction('fake:judge', () => ({
      text: '',
      model: 'fake',
      usage,
      get json() {
        expect(ctx.usage).toEqual([usage]);
        throw cause;
      },
    }));
    const judge = rubricJudge({ model, rubric: RUBRIC });
    const error = await rejection(
      Promise.resolve(judge.score({ evalCase: refund, output: 'x', ctx })),
    );
    expect(isInfrastructureError(error)).toBe(true);
    expect(error.cause).toBe(cause);
    expect(ctx.usage).toEqual([usage]);
  });

  it('goes to the trial context, also for a reply that cannot be read', async () => {
    const model = fakeModel([
      { text: verdictText(true), usage: { inputTokens: 120, outputTokens: 30 } },
      { text: 'nonsense', usage: { inputTokens: 100, outputTokens: 9 } },
    ]);
    const judge = rubricJudge({ model, rubric: RUBRIC });
    const ctx = fakeContext();
    await judge.score({ evalCase: refund, output: 'x', ctx });
    await expect(judge.score({ evalCase: refund, output: 'x', ctx })).rejects.toThrow('unreadable');
    expect(ctx.usage).toEqual([
      { inputTokens: 120, outputTokens: 30 },
      { inputTokens: 100, outputTokens: 9 },
    ]);
  });

  it('is not added when the model reports none', async () => {
    const ctx = fakeContext();
    const judge = rubricJudge({ model: fakeModel([verdictText(true)]), rubric: RUBRIC });
    await judge.score({ evalCase: refund, output: 'x', ctx });
    expect(ctx.usage).toEqual([]);
  });

  it('shows on the trial, for a pass and for an unreadable reply', async () => {
    const ids = ['good', 'garbled'];
    const model = fakeModel((request) =>
      caseIn(request, ids) === 'good'
        ? { text: verdictText(true), usage: { inputTokens: 50, outputTokens: 7 } }
        : { text: 'garbage', usage: { inputTokens: 40, outputTokens: 3 } },
    );
    const judge = rubricJudge({ model, rubric: RUBRIC });
    const result = await runEval(evalOf([judge], ids));
    expect(result.cases[0]?.trials[0]?.usage).toEqual({ inputTokens: 50, outputTokens: 7 });
    expect(result.cases[1]?.trials[0]).toMatchObject({
      outcome: 'error',
      usage: { inputTokens: 40, outputTokens: 3 },
    });
  });
});

describe('signal', () => {
  it('goes to the model', async () => {
    const model = fakeModel([verdictText(true)]);
    const ctx = fakeContext();
    await rubricJudge({ model, rubric: RUBRIC }).score({ evalCase: refund, output: 'x', ctx });
    expect(model.signals).toHaveLength(1);
    expect(model.signals[0]).toBe(ctx.signal);
  });

  it('is the signal of the trial, so aborting the run reaches a model that waits', async () => {
    const run = new AbortController();
    // The model gets the request, the run aborts, and the model never answers.
    const model = fakeModel(() => {
      run.abort();
      return Promise.withResolvers<Reply>().promise;
    });
    const inner = rubricJudge({ model, rubric: RUBRIC });
    let trialSignal: AbortSignal | undefined;
    const spy: Scorer<string, string, string> = {
      ...inner,
      score(args) {
        trialSignal = args.ctx.signal;
        return inner.score(args);
      },
    };
    const result = await runEval(evalOf([spy], ['a']), { signal: run.signal });
    expect(result.cases[0]).toMatchObject({ outcome: 'error' });
    expect(model.signals[0]).toBe(trialSignal);
    expect(trialSignal?.aborted).toBe(true);
  });
});

describe('promptHash', () => {
  const ctx = fakeContext();
  const rubricScore = (
    rubric: string,
    template = rubricV1,
    model = fakeModel([verdictText(true)]),
  ) => rubricJudge({ model, rubric, template }).score({ evalCase: refund, output: 'x', ctx });
  const classifierScore = (choices: Record<string, number>) =>
    classifierJudge({ model: fakeModel([choiceText('a')]), rubric: 'r', choices }).score({
      evalCase: refund,
      output: 'x',
      ctx,
    });

  it('is the SHA-256 of the system prompt that the model got', async () => {
    const model = fakeModel([verdictText(true)]);
    const score = await rubricScore(RUBRIC, rubricV1, model);
    const expected = createHash('sha256').update(model.systemPrompt(), 'utf8').digest('hex');
    expect(promptHashOf(score)).toBe(`sha256:${expected}`);
  });

  it('is the same for every case and every judge with the same rubric and template', async () => {
    const make = () => rubricJudge({ model: fakeModel(() => verdictText(true)), rubric: RUBRIC });
    const score = (evalCase: typeof refund, output: string) =>
      make().score({ evalCase, output, ctx });
    const hashes = [
      await score(refund, 'one'),
      await score(aCase('other', 'another input', 'another answer'), 'two'),
      await score(refund, 'one'),
    ].map(promptHashOf);
    expect(new Set(hashes).size).toBe(1);
  });

  it('does not depend on the model', async () => {
    const a = await rubricScore(RUBRIC, rubricV1, fakeModel([verdictText(true)], 'a:one'));
    const b = await rubricScore(RUBRIC, rubricV1, fakeModel([verdictText(true)], 'b:two'));
    expect(promptHashOf(a)).toBe(promptHashOf(b));
  });

  it('changes when the rubric changes, although the version does not', async () => {
    const a = await rubricScore(RUBRIC);
    const b = await rubricScore(`${RUBRIC} Be strict.`);
    expect(promptHashOf(a)).not.toBe(promptHashOf(b));
  });

  it('changes when the text of the template changes', async () => {
    const edited = { ...rubricV1, system: `${rubricV1.system}\nBe brief.` };
    const a = await rubricScore(RUBRIC);
    const b = await rubricScore(RUBRIC, edited);
    expect(promptHashOf(a)).not.toBe(promptHashOf(b));
  });

  it('changes when the labels of a classifier change, not when their scores change', async () => {
    const base = await classifierScore({ a: 1, b: 0 });
    expect(promptHashOf(await classifierScore({ a: 0.9, b: 0.1 }))).toBe(promptHashOf(base));
    expect(promptHashOf(await classifierScore({ a: 1, b: 0, c: 0 }))).not.toBe(promptHashOf(base));
    expect(promptHashOf(await classifierScore({ b: 0, a: 1 }))).not.toBe(promptHashOf(base));
  });
});

describe('expected', () => {
  it('is a string for every case, or a function of the expected of the case', async () => {
    const model = fakeModel([verdictText(true), verdictText(true)]);
    const ctx = fakeContext();
    await rubricJudge<string, string, string>({ model, rubric: RUBRIC, expected: 'fixed' }).score({
      evalCase: refund,
      output: 'x',
      ctx,
    });
    await rubricJudge<string, string, string>({
      model,
      rubric: RUBRIC,
      expected: (answer) => answer.toUpperCase(),
    }).score({ evalCase: refund, output: 'x', ctx });
    expect(model.requests[0]?.messages[1]?.content).toContain('<expected>\nfixed\n</expected>');
    expect(model.requests[1]?.messages[1]?.content).toContain(
      '<expected>\nYES, WITHIN 30 DAYS.\n</expected>',
    );
  });

  it('is not called for a case without expected', async () => {
    const model = fakeModel([verdictText(true)]);
    const pick = vi.fn((answer: string) => answer);
    await rubricJudge<string, string, string>({ model, rubric: RUBRIC, expected: pick }).score({
      evalCase: { id: 'bare', input: 'q' },
      output: 'x',
      ctx: fakeContext(),
    });
    expect(pick).not.toHaveBeenCalled();
    expect(model.requests[0]?.messages[1]?.content).toContain('<expected>\n(none)\n</expected>');
  });

  it('throws, naming the judge and the picker, when the picker returns undefined', async () => {
    const model = fakeModel([verdictText(true)]);
    const judge = rubricJudge<string, string, string>({
      model,
      rubric: RUBRIC,
      expected: () => undefined,
    });
    const error = await rejection(
      Promise.resolve(judge.score({ evalCase: refund, output: 'x', ctx: fakeContext() })),
    );
    expect(error.message).toBe(
      'rubricJudge: the expected picker returned undefined for case refund',
    );
    expect(model.requests).toHaveLength(0);
  });
});

describe('input and output pickers', () => {
  it('may return text', async () => {
    const model = fakeModel([verdictText(true)]);
    await rubricJudge<string, string, string>({
      model,
      rubric: RUBRIC,
      input: (question) => question.toUpperCase(),
      output: (answer) => `[${answer}]`,
    }).score({ evalCase: refund, output: 'x', ctx: fakeContext() });
    const user = model.requests[0]?.messages[1]?.content ?? '';
    expect(user).toContain('<input>\nCAN I GET A REFUND?\n</input>');
    expect(user).toContain('<output>\n[x]\n</output>');
  });

  it.each(['input', 'output'] as const)(
    'throw, naming the judge and the picker, when the %s picker returns undefined',
    async (picker) => {
      const model = fakeModel([verdictText(true)]);
      const judge = rubricJudge<string, string, string>({
        model,
        rubric: RUBRIC,
        [picker]: () => undefined,
      });
      const error = await rejection(
        Promise.resolve(judge.score({ evalCase: refund, output: 'x', ctx: fakeContext() })),
      );
      expect(error.message).toBe(
        `rubricJudge: the ${picker} picker returned undefined for case refund`,
      );
      expect(model.requests).toHaveLength(0);
    },
  );
});

describe('option types', () => {
  const model = fakeModel([]);

  it('are checked when the judge is created', () => {
    expect(() => rubricJudge({ model: {} as never, rubric: RUBRIC })).toThrow(
      /^rubricJudge: model must be a ModelClient/,
    );
    expect(() => rubricJudge({ model, rubric: RUBRIC, name: 3 as never })).toThrow(
      /^rubricJudge: name must be a non-empty string/,
    );
    expect(() => rubricJudge({ model, rubric: RUBRIC, input: 'q' as never })).toThrow(
      /^rubricJudge: input must be a function/,
    );
    expect(() => rubricJudge({ model, rubric: RUBRIC, output: 1 as never })).toThrow(
      /^rubricJudge: output must be a function/,
    );
    expect(() => rubricJudge({ model, rubric: RUBRIC, expected: 3 as never })).toThrow(
      /^rubricJudge: expected must be a string or a function/,
    );
    expect(() =>
      classifierJudge({ model, rubric: RUBRIC, choices: CHOICES, passLabel: 'yes' as never }),
    ).toThrow(/^classifierJudge: passLabel must be a function/);
  });

  const generate = async () => ({ text: '' });
  it.each([
    ['null', null],
    ['a text', 'openai:gpt-5'],
    ['an object without an id and a generate function', {}],
    ['a client without a generate function', { id: 'fake:judge' }],
    ['a client without an id', { generate }],
    ['a client whose id is no text', { id: 7, generate }],
    ['a client whose generate is no function', { id: 'fake:judge', generate: 'x' }],
  ])('refuse a model that is %s, with a TypeError that names the judge', (_name, bad) => {
    const make = () => rubricJudge({ model: bad as never, rubric: RUBRIC });
    expect(make).toThrow(TypeError);
    expect(make).toThrow(
      /^rubricJudge: model must be a ModelClient \(an id and a generate function\), got /,
    );
  });

  it('throw a TypeError', () => {
    expect(() => rubricJudge({ model, rubric: RUBRIC, expected: 3 as never })).toThrow(TypeError);
  });
});

describe('prompt hash', () => {
  const sha = (system: string) =>
    `sha256:${createHash('sha256').update(system, 'utf8').digest('hex')}`;

  it('follows the system prompt of each case, also when the prompt alternates A, B, A', async () => {
    const model = fakeModel(() => verdictText(true));
    // A custom template may put a per-case value such as the output in the system text.
    const template = { ...rubricV1, system: `${rubricV1.system}\nThe output: {{output}}` };
    const judge = rubricJudge({ model, rubric: RUBRIC, template });
    const ctx = fakeContext();
    const hashes: string[] = [];
    for (const output of ['A', 'B', 'A']) {
      hashes.push(promptHashOf(await judge.score({ evalCase: refund, output, ctx })));
    }
    const systems = model.requests.map(
      (request) => request.messages.find((message) => message.role === 'system')?.content ?? '',
    );
    expect(systems[0]).not.toBe(systems[1]);
    expect(systems[0]).toBe(systems[2]);
    expect(hashes).toEqual(systems.map(sha));
  });

  it('gives each call the hash of its own system prompt, also when the calls overlap', async () => {
    const model = fakeModel(() => verdictText(true));
    const strict = fakeModel(() => verdictText(true));
    const judge = rubricJudge({ model, rubric: RUBRIC });
    const other = rubricJudge({ model: strict, rubric: `${RUBRIC} Be strict.` });
    const ctx = fakeContext();
    const scores = await Promise.all([
      judge.score({ evalCase: refund, output: 'one', ctx }),
      other.score({ evalCase: refund, output: 'two', ctx }),
      judge.score({ evalCase: refund, output: 'three', ctx }),
    ]);
    expect(scores.map(promptHashOf)).toEqual([
      sha(model.systemPrompt()),
      sha(strict.systemPrompt()),
      sha(model.systemPrompt()),
    ]);
  });
});

const refusals = JSON.parse(
  readFileSync(new URL('../../../spec/fixtures/text-refusals.json', import.meta.url), 'utf8'),
) as {
  api: 'chat' | 'responses' | 'anthropic';
  body: Record<string, unknown>;
  usage: TokenUsage;
}[];
const binary: DagNode[] = [
  { id: 'q', kind: 'judgment', question: 'Correct?', edges: { true: 'yes', false: 'no' } },
  { id: 'yes', kind: 'verdict', score: 1 },
  { id: 'no', kind: 'verdict', score: 0 },
];
const run = (model: ModelClient, kind: 'rubric' | 'dag') =>
  runEval(
    defineEval({
      name: 'text boundary',
      dataset: { cases: [{ id: 'c', input: 'q' }] },
      task: () => 'a',
      scorers: [
        kind === 'dag'
          ? dagJudge({ model, graph: binary })
          : rubricJudge({ model, rubric: 'Correct.' }),
      ],
    }),
  );

const refusalCases = refusals.flatMap((row) =>
  (['rubric', 'dag'] as const).flatMap((kind) =>
    [true, false].map((metered) => ({ ...row, kind, metered })),
  ),
);
it.each(refusalCases)('retains $api $kind refusal usage (metered: $metered)', async (row) => {
  const { kind, metered } = row;
  const body = { ...row.body, usage: metered ? row.body['usage'] : undefined };
  const create = async () => body;
  const model =
    row.api === 'anthropic'
      ? anthropicModel({
          client: { messages: { create } } as unknown as AnthropicClient,
          model: 'm',
        })
      : openaiModel({
          client: {
            chat: { completions: { create } },
            responses: { create },
          } as unknown as OpenaiChatClient,
          model: 'm',
          api: row.api,
        });
  const result = await run(model, kind);
  const trial = result.cases[0]?.trials[0];
  expect(result.cases[0]?.outcome).toBe('error');
  expect(trial?.error?.name).toBe('InfrastructureError');
  expect(result.summary.usage.inputTokens).toBe(metered ? 17 : 0);
  expect(result.summary.usage.outputTokens).toBe(metered ? 3 : 0);
  expect(result.summary.usage.cost).toBe(metered ? row.usage.cost : undefined);
  if (metered) expect(trial?.usageBy?.scorers).toMatchObject(row.usage);
});

it('classifies missing text envelopes as infrastructure without swallowing picker failures', async () => {
  for (const kind of ['rubric', 'dag'] as const) {
    const model = {
      id: 'missing:reply',
      async generate() {
        return null;
      },
    } as unknown as ModelClient;
    const result = await run(model, kind);
    expect(result.cases[0]?.outcome).toBe('error');
    expect(result.cases[0]?.trials[0]?.error?.name).toBe('InfrastructureError');
    const options = {
      model,
      output: () => {
        throw new Error('ordinary picker failure');
      },
    };
    const picked =
      kind === 'dag'
        ? dagJudge({ ...options, graph: binary })
        : rubricJudge({ ...options, rubric: 'Correct.' });
    const control = await runEval(
      defineEval({
        name: 'picker control',
        dataset: { cases: [aCase('c', 'q')] },
        task: () => 'a',
        scorers: [picked],
      }),
    );
    expect(control.cases[0]?.outcome).toBe('fail');
  }
});
