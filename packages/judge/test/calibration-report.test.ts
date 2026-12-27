import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { runInNewContext } from 'node:vm';
import { fromFunction, type ModelRequest, type Scorer } from '@evalmany/core';
import { describe, expect, it } from 'vitest';
import {
  type CalibrationReport,
  calibrate,
  type JudgeIdentity,
  rubricJudge,
  type Stability,
} from '../src/index.js';
import {
  choiceText,
  fakeModel,
  looseMetricJudge,
  rejection,
  shippedMetrics,
  verdictText,
} from './helpers.js';

// spec/fixtures/calibration-report.json pins what `calibrate` reports about the judge, the
// interval of the agreement and the stability of repeated calls, and when it refuses. The Python
// judge reads the same file.

/**
 * What the judge of a call replies: a verdict, a class label, text that no judge can read, or (for
 * a scorer without a metric) an error that it throws.
 */
type Reply =
  | boolean
  | string
  | { text: string }
  | { throw: string }
  | { label: string; orderConsistent: boolean };
/** A call: a reply, or a reply with the judge of that call. */
type Call = Reply | { judge: string; reply: Reply };

interface JudgeSpec {
  metric?: string;
  model?: string;
  replyModel?: string;
  rubric?: string;
  prompt?: { system: string; user: string };
  temperature?: number;
  record?: unknown;
}
interface CaseRow {
  id: string;
  judge?: string;
  label: boolean | string;
  reply?: Reply;
  calls?: Call[];
}
interface Interval {
  low: number;
  high: number;
}
interface Row {
  why: string;
  judge?: string;
  repeats?: number;
  cases: CaseRow[];
  report?: {
    judge: string | null;
    n: number;
    agreement: number | null;
    agreementInterval: Interval;
    kappa?: number;
    kappaInterval?: Interval;
    errors: string[];
    calls?: number;
    orderFlips?: string[];
    results?: { caseId: string; human: boolean | string; judgeLabel: boolean | string }[];
    stability?: {
      repeats: number;
      n: number;
      stable: number;
      rate: number | null;
      interval: Interval;
      unstable: { caseId: string; human: boolean | string; judgeLabels: (boolean | string)[] }[];
      errors: { caseId: string; call: number }[];
    };
  };
  error?: string;
}
interface Fixture {
  identities: Record<string, JudgeIdentity>;
  judges: Record<string, JudgeSpec>;
  rows: Row[];
  refusals: { why: string; repeats: unknown; message: string }[];
}

const fixture = JSON.parse(
  readFileSync(new URL('../../../spec/fixtures/calibration-report.json', import.meta.url), 'utf8'),
) as Fixture;
const metrics = shippedMetrics();

function metricOf(name: string) {
  const found = metrics.find(({ template }) => `${template.id}@${template.version}` === name);
  if (found === undefined)
    throw new Error(`the fixture names ${name}, which is no built-in metric`);
  return found;
}

function replyText(reply: Reply): string {
  if (typeof reply === 'boolean') return verdictText(reply);
  if (typeof reply === 'string') return choiceText(reply);
  if ('text' in reply) return reply.text;
  throw new Error('only a scorer without a metric throws');
}

/** The calls of a case: its `calls`, or its one `reply`. */
function callsOf({ calls, reply }: CaseRow): { judge?: string; reply: Reply }[] {
  if (calls === undefined) return [{ reply: reply as Reply }];
  return calls.map((call) =>
    typeof call === 'object' && 'reply' in call ? call : { reply: call as Reply },
  );
}

/**
 * The scorer of a named judge. A model finds the case of a call by the case id in the prompt, and
 * the reply of the call in `current`.
 */
function scorerOf(
  spec: JudgeSpec,
  current: ReadonlyMap<string, Reply>,
): Scorer<unknown, unknown, unknown> {
  const { metric, model = 'fake:judge', replyModel, rubric, temperature, prompt } = spec;
  if (metric === undefined) {
    return {
      name: 'plain',
      version: '1',
      score({ evalCase }) {
        const reply = current.get(evalCase.id);
        if (typeof reply === 'object' && 'throw' in reply) throw new Error(reply.throw);
        if (typeof reply === 'object' && 'orderConsistent' in reply) {
          // A judge of labels that records whether its two orders agreed, as the pairwise judge.
          const { label, orderConsistent } = reply;
          return { value: 0.5, pass: true, reason: 'plain', data: { label, orderConsistent } };
        }
        const pass = reply === true;
        const data = 'record' in spec ? { data: { judge: spec.record } } : {};
        return { value: pass ? 1 : 0, pass, reason: 'plain', ...data };
      },
    };
  }
  return looseMetricJudge(metricOf(metric), {
    model: fakeModel(({ messages }) => {
      const user = messages[1]?.content ?? '';
      const found = [...current].find(([id]) => user.includes(`[${id}]`));
      if (found === undefined) throw new Error('the prompt names no case of the row');
      const text = replyText(found[1]);
      return replyModel === undefined ? text : { text, model: replyModel };
    }, model),
    ...(rubric !== undefined && { rubric }),
    ...(temperature !== undefined && { temperature }),
    ...(prompt !== undefined && { prompt }),
  });
}

