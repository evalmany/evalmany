import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { rate, type Scorer, tag } from '@trialkit/core';
import { vi } from 'vitest';
import { exact, type Recording, record, recordCutOff } from './history.js';

/** The two directories of a scenario. */
export interface Sides {
  base: string;
  head: string;
}

/** The directories of a scenario, and the id of each run in it. */
export interface Scenario extends Sides {
  ids: {
    /** `classify` in the base directory: an older run, and the latest one. */
    classifyOld: string;
    classifyBase: string;
    /** `classify` in the head directory: the completed run, and a later run that did not complete. */
    classifyHead: string;
    classifyCutOff: string;
    extractBase: string;
    extractHead: string;
    stableBase: string;
    stableHead: string;
    summarize: string;
    triage: string;
    brokenBase: string;
    brokenHead: string;
  };
}

interface Judge {
  template: string;
  model: string;
  rubric: string;
}

export const BASE_JUDGE: Judge = { template: 'classifier@1', model: 'fake:judge-a', rubric: 'v1' };
export const HEAD_JUDGE: Judge = { template: 'classifier@2', model: 'fake:judge-b', rubric: 'v2' };

/** The judge fields of a scorer whose scores recorded no judge. */
export const NO_JUDGE = { template: [], model: [], promptHash: [] };

/** The `sha256:` hash of a rubric, as a judge records it in `data.judge.promptHash`. */
export function promptHash(rubric: string): string {
  return `sha256:${createHash('sha256').update(rubric, 'utf8').digest('hex')}`;
}

/** A scorer that records `data.judge` as `@trialkit/judge` does. It passes when the output is right. */
function judgeScorer({ template, model, rubric }: Judge): Scorer<string, string, string> {
  return {
    name: 'tone',
    version: template,
    score: ({ output, evalCase }) => {
      const pass = output === evalCase.expected;
      const judge = {
        model,
        replyModel: `${model}-0813`,
        template,
        promptHash: promptHash(rubric),
      };
      return { value: pass ? 1 : 0, pass, data: { judge } };
    },
  };
}

const PASS = ['pass', 'pass', 'pass'] as const;
const FAIL = ['fail', 'fail', 'fail'] as const;
const TAGS = {
  a: ['billing'],
  b: ['billing', 'regression'],
  c: ['billing', 'refund'],
  d: ['refund'],
  e: ['general'],
  f: ['general'],
  g: ['general'],
};
const BASE_LABELS = {
  model: 'openai:gpt-5.2',
  prompt: 'triage@4+879b9a',
  commit: '0123456789abcdef0123456789abcdef01234567',
};
const HEAD_LABELS = {
  model: 'openai:gpt-5.2',
  prompt: 'triage@5+1c2d3e',
  commit: 'fedcba9876543210fedcba9876543210fedcba98',
  branch: 'feature',
};
/** One pass in three trials is enough for the case to pass. */
const AT_LEAST_ONE = { trials: 3, verdict: { atLeast: 1 }, earlyStop: false };

/**
 * Writes two directories with real runs of six evals.
 *
 * `classify` has cases a to f, with tags. Base: a, b, c, e pass; d and f fail (trials: c 2 of 3,
 * f 1 of 3). Head: another dataset (case g is new), another judge (template, model and rubric),
 * other labels, except `model`, so that the runs pair. b fails (1 of 3) and c errors; b has the tag
 * `regression`, so it regressed, and c only flipped; d passes now. The base directory has an older
 * run, and the head directory has a later run that did not complete.
 *
 * `extract` has 10 cases and the verdict "one pass in three". Every case passes in both runs, but
 * the trial pass rate falls from 30 of 30 to 10 of 30, so no case flips and the rate regressed.
 * Head allows one error retry, so the policy differs.
 *
 * `stable` is the same in both directories. `summarize` is only in base, `triage` only in head.
 * `broken` completed in base; its run in head did not.
 */
