import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { Scorer } from '@trialkit/core';
import { vi } from 'vitest';
import { exact, record, recordCutOff } from './history.js';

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
  b: ['billing'],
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
const AT_LEAST_ONE = { attempts: 3, verdict: { atLeast: 1 }, earlyStop: false };

/**
 * Writes two directories with real runs of six evals.
 *
 * `classify` has cases a to f, with tags. Base: a, b, c, e pass; d and f fail (trials: c 2 of 3,
 * f 1 of 3). Head: another dataset (case g is new), another judge (template, model and rubric),
 * other labels, except `model`, so that the runs pair. b fails (1 of 3) and c errors, so two cases
 * regressed; d passes now. The base directory has an older run, and the head directory has a later
 * run that did not complete.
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

/** Runs `fn` with a fake clock, which `record` sets to the start time of each run. */
export async function withClock<T>(fn: () => Promise<T>): Promise<T> {
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    return await fn();
  } finally {
    vi.useRealTimers();
  }
}
