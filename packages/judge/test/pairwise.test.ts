import { readFileSync } from 'node:fs';
import {
  defineEval,
  type EvalCase,
  isInfrastructureError,
  type ModelClient,
  type ModelRequest,
  runEval,
  type Scorer,
  type ScoreValue,
  type TokenUsage,
} from '@evalmany/core';
import { isPlainObject, sha256Hex } from '@evalmany/core/util';
import { describe, expect, it } from 'vitest';
import {
  calibrate,
  classifierJudge,
  metricJudge,
  type PairwiseEvidence,
  type PairwiseLabel,
  pairwiseJudge,
  preferenceV1,
  rubricJudge,
  trajectoryJudge,
} from '../src/index.js';
import * as metrics from '../src/metrics.js';
import { aCase, type FakeModel, fakeContext, fakeModel, judgeData, rejection } from './helpers.js';

/** A reply of `spec/fixtures/pairwise.json`: structured output, text, or a call that throws. */
interface FixtureReply {
  json?: unknown;
  text?: string;
  error?: string;
  usage?: TokenUsage;
  model?: string;
}

/** The evidence of a `valid` row: what each call shows. */
interface Evidence {
  request: unknown;
  baseline: unknown;
  candidate: unknown;
}

interface Fixture {
  caseId: string;
  rubric: string;
  evidence: PairwiseEvidence & { ticketId: string };
  dataKeys: string[];
  judgeKeys: string[];
  settings: {
    why: string;
    passing: PairwiseLabel[] | null;
    temperature: number | null;
    replies: FixtureReply[];
    replyModel?: string;
    settings: Record<string, unknown>;
    settingsHash: string;
  }[];
  replies: {
    why: string;
    replies: FixtureReply[];
    label: PairwiseLabel;
    orderConsistent: boolean;
    orderFlipRate: number;
    value: number;
    pass: boolean;
    reason: string;
    orders: { a: string; label: string; reason: string }[];
  }[];
  passRules: {
    why: string;
    passing: PairwiseLabel[];
    replies: FixtureReply[];
    label: PairwiseLabel;
    pass: boolean;
  }[];
  valid: { why: string; evidence: Evidence }[];
  usage: { why: string; replies: FixtureReply[]; usage: TokenUsage[] }[];
  errors: {
    why: string;
    replies: FixtureReply[];
    calls: number;
    error: string;
    usage: TokenUsage[];
  }[];
  misuse: { why: string; evidence: unknown; error: string }[];
  creation: {
    why: string;
    options?: Record<string, unknown>;
    passReturns?: unknown;
    passThrows?: boolean;
    error: string;
  }[];
  refusedBy: { judge: string; error: string }[];
}

const fixture = JSON.parse(
  readFileSync(new URL('../../../spec/fixtures/pairwise.json', import.meta.url), 'utf8'),
) as Fixture;
const { caseId, rubric, evidence } = fixture;
const [defaultSettings] = fixture.settings;
if (defaultSettings === undefined) throw new Error('the fixture has no settings rows');

/** A fake model that gives the replies of a row in call order, and throws for an `error` reply. */
function scripted(replies: readonly FixtureReply[]): FakeModel {
  const model = fakeModel(() => {
    const reply = replies[model.requests.length - 1];
    if (reply === undefined) throw new Error('the fake model has no reply for this call');
    if (reply.error !== undefined) throw new Error(reply.error);
    return {
      text: reply.text ?? '',
      ...(reply.json !== undefined && { json: reply.json }),
      ...(reply.usage && { usage: reply.usage }),
      ...(reply.model && { model: reply.model }),
    };
  });
  return model;
}

/** The judge with the pass rule that `passing` names (null: the default rule). */
function judgeFor(
  model: FakeModel,
  passing: readonly PairwiseLabel[] | null = null,
  temperature: number | null = null,
): Scorer<unknown, unknown> {
  return pairwiseJudge({
    model,
    rubric,
    ...(passing !== null && { passLabel: (label: PairwiseLabel) => passing.includes(label) }),
    ...(temperature !== null && { temperature }),
  });
}