/**
 * One scorer that gives each call of each case to the judge that the row names for it, with the
 * reply of that call, and the number of calls that it got. A call that the row has no reply for
 * throws, and the count shows it.
 */
function routerOf(row: Row) {
  const plans = new Map(row.cases.map((item) => [item.id, callsOf(item)] as const));
  const current = new Map<string, Reply>();
  const scorers = new Map(
    Object.entries(fixture.judges).map(([name, spec]) => [name, scorerOf(spec, current)] as const),
  );
  const judgeOf = new Map(row.cases.map(({ id, judge }) => [id, judge ?? row.judge] as const));
  const made = new Map<string, number>();
  let calls = 0;
  const scorer: Scorer<unknown, unknown, unknown> = {
    name: 'router',
    version: '1',
    score(args) {
      const { id } = args.evalCase;
      calls += 1;
      const call = (made.get(id) ?? 0) + 1;
      made.set(id, call);
      const planned = plans.get(id)?.[call - 1];
      if (planned === undefined) throw new Error(`the row has no call ${call} for ${id}`);
      const name = planned.judge ?? judgeOf.get(id);
      const target = name === undefined ? undefined : scorers.get(name);
      if (target === undefined) throw new Error(`the row names no judge for ${id}`);
      current.set(id, planned.reply);
      return target.score(args);
    },
  };
  return { scorer, calls: () => calls };
}

function labeledOf(row: Row) {
  return row.cases.map(({ id, label }) => ({
    evalCase: { id, input: 'input' },
    output: { request: `[${id}]`, answer: 'an answer', sources: ['a source'] },
    label,
  }));
}

/** A value of the fixture: `{ number: 'NaN' }` stands for a number that JSON cannot hold. */
function decoded(value: unknown): unknown {
  return typeof value === 'object' && value !== null && 'number' in value
    ? Number(value.number)
    : value;
}

type Expected = NonNullable<Row['report']>;

/** The stability of a report is the row's, or absent when the row has none. */
function expectStability(stability: Stability | undefined, expected: Expected['stability']) {
  if (expected === undefined) {
    expect(stability).toBeUndefined();
    return;
  }
  if (stability === undefined) throw new Error('the row expects a stability');
  expect({
    ...stability,
    rate: Number.isNaN(stability.rate) ? null : stability.rate,
    errors: stability.errors.map(({ caseId, call }) => ({ caseId, call })),
  }).toEqual(expected);
  for (const { message } of stability.errors) expect(message).toEqual(expect.any(String));
}

/** Checks the fields pinned by a calibration report fixture. */
function expectReport(report: CalibrationReport, expected: Expected) {
  expect(report.judge).toEqual(expected.judge === null ? null : fixture.identities[expected.judge]);
  expect(report.n).toBe(expected.n);
  expect(Number.isNaN(report.agreement) ? null : report.agreement).toBe(expected.agreement);
  expect(report.agreementInterval).toEqual(expected.agreementInterval);
  if (expected.kappa !== undefined) expect(report.kappa).toBe(expected.kappa);
  if (expected.kappaInterval !== undefined) {
    expect(report.kappaInterval).toEqual(expected.kappaInterval);
  }
  expect(report.errors.map(({ caseId }) => caseId)).toEqual(expected.errors);
  expect(report.orderFlips).toEqual(expected.orderFlips ?? []);
  if (expected.results !== undefined) expect(report.results).toEqual(expected.results);
  expectStability(report.stability, expected.stability);
}

