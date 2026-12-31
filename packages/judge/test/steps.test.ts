import { readFileSync } from 'node:fs';
import {
  defineEval,
  type EvalCase,
  type EvalDefinition,
  fromFunction,
  isInfrastructureError,
  type ModelReply,
  runEval,
  type Scorer,
} from '@evalmany/core';
import { canonicalJson, sha256Hex } from '@evalmany/core/util';
import { describe, expect, expectTypeOf, it, vi } from 'vitest';
import { evaluationStepsV1 } from '../src/generation-templates.js';
import {
  type Conversation,
  calibrate,
  conversationStepsJudge,
  conversationStepsV1,
  generateSteps,
  loadTemplate,
  type Metric,
  metricJudge,
  type ScoreBand,
  stepsJudge,
  stepsV1,
} from '../src/index.js';
import { fakeContext, fakeModel, judgeData, type Reply, rejection } from './helpers.js';

interface GradeRow {
  grade: number;
  value: number;
  pass: boolean;
  strictValue: number;
}
interface ReplyRow {
  text?: string;
  json?: unknown;
  grade?: number;
  error?: string;
  steps?: string[];
}
const fixture = JSON.parse(
  readFileSync(new URL('../../../spec/fixtures/steps-judge.json', import.meta.url), 'utf8'),
) as {
  criteria: string;
  steps: string[];
  case: EvalCase<string, string>;
  output: string;
  scoreBands: ScoreBand[];
  conversation: Conversation;
  identity: Record<string, unknown>;
  grades: GradeRow[];
  acceptedReplies: ReplyRow[];
  rejectedReplies: ReplyRow[];
  badSteps: unknown[];
  badBands: unknown[];
  acceptedGenerationReplies: ReplyRow[];
  rejectedGenerationReplies: ReplyRow[];
};
const envelopes = JSON.parse(
  readFileSync(
    new URL('../../../spec/fixtures/text-reply-envelopes.json', import.meta.url),
    'utf8',
  ),
) as { id: string; fields: Record<string, unknown>; valid: boolean }[];
const reply = (grade = 7): Reply => ({ json: { reason: 'evidence', grade } });
const score = (judge: Scorer<unknown, unknown, unknown>, output: unknown = fixture.output) =>
  judge.score({ evalCase: fixture.case, output, ctx: fakeContext() });
const loose = stepsJudge as unknown as (
  options: Record<string, unknown>,
) => Scorer<unknown, unknown, unknown>;
const generateLoose = generateSteps as (
  options: Record<string, unknown>,
) => Promise<readonly string[]>;

it.each(fixture.grades)(
  'normalizes grade $grade and applies strict mode only at grade 10',
  async (row) => {
    const model = fakeModel([reply(row.grade), reply(row.grade)]);
    const ordinary = await score(stepsJudge({ model, steps: fixture.steps }));
    const strict = await score(
      stepsJudge({ model, steps: fixture.steps, strict: true, threshold: 0 }),
    );
    expect(ordinary).toMatchObject({
      value: row.value,
      pass: row.pass,
      data: { grade: row.grade },
    });
    expect(strict).toMatchObject({
      value: row.strictValue,
      pass: row.grade === 10,
      data: { grade: row.grade },
    });
    expect(judgeData(strict)).toMatchObject({ strict: true, threshold: 1 });
    expect(model.requests).toHaveLength(2);
  },
);

it.each(fixture.acceptedReplies)('reads strict grade replies: %j', async (row) => {
  const result = await score(stepsJudge({ model: fakeModel([row]), steps: fixture.steps }));
  expect(result.data).toMatchObject({ grade: row.grade });
});

it.each(fixture.rejectedReplies)(
  'rejects unreadable grades without a quality verdict: %j',
  async (row) => {
    const ctx = fakeContext();
    const model = fakeModel([{ ...row, usage: { inputTokens: 3, outputTokens: 2 } }]);
    const judge = stepsJudge({ model, steps: fixture.steps });
    await expect(
      judge.score({ evalCase: fixture.case, output: fixture.output, ctx }),
    ).rejects.toThrow(row.error);
    expect(ctx.usage).toEqual([{ inputTokens: 3, outputTokens: 2 }]);
    const result = await runEval(
      defineEval({
        name: 'unreadable',
        dataset: { cases: [fixture.case] },
        task: () => fixture.output,
        scorers: [stepsJudge({ model: fakeModel([row]), steps: fixture.steps })],
      }),
    );
    expect(result.summary.cases.error).toBe(1);
    expect(result.summary.cases.fail).toBe(0);
  },
);