export async function writeScenario(dir: string): Promise<Scenario> {
  const base = join(dir, 'base');
  const head = join(dir, 'head');
  return withClock(async () => {
    const classifyOld = await record(base, {
      time: '2026-10-01T10:00:00.000Z',
      labels: BASE_LABELS,
      script: { a: PASS, b: PASS, c: PASS, d: PASS, e: PASS, f: PASS },
      tags: TAGS,
      scorers: [exact, judgeScorer(BASE_JUDGE)],
    });
    const classifyBase = await record(base, {
      time: '2026-10-02T10:00:00.000Z',
      labels: BASE_LABELS,
      script: {
        a: PASS,
        b: PASS,
        c: ['pass', 'pass', 'fail'],
        d: FAIL,
        e: PASS,
        f: ['fail', 'pass', 'fail'],
      },
      tags: TAGS,
      scorers: [exact, judgeScorer(BASE_JUDGE)],
    });
    const classifyHead = await record(head, {
      time: '2026-10-03T10:00:00.000Z',
      labels: HEAD_LABELS,
      script: {
        a: PASS,
        b: ['pass', 'fail', 'fail'],
        c: ['error'],
        d: PASS,
        e: PASS,
        f: FAIL,
        g: PASS,
      },
      tags: TAGS,
      scorers: [exact, judgeScorer(HEAD_JUDGE)],
    });
    const classifyCutOff = await recordCutOff(head, {
      time: '2026-10-03T11:00:00.000Z',
      labels: HEAD_LABELS,
      script: { a: PASS, b: PASS },
      tags: TAGS,
      scorers: [exact, judgeScorer(HEAD_JUDGE)],
    });

    const cases = Array.from({ length: 10 }, (_, index) => `x${index + 1}`);
    const extractScript = (steps: readonly ('pass' | 'fail')[]) =>
      Object.fromEntries(cases.map((id) => [id, [...steps]]));
    const extractBase = await record(base, {
      time: '2026-10-02T10:00:00.000Z',
      labels: { model: 'm' },
      script: extractScript(PASS),
      evalName: 'extract',
      policy: AT_LEAST_ONE,
    });
    const extractHead = await record(head, {
      time: '2026-10-03T10:00:00.000Z',
      labels: { model: 'm' },
      script: extractScript(['fail', 'fail', 'pass']),
      evalName: 'extract',
      policy: { ...AT_LEAST_ONE, errorRetries: 1 },
    });

    const stable = { s1: PASS, s2: PASS, s3: PASS, s4: PASS };
    const stableBase = await record(base, {
      time: '2026-10-02T10:00:00.000Z',
      labels: { model: 'm' },
      script: stable,
      evalName: 'stable',
    });
    const stableHead = await record(head, {
      time: '2026-10-03T10:00:00.000Z',
      labels: { model: 'm' },
      script: stable,
      evalName: 'stable',
    });

    const summarize = await record(base, {
      time: '2026-10-02T10:00:00.000Z',
      labels: { model: 'm' },
      script: { only: PASS },
      evalName: 'summarize',
    });
    const triage = await record(head, {
      time: '2026-10-03T10:00:00.000Z',
      labels: { model: 'm' },
      script: { only: PASS },
      evalName: 'triage',
    });

    const brokenBase = await record(base, {
      time: '2026-10-02T10:00:00.000Z',
      labels: { model: 'm' },
      script: { x: PASS, y: PASS },
      evalName: 'broken',
    });
    const brokenHead = await recordCutOff(head, {
      time: '2026-10-03T10:00:00.000Z',
      labels: { model: 'm' },
      script: { x: PASS, y: PASS },
      evalName: 'broken',
    });

    return {
      base,
      head,
      ids: {
        classifyOld,
        classifyBase,
        classifyHead,
        classifyCutOff,
        extractBase,
        extractHead,
        stableBase,
        stableHead,
        summarize,
        triage,
        brokenBase,
        brokenHead,
      },
    };
  });
}

/** The ids of the runs that `writeMatrix` records. */
export interface MatrixIds {
  baseA: string;
  baseB: string;
  headA: string;
  headB: string;
}

/**
 * Writes one run per model of the eval `matrix`, as a suite per model does. Model A passes all three
 * cases and model B fails them. Base has A, then B; head has B, then A. So the latest run of each
 * side is of another model: a comparison that pairs the runs by eval only compares B with A.
 */
export async function writeMatrix(dir: string): Promise<Sides & { ids: MatrixIds }> {
  const base = join(dir, 'base');
  const head = join(dir, 'head');
  return withClock(async () => {
    const run = (side: string, time: string, model: string, steps: readonly ('pass' | 'fail')[]) =>
      record(side, {
        time,
        labels: { model },
        script: { a: steps, b: steps, c: steps },
        evalName: 'matrix',
      });
    return {
      base,
      head,
      ids: {
        baseA: await run(base, '2026-10-02T10:00:00.000Z', 'model-a', PASS),
        baseB: await run(base, '2026-10-02T11:00:00.000Z', 'model-b', FAIL),
        headB: await run(head, '2026-10-03T10:00:00.000Z', 'model-b', FAIL),
        headA: await run(head, '2026-10-03T11:00:00.000Z', 'model-a', PASS),
      },
    };
  });
}

/**
 * Writes the eval `renamed`. Base: the cases a, b and c pass. Head: the cases were renamed to a1, b1
 * and c1, and they all fail. The two runs have no case in common.
 */
export async function writeRenamed(dir: string): Promise<Sides> {
  const base = join(dir, 'base');
  const head = join(dir, 'head');
  await withClock(async () => {
    const at = (time: string, script: Record<string, readonly ('pass' | 'fail')[]>) => ({
      time,
      labels: { model: 'm' },
      script,
      evalName: 'renamed',
    });
    await record(base, at('2026-10-02T10:00:00.000Z', { a: PASS, b: PASS, c: PASS }));
    await record(head, at('2026-10-03T10:00:00.000Z', { a1: FAIL, b1: FAIL, c1: FAIL }));
  });
  return { base, head };
}