/** The score of `output` for the case of the fixture, and the usage that the judge added. */
async function scoreWith(judge: Scorer<unknown, unknown>, output: unknown = evidence) {
  const ctx = fakeContext(caseId);
  const score = await judge.score({ evalCase: aCase(caseId, 'input'), output, ctx });
  return { score, usage: ctx.usage };
}

const userOf = (request: ModelRequest | undefined) =>
  request?.messages.find((message) => message.role === 'user')?.content ?? '';
const systemOf = (request: ModelRequest | undefined) =>
  request?.messages.find((message) => message.role === 'system')?.content ?? '';
/** The block of a field in a user prompt, as the template writes it. */
const block = (field: string, text: unknown) => `<${field}>\n${String(text)}\n</${field}>`;

function dataOf({ data }: ScoreValue): Record<string, unknown> {
  if (!isPlainObject(data)) throw new Error('the score has no data');
  return data;
}

/** Each call shows the request, and the two sides in its order: the baseline as A, then the candidate. */
function expectOrders(requests: readonly ModelRequest[], shown: Evidence) {
  expect(requests).toHaveLength(2);
  const [first, second] = requests;
  for (const request of requests)
    expect(userOf(request)).toContain(block('request', shown.request));
  expect(userOf(first)).toContain(block('responseA', shown.baseline));
  expect(userOf(first)).toContain(block('responseB', shown.candidate));
  expect(userOf(second)).toContain(block('responseA', shown.candidate));
  expect(userOf(second)).toContain(block('responseB', shown.baseline));
  expect(systemOf(second)).toBe(systemOf(first));
}

describe('the template', () => {
  it('is preference@1 of spec, and no metric', () => {
    const spec = JSON.parse(
      readFileSync(
        new URL('../../../spec/judge-templates/preference.v1.json', import.meta.url),
        'utf8',
      ),
    );
    expect(preferenceV1).toEqual(spec);
    expect(Object.keys(metrics)).not.toContain('preferenceV1');
    expect(pairwiseJudge({ model: fakeModel([]), rubric }).version).toBe('preference@1:reply');
  });
});

describe('two calls, one in each order', () => {
  it.each(fixture.replies)('$why', async (row) => {
    const model = scripted(row.replies);
    const { score } = await scoreWith(judgeFor(model));
    expect(score).toMatchObject({ value: row.value, pass: row.pass, reason: row.reason });
    const data = dataOf(score);
    expect(Object.keys(data)).toEqual(fixture.dataKeys);
    expect(data).toMatchObject({
      label: row.label,
      orderConsistent: row.orderConsistent,
      orderFlipRate: row.orderFlipRate,
      orders: row.orders,
    });
    expectOrders(model.requests, evidence);
    for (const request of model.requests) {
      expect(request.jsonSchema).toEqual({ name: 'preference', schema: preferenceV1.schema });
      expect(request).not.toHaveProperty('temperature');
      expect(JSON.stringify(request.messages)).not.toContain(evidence.ticketId);
    }
  });

  it('asks again for identical responses, in both orders: no shortcut', async () => {
    const model = scripted(defaultSettings.replies);
    const same = { request: evidence.request, baseline: 'Same.', candidate: 'Same.' };
    await scoreWith(judgeFor(model), same);
    expect(model.requests).toHaveLength(2);
  });
});

describe('the record of the judge', () => {
  it.each(fixture.settings)('$why', async (row) => {
    const model = scripted(row.replies);
    const { score } = await scoreWith(judgeFor(model, row.passing, row.temperature));
    const record = judgeData(score);
    expect(Object.keys(record)).toEqual(fixture.judgeKeys);
    expect(record).toMatchObject({
      ...row.settings,
      model: 'fake:judge',
      replyModel: row.replyModel ?? 'fake-model-1',
      template: 'preference@1',
      promptSource: 'built-in',
      settingsHash: row.settingsHash,
    });
    expect(record['promptHash']).toBe(`sha256:${await sha256Hex(systemOf(model.requests[0]))}`);
    for (const request of model.requests) {
      if (row.temperature === null) expect(request).not.toHaveProperty('temperature');
      else expect(request.temperature).toBe(row.temperature);
    }
  });
});