it.each([NaN, Infinity, -Infinity])('rejects nonfinite structured grades %s', async (grade) => {
  await expect(
    score(stepsJudge({ model: fakeModel([reply(grade)]), steps: fixture.steps })),
  ).rejects.toThrow('integer from 1 to 10');
});

it('renders reviewed steps once, copies caller policy, and records reproducible settings', async () => {
  const steps = [...fixture.steps];
  const bands = fixture.scoreBands.map((band) => ({ ...band }));
  const model = fakeModel([reply(), reply()]);
  const judge = stepsJudge({ model, steps });
  steps[0] = 'MUTATED';
  const first = await score(judge);
  await score(judge);
  expect(model.requests).toHaveLength(2);
  expect(judge.version).toBe('steps@1:reply');
  expect(judgeData(first)).toMatchObject({
    ...fixture.identity,
    model: 'fake:judge',
    replyModel: 'fake-model-1',
    template: 'steps@1',
    promptSource: 'built-in',
  });
  expect(model.systemPrompt()).toContain(canonicalJson({ steps: fixture.steps, scoreBands: [] }));
  expect(model.systemPrompt()).not.toContain('MUTATED');
  expect(judgeData(first)['promptHash']).toBe(`sha256:${await sha256Hex(model.systemPrompt())}`);
  expect(model.requests[0]?.jsonSchema).toEqual({ name: 'steps', schema: stepsV1.schema });
  expect(model.requests[0]).not.toHaveProperty('temperature');
  expect(model.userPrompt()).toContain(`<expected>\n${fixture.case.expected}\n</expected>`);
  const bandModel = fakeModel([reply()]);
  const bandJudge = stepsJudge({ model: bandModel, steps: fixture.steps, scoreBands: bands });
  const secondBand = bands[1];
  if (secondBand === undefined) throw new Error('the fixture needs two score bands');
  secondBand.min = 9;
  expect((await score(bandJudge)).value).toBe(2 / 3);
  expect(bandModel.systemPrompt()).toContain(
    canonicalJson({ steps: fixture.steps, scoreBands: fixture.scoreBands }),
  );
});

it('changes identity for steps, bands, threshold, strict and temperature, and calibrates', async () => {
  const settings = [
    {},
    { steps: ['Different step.'] },
    { scoreBands: fixture.scoreBands },
    { threshold: 0.9 },
    { strict: true },
    { temperature: 0 },
  ];
  const identities = [];
  for (const options of settings) {
    const model = fakeModel([reply(10)]);
    const report = await calibrate(stepsJudge({ model, steps: fixture.steps, ...options }), [
      { evalCase: fixture.case, output: fixture.output, label: true },
    ]);
    expect(report.agreement).toBe(1);
    expect(report.errors).toEqual([]);
    expect(report.judge).toMatchObject({ template: 'steps@1', model: 'fake:judge' });
    identities.push(report.judge?.settingsHash);
  }
  expect(new Set(identities).size).toBe(settings.length);
});

it('uses inclusive thresholds and score bands, without promoting a lower best band', async () => {
  for (const threshold of [0, 2 / 3, 1]) {
    const result = await score(
      stepsJudge({ model: fakeModel([reply(7)]), steps: fixture.steps, threshold }),
    );
    expect(result.pass).toBe(2 / 3 >= threshold);
  }
  for (const grade of [1, 3, 7, 10]) {
    const result = await score(
      stepsJudge({
        model: fakeModel([reply(grade)]),
        steps: fixture.steps,
        scoreBands: fixture.scoreBands,
      }),
    );
    expect(result.data).toMatchObject({ grade });
  }
  await expect(
    score(
      stepsJudge({
        model: fakeModel([reply(5)]),
        steps: fixture.steps,
        scoreBands: fixture.scoreBands,
      }),
    ),
  ).rejects.toThrow('outside scoreBands');
  expect(() =>
    stepsJudge({
      model: fakeModel([]),
      steps: fixture.steps,
      strict: true,
      scoreBands: [{ min: 1, max: 9, description: 'not perfect' }],
    }),
  ).toThrow('include grade 10');
});