/**
 * Writes two evals whose cases got another input in head. `edited`: the cases a, b and c pass in
 * base. In head, b has another input and fails. b has the tag `regression`, so it would regress
 * if the comparison counted it. `reworded`: both cases, x and y, have another input in head, and
 * they fail.
 */
export async function writeEdited(dir: string): Promise<Sides> {
  const base = join(dir, 'base');
  const head = join(dir, 'head');
  await withClock(async () => {
    const at = (time: string, evalName: string) => ({ time, labels: { model: 'm' }, evalName });
    const tags = { a: ['billing'], b: ['billing', 'regression'], c: ['general'] };
    await record(base, {
      ...at('2026-10-02T10:00:00.000Z', 'edited'),
      script: { a: PASS, b: PASS, c: PASS },
      tags,
    });
    await record(head, {
      ...at('2026-10-03T10:00:00.000Z', 'edited'),
      script: { a: PASS, b: FAIL, c: PASS },
      tags,
      inputs: { b: 'b, reworded' },
    });
    await record(base, {
      ...at('2026-10-02T10:00:00.000Z', 'reworded'),
      script: { x: PASS, y: PASS },
    });
    await record(head, {
      ...at('2026-10-03T10:00:00.000Z', 'reworded'),
      script: { x: FAIL, y: FAIL },
      inputs: { x: 'x, reworded', y: 'y, reworded' },
    });
  });
  return { base, head };
}

/** The ids of the runs that `writeBudgeted` records. */
export interface BudgetedIds {
  base: string;
  head: string;
}

/**
 * Writes the eval `budgeted`: six cases that pass. The head run has a token budget of 45, which the
 * three trials of its first case use up (a trial of `record` uses 15 tokens). So the run stops: one
 * case passes and five are skipped.
 */
export async function writeBudgeted(dir: string): Promise<Sides & { ids: BudgetedIds }> {
  const base = join(dir, 'base');
  const head = join(dir, 'head');
  const script = { a: PASS, b: PASS, c: PASS, d: PASS, e: PASS, f: PASS };
  return withClock(async () => ({
    base,
    head,
    ids: {
      base: await record(base, {
        time: '2026-10-02T10:00:00.000Z',
        labels: { model: 'm' },
        script,
        evalName: 'budgeted',
      }),
      head: await record(head, {
        time: '2026-10-03T10:00:00.000Z',
        labels: { model: 'm' },
        script,
        evalName: 'budgeted',
        tokenBudget: 45,
      }),
    },
  }));
}

/** `prefix01` to `prefixNN`. */
function numbered(prefix: string, count: number): string[] {
  return Array.from(
    { length: count },
    (_, index) => `${prefix}${String(index + 1).padStart(2, '0')}`,
  );
}

/**
 * Writes four evals for the regression rule. Each has a base run and a head run, with the verdict
 * "majority of three trials" and no early stop. In each eval, the base run passes every trial.
 *
 * `flaky`: 20 cases. In head, `f07` passes one trial in three, so it fails. It is the only change.
 * The trial pass rate goes from 60 of 60 to 58 of 60, and the 95% interval of its change includes 0.
 *
 * `tagged`: the same, but the case that flips (`t07`) has the tag `regression`.
 *
 * `drop`: 10 cases. In head, four of them fail every trial. No case has a tag. The trial pass rate
 * goes from 30 of 30 to 18 of 30, and the 95% interval of its change is below 0.
 *
 * `checked`: 10 cases; `c01` to `c04` have the tag `billing`. In head, `c02` fails every trial. The
 * set check `no billing failures` (every billing case passes) passes in base and fails in head. The
 * set check `overall` (half of the trials pass) passes in both runs. No case has the tag
 * `regression`, and the trial pass rate goes from 30 of 30 to 27 of 30, with an interval that
 * includes 0.
 */