describe('the calibration report fixture', () => {
  it('has rows that report, rows that refuse, and a row for each kind of judge record', () => {
    expect(fixture.rows.some((row) => row.report?.judge === null && row.report.n === 0)).toBe(true);
    expect(fixture.rows.some((row) => row.report?.judge === null && row.report.n > 0)).toBe(true);
    expect(fixture.rows.filter((row) => row.error !== undefined).length).toBeGreaterThan(5);
    expect(Object.keys(fixture.identities).length).toBeGreaterThan(1);
    const kappas = fixture.rows.flatMap((row) => row.report?.kappaInterval ?? []);
    expect(kappas.length).toBeGreaterThan(4);
    expect(kappas.some(({ low }) => low === -1)).toBe(true);
  });

  it('has rows with repeats that report a stability, refuse a change, and cross the cap', () => {
    const repeated = fixture.rows.filter((row) => (row.repeats ?? 1) > 1);
    expect(repeated.filter((row) => row.report?.stability !== undefined).length).toBeGreaterThan(5);
    expect(repeated.filter((row) => row.error !== undefined).length).toBeGreaterThan(3);
    expect(fixture.rows.some((row) => row.repeats === 20)).toBe(true);
    expect(fixture.refusals.length).toBeGreaterThan(6);
  });

  it.each(fixture.rows)('$why', async (row) => {
    const labeled = labeledOf(row);
    const { scorer, calls } = routerOf(row);
    const options = row.repeats === undefined ? {} : { repeats: row.repeats };
    if (row.error !== undefined) {
      const error = await rejection(calibrate(scorer, labeled, options));
      expect(error).toBeInstanceOf(TypeError);
      expect(error.message).toBe(row.error);
      return;
    }
    const expected = row.report;
    if (expected === undefined) throw new Error('a row has a report or an error');
    const report = await calibrate(scorer, labeled, options);
    expectReport(report, expected);
    if (expected.calls !== undefined) expect(calls()).toBe(expected.calls);
  });

  it.each(fixture.refusals)('refuses repeats of $why before any call', async (refusal) => {
    const row = fixture.rows[0] as Row;
    const { scorer, calls } = routerOf(row);
    const error = await rejection(
      calibrate(scorer, labeledOf(row), { repeats: decoded(refusal.repeats) as number }),
    );
    expect(error).toBeInstanceOf(RangeError);
    expect(error.message).toBe(refusal.message);
    expect(calls()).toBe(0);
  });
});

it('executes the guide calibration example and passes its stated evidence gates', async () => {
  const guide = readFileSync(new URL('../../../docs/guide.md', import.meta.url), 'utf8');
  const judgeSection =
    guide
      .split('## Judges for free text, with a calibration')[1]
      ?.split('### Compare two responses')[0] ?? '';
  const calibrationSection =
    guide
      .split('## Calibrate before you trust a judge')[1]
      ?.split('## Optional metric recipes')[0] ?? '';
  const sources = [judgeSection, calibrationSection].map((section) => {
    const code = /```ts\n([\s\S]*?)```/.exec(section)?.[1];
    if (code === undefined) throw new Error('missing guide code fence');
    return stripTypeScriptTypes(code.replace(/^import .*;\r?\n/gm, '').replace(/^export /gm, ''));
  });
  const requests: ModelRequest[] = [];
  const tests: (() => Promise<void>)[] = [];
  const reports: CalibrationReport[] = [];
  runInNewContext(sources.join('\n'), {
    fromFunction: (id: string, generate: Parameters<typeof fromFunction>[1]) =>
      fromFunction(id, (request, signal) => {
        requests.push(request);
        return generate(request, signal);
      }),
    rubricJudge,
    calibrate: async (...args: Parameters<typeof calibrate>) => {
      const report = await calibrate(...args);
      reports.push(report);
      return report;
    },
    test: (_name: string, body: () => Promise<void>) => tests.push(body),
    expect,
  });
  expect(tests).toHaveLength(1);
  await tests[0]?.();
  expect(reports).toHaveLength(1);
  const [report] = reports;
  if (!report) throw new Error('the guide test did not calibrate the judge');
  expect(report.n).toBe(10);
  expect(requests).toHaveLength(10);
  const prompts = requests.map(
    ({ messages }) => messages.find(({ role }) => role === 'user')?.content,
  );
  expect(prompts[0]).toMatch(/<input>\s*I was charged twice\.\s*<\/input>/);
  expect(prompts[0]).toMatch(/<output>\s*Charged twice\.\s*<\/output>/);
  expect(prompts.join('\n')).not.toMatch(/private calibration (note|trace)/);
  expect(report.agreementInterval.low).toBeCloseTo(0.7224672001371107);
  expect(report.kappaInterval.low).toBeCloseTo(0.4449344002742215);
});