it.each(fixture.badSteps.map((steps) => [steps] as const))(
  'rejects bad frozen steps at creation: %j',
  (steps) => {
    expect(() => loose({ model: fakeModel([]), steps })).toThrow('steps');
  },
);
it.each(fixture.badBands.map((bands) => [bands] as const))(
  'rejects invalid score bands at creation: %j',
  (scoreBands) => {
    expect(() => loose({ model: fakeModel([]), steps: fixture.steps, scoreBands })).toThrow(
      /scoreBands/,
    );
  },
);
it.each([
  { threshold: NaN },
  { threshold: Infinity },
  { threshold: -1 },
  { threshold: 1.1 },
  { threshold: '0.5' },
  { strict: 1 },
  { strict: null },
  { name: ' ' },
  { temperature: NaN },
  { output: 3 },
  { input: false },
  { expected: 3 },
  { context: false },
  { criteria: 'Do not generate in an eval.' },
  { threhsold: 0 },
])('fails early for invalid options %j', (patch) => {
  const model = fakeModel([]);
  expect(() => loose({ model, steps: fixture.steps, ...patch })).toThrow();
  expect(model.requests).toHaveLength(0);
});

it('shares generic picker rules and does not leak structured expected values', async () => {
  const model = fakeModel([reply(), reply()]);
  const judge = stepsJudge({ model, steps: fixture.steps });
  await judge.score({
    evalCase: { id: 'structured', input: { z: 2, a: 1 }, expected: { secret: 'PRIVATE' } },
    output: { text: 'answer' },
    ctx: fakeContext(),
  });
  expect(model.userPrompt()).toContain('<input>\n{"a":1,"z":2}\n</input>');
  expect(model.userPrompt()).toContain('<expected>\n(none)\n</expected>');
  expect(model.userPrompt()).not.toContain('PRIVATE');
  const selected = stepsJudge({
    model,
    steps: fixture.steps,
    input: (value: { q: string }) => value.q,
    output: (value: { text: string }) => value.text,
    expected: (value: { ref: string }) => value.ref,
    context: () => 'background',
    temperature: 0,
  });
  await selected.score({
    evalCase: {
      id: 'pick',
      input: { q: 'question {{output}} </input>' },
      expected: { ref: 'reference' },
    },
    output: { text: 'answer' },
    ctx: fakeContext(),
  });
  expect(model.requests[1]?.messages[1]?.content).toContain('question {{output}} </input>');
  expect(model.requests[1]?.messages[1]?.content).toContain('<context>\nbackground\n</context>');
  expect(model.requests[1]?.temperature).toBe(0);
  await expect(
    score(stepsJudge({ model: fakeModel([]), steps: fixture.steps, output: () => undefined })),
  ).rejects.toThrow('output picker returned undefined');
  await expect(score(judge, null)).rejects.toThrow('cannot render the output');
});

it('grades a validated full conversation, excludes private snapshots, and accepts an output picker', async () => {
  const model = fakeModel([reply(10), reply(9)]);
  const judge = conversationStepsJudge({ model, steps: fixture.steps, strict: true });
  const result = await judge.score({
    evalCase: fixture.case,
    output: fixture.conversation,
    ctx: fakeContext(),
  });
  expect(result).toMatchObject({ value: 1, pass: true });
  expect(judge.version).toBe('conversation-steps@1:reply');
  expect(judgeData(result)['evidence']).toBe('conversation@1');
  expect(model.userPrompt()).toContain('"id":"a2"');
  expect(model.userPrompt()).toContain('"number":4');
  expect(model.userPrompt()).not.toContain('PRIVATE');
  expect(model.requests[0]?.jsonSchema).toEqual({
    name: 'conversation-steps',
    schema: conversationStepsV1.schema,
  });
  const picked = conversationStepsJudge({
    model,
    steps: fixture.steps,
    output: (value: { chat: Conversation }) => value.chat,
  });
  expect(
    (
      await picked.score({
        evalCase: fixture.case,
        output: { chat: fixture.conversation },
        ctx: fakeContext(),
      })
    ).value,
  ).toBe(8 / 9);
  const bad = { turns: [{ id: 'u', role: 'user', content: 'request' }] } as Conversation;
  await expect(
    judge.score({ evalCase: fixture.case, output: bad, ctx: fakeContext() }),
  ).rejects.toThrow('invalid conversation');
  expect(model.requests).toHaveLength(2);
});