export async function writeGate(dir: string): Promise<Sides> {
  const base = join(dir, 'base');
  const head = join(dir, 'head');
  await withClock(async () => {
    const pair = async (
      evalName: string,
      ids: readonly string[],
      changes: Record<string, readonly ('pass' | 'fail')[]>,
      extra: Partial<Recording> = {},
    ) => {
      const passing = (others: typeof changes) =>
        Object.fromEntries(ids.map((id) => [id, others[id] ?? PASS]));
      const at = (time: string, script: Recording['script']) => ({
        time,
        labels: { model: 'm' },
        script,
        evalName,
        ...extra,
      });
      await record(base, at('2026-10-02T10:00:00.000Z', passing({})));
      await record(head, at('2026-10-03T10:00:00.000Z', passing(changes)));
    };
    await pair('flaky', numbered('f', 20), { f07: ['pass', 'fail', 'fail'] });
    await pair(
      'tagged',
      numbered('t', 20),
      { t07: ['pass', 'fail', 'fail'] },
      { tags: { t07: ['regression'] } },
    );
    await pair('drop', numbered('d', 10), { d01: FAIL, d02: FAIL, d03: FAIL, d04: FAIL });
    await pair(
      'checked',
      numbered('c', 10),
      { c02: FAIL },
      {
        tags: { c01: ['billing'], c02: ['billing'], c03: ['billing'], c04: ['billing'] },
        checks: [
          rate({ name: 'no billing failures', where: tag('billing') }).atLeast(1),
          rate({ name: 'overall', over: 'trials' }).atLeast(0.5),
        ],
      },
    );
  });
  return { base, head };
}

const ERROR = ['error', 'error', 'error'] as const;

/**
 * Writes four evals for the rule about errors. In each, the base run passes every trial of every
 * case, with the verdict "majority of three trials" and no early stop, except where said.
 *
 * `hole`: the cases `h01` to `h04`. In head, every trial errors, as in an outage. No case has a
 * tag, and no case has a verdict in head.
 *
 * `partial`: the cases `p01` to `p10`. In head, every trial of `p03` and `p07` errors. The other
 * cases pass, so the trial pass rate over the counted cases does not change.
 *
 * `healthy`: the cases `s01` to `s04`, the same in both runs.
 *
 * `repaired`: the cases `r01` to `r04`. In base, every trial errors. In head, they all pass.
 */
export async function writeErrored(dir: string): Promise<Sides> {
  const base = join(dir, 'base');
  const head = join(dir, 'head');
  await withClock(async () => {
    const erroring = (ids: readonly string[]): Recording['script'] =>
      Object.fromEntries(ids.map((id) => [id, ERROR]));
    const pair = async (
      evalName: string,
      ids: readonly string[],
      changes: { base?: Recording['script']; head?: Recording['script'] },
    ) => {
      const script = (own: Recording['script'] | undefined): Recording['script'] =>
        Object.fromEntries(ids.map((id) => [id, own?.[id] ?? PASS]));
      const at = (time: string, steps: Recording['script']) => ({
        time,
        labels: { model: 'm' },
        script: steps,
        evalName,
      });
      await record(base, at('2026-10-02T10:00:00.000Z', script(changes.base)));
      await record(head, at('2026-10-03T10:00:00.000Z', script(changes.head)));
    };
    const hole = numbered('h', 4);
    const repaired = numbered('r', 4);
    await pair('hole', hole, { head: erroring(hole) });
    await pair('partial', numbered('p', 10), { head: { p03: ERROR, p07: ERROR } });
    await pair('healthy', numbered('s', 4), {});
    await pair('repaired', repaired, { base: erroring(repaired) });
  });
  return { base, head };
}

/** The ids of the runs that `writeUnlabeled` records, oldest first on each side. */
export interface UnlabeledIds {
  base: string[];
  head: string[];
}

/**
 * Writes the eval `unlabeled` as a matrix of three models that nobody labeled: each side has three
 * completed runs, one for each model, and no run has a label. In head, the first model fails every
 * case. The latest run of each side passes, so a comparison of the latest runs sees no change.
 */
export async function writeUnlabeled(dir: string): Promise<Sides & { ids: UnlabeledIds }> {
  const base = join(dir, 'base');
  const head = join(dir, 'head');
  return withClock(async () => {
    const run = (side: string, time: string, steps: readonly ('pass' | 'fail')[]) =>
      record(side, {
        time,
        labels: {},
        script: { a: steps, b: steps, c: steps },
        evalName: 'unlabeled',
      });
    return {
      base,
      head,
      ids: {
        base: [
          await run(base, '2026-10-02T10:00:00.000Z', PASS),
          await run(base, '2026-10-02T10:01:00.000Z', PASS),
          await run(base, '2026-10-02T10:02:00.000Z', PASS),
        ],
        head: [
          await run(head, '2026-10-03T10:00:00.000Z', FAIL),
          await run(head, '2026-10-03T10:01:00.000Z', PASS),
          await run(head, '2026-10-03T10:02:00.000Z', PASS),
        ],
      },
    };
  });
}

/** Runs `fn` with a fake clock, which `record` sets to the start time of each run. */
export async function withClock<T>(fn: () => Promise<T>): Promise<T> {
  vi.useFakeTimers({ toFake: ['Date'] });
  const clock = vi
    .spyOn(performance, 'now')
    .mockImplementation(() => Date.now() - performance.timeOrigin);
  try {
    return await fn();
  } finally {
    clock.mockRestore();
    vi.useRealTimers();
  }
}