describe('the pass rule', () => {
  it.each(fixture.passRules)('$why', async (row) => {
    const { score } = await scoreWith(judgeFor(scripted(row.replies), row.passing));
    expect(dataOf(score)['label']).toBe(row.label);
    expect(score.pass).toBe(row.pass);
  });

  it('is asked once for each label, in the order candidate, baseline, tie, when the judge is made', async () => {
    const asked: string[] = [];
    const model = scripted([...defaultSettings.replies, ...defaultSettings.replies]);
    const judge = pairwiseJudge({
      model,
      rubric,
      passLabel: (label) => {
        asked.push(label);
        return label !== 'baseline';
      },
    });
    expect(asked).toEqual(['candidate', 'baseline', 'tie']);
    await scoreWith(judge);
    await scoreWith(judge);
    expect(asked).toHaveLength(3);
  });
});

describe('the evidence that the judge sends', () => {
  it.each(fixture.valid)('$why', async (row) => {
    const model = scripted(defaultSettings.replies);
    await scoreWith(judgeFor(model), row.evidence);
    expectOrders(model.requests, row.evidence);
  });

  it('reads the evidence from a picker, also an instance of a class', async () => {
    class Pair {
      readonly request = evidence.request;
      readonly baseline = evidence.baseline;
      readonly candidate = evidence.candidate;
    }
    const model = scripted(defaultSettings.replies);
    const judge = pairwiseJudge({
      model,
      rubric,
      evidence: (evalCase: EvalCase<string>, output: string) => {
        expect([evalCase.input, output]).toEqual(['input', 'output']);
        return new Pair();
      },
    });
    await judge.score({ evalCase: aCase(caseId, 'input'), output: 'output', ctx: fakeContext() });
    expectOrders(model.requests, evidence);
  });
});

describe('usage', () => {
  it.each(fixture.usage)('$why', async (row) => {
    const { usage } = await scoreWith(judgeFor(scripted(row.replies)));
    expect(usage).toEqual(row.usage);
  });
});

describe('errors of the model', () => {
  it.each(fixture.errors)('$why', async (row) => {
    const model = scripted(row.replies);
    const ctx = fakeContext(caseId);
    const error = await rejection(
      Promise.resolve(
        judgeFor(model).score({ evalCase: aCase(caseId, 'input'), output: evidence, ctx }),
      ),
    );
    expect(error.message).toBe(row.error);
    expect(isInfrastructureError(error)).toBe(true);
    expect(model.requests).toHaveLength(row.calls);
    expect(ctx.usage).toEqual(row.usage);
  });
});

describe('misuse', () => {
  const message = (text: string) => text.replaceAll('{fn}', 'pairwiseJudge');

  it.each(fixture.misuse)('$why: the output as the evidence', async (row) => {
    const model = scripted(defaultSettings.replies);
    const error = await rejection(scoreWith(judgeFor(model), row.evidence));
    expect(error.message).toBe(message(row.error));
    expect(model.requests).toEqual([]);
  });

  it.each(fixture.misuse)('$why: an evidence picker', async (row) => {
    const model = scripted(defaultSettings.replies);
    const judge = pairwiseJudge({ model, rubric, evidence: () => row.evidence as never });
    const error = await rejection(
      Promise.resolve(
        judge.score({ evalCase: aCase(caseId, 'input'), output: 'output', ctx: fakeContext() }),
      ),
    );
    expect(error.message).toBe(message(row.error));
    expect(model.requests).toEqual([]);
  });

  it('treats an explicit undefined as a missing side', async () => {
    const model = scripted(defaultSettings.replies);
    const error = await rejection(
      scoreWith(judgeFor(model), { ...evidence, candidate: undefined }),
    );
    expect(error.message).toBe(
      'pairwiseJudge: preference@1: evidence.candidate must be a string for case case-1; the value is missing',
    );
  });
});