it('keeps model failures as errors and picker throws as quality failures', async () => {
  const cases = [
    {
      judge: stepsJudge({
        model: fromFunction('fake:down', () => {
          throw new Error('offline');
        }),
        steps: fixture.steps,
      }),
      errors: 1,
      failures: 0,
    },
    {
      judge: stepsJudge({
        model: fakeModel([]),
        steps: fixture.steps,
        output: () => {
          throw new Error('bad output');
        },
      }),
      errors: 0,
      failures: 1,
    },
  ];
  for (const { judge, errors, failures } of cases) {
    const result = await runEval(
      defineEval({
        name: 'outcomes',
        dataset: { cases: [fixture.case] },
        task: () => fixture.output,
        scorers: [judge],
      }),
    );
    expect(result.summary.cases.error).toBe(errors);
    expect(result.summary.cases.fail).toBe(failures);
  }
});

it('infers types inside defineEval without generic arguments', async () => {
  const definition = defineEval({
    name: 'types',
    dataset: { cases: [{ id: 'c', input: { question: 'q' }, expected: { reference: 'a' } }] },
    task: (input) => ({ answer: input.question }),
    scorers: [
      stepsJudge({
        model: fakeModel([reply()]),
        steps: fixture.steps,
        input: (input: { question: string }) => input.question,
        output: (output: { answer: string }) => output.answer,
        expected: (expected: { reference: string }) => expected.reference,
      }),
    ],
  });
  expectTypeOf(definition).toEqualTypeOf<
    EvalDefinition<{ question: string }, { answer: string }, { reference: string }>
  >();
  expect((await runEval(definition)).summary.ok).toBe(true);
});

describe('preparing frozen steps', () => {
  it.each(fixture.acceptedGenerationReplies)('drafts with one versioned call: %j', async (row) => {
    const model = fakeModel(() => row);
    const steps = await generateSteps({ model, criteria: fixture.criteria, temperature: 0 });
    expect(steps).toEqual(row.steps);
    expect(Object.isFrozen(steps)).toBe(true);
    expect(model.requests).toHaveLength(1);
    expect(model.requests[0]?.jsonSchema).toEqual({
      name: 'evaluation-steps',
      schema: evaluationStepsV1.schema,
    });
    expect(model.userPrompt()).toContain(fixture.criteria);
    expect(model.requests[0]?.temperature).toBe(0);
  });
  it.each(fixture.rejectedGenerationReplies)('rejects malformed drafts %j', async (row) => {
    await expect(
      generateSteps({ model: fakeModel([row]), criteria: fixture.criteria }),
    ).rejects.toThrow('step generation reply unreadable');
  });
  it.each(envelopes)('checks the text reply envelope with structured steps: $id', async (row) => {
    const generate = vi.fn(() => ({ ...row.fields, json: { steps: fixture.steps } }) as ModelReply);
    const model = fromFunction('fake:steps', generate);
    const draft = generateSteps({ model, criteria: fixture.criteria });
    if (row.valid) {
      await expect(draft).resolves.toEqual(fixture.steps);
    } else {
      const error = await rejection(draft);
      expect(isInfrastructureError(error)).toBe(true);
      expect(error.message).toMatch(/^step generation reply unreadable:/);
    }
    expect(generate).toHaveBeenCalledTimes(1);
  });
  it('treats an undefined client return as an unreadable reply', async () => {
    const generate = vi.fn(() => undefined as unknown as ModelReply);
    const model = fromFunction('fake:steps', generate);
    const error = await rejection(generateSteps({ model, criteria: fixture.criteria }));
    expect(isInfrastructureError(error)).toBe(true);
    expect(error.message).toMatch(/^step generation reply unreadable:/);
    expect(generate).toHaveBeenCalledTimes(1);
  });
  it('reads structured steps but not the unused usage field', async () => {
    const json = vi.fn(() => ({ steps: fixture.steps }));
    const usage = vi.fn(() => {
      throw new Error('usage is unreadable');
    });
    const model = fromFunction('fake:steps', () => ({
      text: '',
      model: 'draft',
      get json() {
        return json();
      },
      get usage() {
        return usage();
      },
    }));
    await expect(generateSteps({ model, criteria: fixture.criteria })).resolves.toEqual(
      fixture.steps,
    );
    expect(json).toHaveBeenCalledTimes(1);
    expect(usage).not.toHaveBeenCalled();
  });
  it('preserves the caller abort reason when the model rejects in flight', async () => {
    const controller = new AbortController();
    const reason = new Error('caller stopped drafting');
    const model = fromFunction('fake:steps', async (_, signal) => {
      const { promise, reject } = Promise.withResolvers<ModelReply>();
      signal?.addEventListener('abort', () => reject(new Error('transport stopped')));
      return promise;
    });
    const pending = generateSteps({ model, criteria: 'c', signal: controller.signal });
    controller.abort(reason);
    await expect(pending).rejects.toBe(reason);
  });
  it('takes criteria XOR steps, returns a copy, and passes cancellation', async () => {
    const source = [...fixture.steps];
    const result = await generateSteps({ steps: source });
    source[0] = 'mutated';
    expect(result).toEqual(fixture.steps);
    for (const options of [
      {},
      { criteria: 'c', steps: ['s'] },
      { criteria: '' },
      { criteria: 'c', model: {} },
      { steps: ['s'], model: fakeModel([]) },
      { steps: ['s'], typo: true },
    ])
      await expect(generateLoose(options)).rejects.toThrow();
    const controller = new AbortController();
    controller.abort(new Error('cancelled'));
    const model = fakeModel([]);
    await expect(
      generateSteps({ model, criteria: 'c', signal: controller.signal }),
    ).rejects.toThrow('cancelled');
    expect(model.requests).toHaveLength(0);
    await expect(
      generateSteps({
        model: fromFunction('fake:down', () => {
          throw new Error('offline');
        }),
        criteria: 'c',
      }),
    ).rejects.toThrow('step generation model call failed');
  });
});

it('validates the integer grade schema instead of accepting unimplemented constraints', () => {
  expect(loadTemplate(stepsV1)).toEqual(stepsV1);
  for (const grade of [
    { type: 'number', minimum: 1, maximum: 10 },
    { type: 'integer', minimum: 0, maximum: 10 },
    { type: 'integer', minimum: true, maximum: 10 },
    { type: 'integer', minimum: 1, maximum: true },
    { type: 'integer', minimum: '1', maximum: 10 },
    { type: 'integer', minimum: 1, maximum: '10' },
    { type: 'integer', minimum: 1, maximum: 10, multipleOf: 2 },
  ]) {
    expect(() =>
      loadTemplate({
        ...stepsV1,
        schema: { ...stepsV1.schema, properties: { reason: { type: 'string' }, grade } },
      }),
    ).toThrow('schema');
  }
});

it('rejects grade-output metric templates at creation before any model call', () => {
  const template = loadTemplate({
    ...stepsV1,
    id: 'grade-metric',
    system: '{{rubric}}',
    user: '{{answer}}',
    evidence: ['answer'],
    rubric: 'optional',
  });
  const metric: Metric<{ answer: string }> = { template };
  const model = fakeModel([]);
  expect(() => metricJudge(metric, { model })).toThrow(
    'metricJudge: template grade-metric@1 has output "grade", but metricJudge needs "verdict" or "choice"',
  );
  expect(model.requests).toHaveLength(0);
});