describe('in a trial', () => {
  interface Replies {
    baseline: string;
    candidate: string;
  }

  /** One case; the task returns both replies, and the judge picks the evidence. */
  async function trialOf(replies: readonly FixtureReply[], pick?: () => never) {
    const definition = defineEval({
      name: 'reply-preference',
      dataset: { id: 'tickets', cases: [{ id: 'kettle', input: { text: 'Can I return it?' } }] },
      task: async (): Promise<Replies> => ({ baseline: 'No.', candidate: 'Yes, in 30 days.' }),
      scorers: [
        pairwiseJudge({
          model: scripted(replies),
          rubric,
          evidence:
            pick ??
            (({ input }: EvalCase<{ text: string }>, output: Replies) => ({
              request: input.text,
              ...output,
            })),
        }),
      ],
    });
    const run = await runEval(definition);
    const [trial] = run.cases[0]?.trials ?? [];
    if (trial === undefined) throw new Error('the case has no trial');
    return trial;
  }

  const row = (label: PairwiseLabel) => {
    const found = fixture.replies.find((item) => item.label === label && item.orderConsistent);
    if (found === undefined) throw new Error(`the fixture has no consistent ${label} row`);
    return found.replies;
  };

  it('passes when the candidate wins, and fails when the baseline wins', async () => {
    expect((await trialOf(row('candidate'))).outcome).toBe('pass');
    expect((await trialOf(row('baseline'))).outcome).toBe('fail');
  });

  it('ends in error, not fail, when a reply is unreadable', async () => {
    const trial = await trialOf([{ text: 'I prefer B.' }]);
    expect(trial.outcome).toBe('error');
    expect(trial.error?.message).toContain('judge reply unreadable');
  });

  it('ends in error, not fail, for misuse of the evidence', async () => {
    const trial = await trialOf(row('candidate'), () => ({ request: ' ' }) as never);
    expect(trial.outcome).toBe('error');
  });

  it('fails when the evidence picker throws, as for the other judges', async () => {
    const trial = await trialOf(row('candidate'), () => {
      throw new Error('no saved baseline for this case');
    });
    expect(trial.outcome).toBe('fail');
    expect(trial.scores[0]?.reason).toContain('no saved baseline for this case');
  });
});

describe('calibration', () => {
  it('compares the side label with a string human label', async () => {
    // A judge that prefers the candidate in either position; calls of two cases may interleave.
    const model = fakeModel((request) => {
      const shownFirst = userOf(request).includes(block('responseA', evidence.candidate));
      return JSON.stringify({ reason: 'The candidate is better.', label: shownFirst ? 'A' : 'B' });
    });
    const report = await calibrate(pairwiseJudge({ model, rubric }), [
      { evalCase: aCase('a', 'input'), output: evidence, label: 'candidate' },
      { evalCase: aCase('b', 'input'), output: evidence, label: 'tie' },
    ]);
    expect(report.results).toEqual([
      { caseId: 'a', human: 'candidate', judgeLabel: 'candidate' },
      { caseId: 'b', human: 'tie', judgeLabel: 'candidate' },
    ]);
    expect(report.judge?.template).toBe('preference@1');
    expect(model.requests).toHaveLength(4);
  });
});

describe('order flips in calibration', () => {
  it('lists every case for a judge that always answers A: its ties are position bias', async () => {
    const model = fakeModel(() => JSON.stringify({ reason: 'A comes first.', label: 'A' }));
    const report = await calibrate(pairwiseJudge({ model, rubric }), [
      { evalCase: aCase('a', 'input'), output: evidence, label: 'candidate' },
      { evalCase: aCase('b', 'input'), output: evidence, label: 'tie' },
      { evalCase: aCase('c', 'input'), output: evidence, label: 'baseline' },
    ]);
    expect(report.orderFlips).toEqual(['a', 'b', 'c']);
    expect(report.results.map(({ judgeLabel }) => judgeLabel)).toEqual(['tie', 'tie', 'tie']);
    expect(model.requests).toHaveLength(6);
  });
});

describe('creation', () => {
  it.each(fixture.creation)('$why', (row) => {
    const options: Record<string, unknown> = { model: fakeModel([]), rubric };
    for (const [key, value] of Object.entries(row.options ?? {})) {
      options[key] = value === null ? undefined : value;
    }
    if (row.passReturns !== undefined) options['passLabel'] = () => row.passReturns;
    if (row.passThrows) {
      options['passLabel'] = () => {
        throw new Error('the pass rule ran');
      };
    }
    const make = () => (pairwiseJudge as (options: unknown) => unknown)(options);
    expect(make).toThrow(row.error);
    if (!row.passThrows || row.options !== undefined) {
      expect(make).toThrow(/^pairwiseJudge: /);
    }
  });
});

describe('the other judges', () => {
  const model = fakeModel([]);
  const makers: Record<string, () => unknown> = {
    metricJudge: () => metricJudge({ template: preferenceV1 }, { model, rubric }),
    rubricJudge: () => rubricJudge({ model, rubric, template: preferenceV1 }),
    classifierJudge: () =>
      classifierJudge({ model, rubric, template: preferenceV1, choices: { A: 1, B: 0, tie: 0.5 } }),
    trajectoryJudge: () => trajectoryJudge({ model, rubric, template: preferenceV1 }),
  };

  it.each(fixture.refusedBy)('$judge refuses preference@1', ({ judge, error }) => {
    const make = makers[judge];
    if (make === undefined) throw new Error(`no judge ${judge}`);
    expect(make).toThrow(
      error.replaceAll('{judge}', judge).replaceAll('{pairwise}', 'pairwiseJudge'),
    );
  });
});

it.each(['before reply', 'after metering'])(
  'does not score a text reply after an abort %s',
  async (when) => {
    const controller = new AbortController();
    const reason = new Error('caller stopped grading');
    const log = fakeContext();
    const model = fakeModel(() => {
      if (when === 'before reply') controller.abort(reason);
      return { json: { pass: true, reason: 'correct' }, usage: { inputTokens: 7 } };
    });
    const ctx = {
      ...log,
      signal: controller.signal,
      addUsage(usage: TokenUsage) {
        log.addUsage(usage);
        if (when === 'after metering') queueMicrotask(() => controller.abort(reason));
      },
    };
    await expect(
      rubricJudge({ model, rubric: 'Correct?' }).score({
        evalCase: aCase('case', 'x'),
        output: 'y',
        ctx,
      }),
    ).rejects.toBe(reason);
    expect(log.usage).toEqual([{ inputTokens: 7 }]);
  },
);

it('propagates a caller abort when the model rejects with its own abort error', async () => {
  const controller = new AbortController();
  const reason = new Error('caller stopped grading');
  const model = fakeModel(() => {
    controller.abort(reason);
    throw new Error('model aborted');
  });
  await expect(
    rubricJudge({ model, rubric: 'Correct?' }).score({
      evalCase: aCase('case', 'x'),
      output: 'y',
      ctx: { ...fakeContext(), signal: controller.signal },
    }),
  ).rejects.toBe(reason);
});

it('starts no second pairwise call after cancellation, preserving its reason', async () => {
  for (const mode of ['direct', 'calibration']) {
    const controller = new AbortController();
    const reason = new Error('caller stop');
    let calls = 0;
    const model: ModelClient = {
      id: 'ignores:signal',
      async generate() {
        calls += 1;
        controller.abort(reason);
        return { text: '', model: 'snapshot', json: { label: 'tie', reason: 'same' } };
      },
    };
    const judge = pairwiseJudge({ model, rubric: 'Prefer correctness.' });
    const output = { request: 'q', baseline: 'a', candidate: 'b' };
    const pending =
      mode === 'direct'
        ? judge.score({
            evalCase: aCase('c', 'q'),
            output,
            ctx: { ...fakeContext(), signal: controller.signal },
          })
        : calibrate(judge, [{ evalCase: aCase('c', 'q'), output, label: 'tie' }], {
            signal: controller.signal,
          });
    await expect(pending).rejects.toBe(reason);
    expect(calls).toBe(1);
  }
});
