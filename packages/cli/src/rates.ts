import { passAtK, passHatK, type Rate, wilson } from '@trialkit/core';
import { describeValue } from '@trialkit/core/util';
import { addCounts, sumCounts } from './model/counts.js';
import type {
  PassKCase,
  PassKCaseComparison,
  PassKComparison,
  PassKSummary,
  PassKValues,
} from './model/types.js';
import type { CaseRecord, HistoryRun, RateEstimate, RunPolicy } from './read/types.js';

/**
 * The case and trial pass rates, with 95% Wilson bounds unless trial inference is suppressed. It
 * counts the cases that `passRates` of `@trialkit/core` counts (only a case that passed or failed),
 * and adds their counts exactly. A rate is null when nothing counts.
 */
export function estimates(
  cases: readonly CaseRecord[],
  trialInterval: boolean,
): {
  cases: RateEstimate | null;
  trials: RateEstimate | null;
} {
  const verdicts = cases.filter(isVerdict);
  const passed = verdicts.filter(({ outcome }) => outcome === 'pass').length;
  return {
    cases: estimate({ passes: passed, n: verdicts.length }),
    trials: estimate(
      {
        passes: sumCounts('trial passes', verdicts, ({ passes }) => passes),
        n: sumCounts('counted trials', verdicts, countedTrials),
      },
      trialInterval,
    ),
  };
}

export function estimate({ passes, n }: Rate, interval = true): RateEstimate | null {
  return n === 0 ? null : { passes, n, rate: passes / n, ...(interval && wilson(passes, n)) };
}

/**
 * True when a run stops a case once its verdict is decided: early stop with more than one trial.
 * Its cases then run different numbers of trials, and where a case stops depends on its outcomes.
 */
export function stopsEarly({ earlyStop, trials }: RunPolicy): boolean {
  return earlyStop && trials > 1;
}

/** Early stop weights a pooled trial rate toward cases that ran more trials. */
export function earlyStopWarning(policy: RunPolicy): string | undefined {
  return stopsEarly(policy)
    ? 'Warning: earlyStop is on with trials > 1; the trial pass rate can be biased. Use earlyStop: false for comparisons.'
    : undefined;
}

/** Warn once for a series only when a completed run contributes a trial rate. */
export function seriesEarlyStopWarning(runs: readonly HistoryRun[]): string | undefined {
  for (const run of runs) {
    if (!(run.completed && run.trialPassRate)) continue;
    const warning = earlyStopWarning(run.policy);
    if (warning) return warning;
  }
  return undefined;
}

export const EARLY_STOP = 'earlyStop is enabled with trials > 1; stopping depends on the outcomes';

/** Validate programmatic options as well as the command-line parser. */
export function passKs(values: readonly number[], caller: string): number[] {
  if (
    !Array.isArray(values) ||
    values.length === 0 ||
    values.some((k) => !Number.isSafeInteger(k) || k < 1)
  ) {
    throw new RangeError(
      `${caller}: k must be a non-empty list of positive safe integers, got ${describeValue(values)}`,
    );
  }
  return [...new Set(values)];
}

function unavailable(reason: string): PassKValues {
  return { passAtK: null, passHatK: null, status: 'not computed', reason };
}

function unavailablePair(caseId: string, reason: string): PassKCaseComparison {
  return {
    caseId,
    base: unavailable(reason),
    head: unavailable(reason),
    change: unavailable(reason),
  };
}

function isVerdict(record: CaseRecord): boolean {
  return record.outcome === 'pass' || record.outcome === 'fail';
}

/** The trials of a case that count for its rate: its passes and its failures. */
export function countedTrials({ caseId, passes, failures }: CaseRecord): number {
  return addCounts(`counted trials of case ${JSON.stringify(caseId)}`, passes, failures);
}

const MAX_PASS_K_TERMS = 1_000_000;

/** The requested pass-k products exceed the CLI work limit. */
export class PassKLimitError extends Error {
  context?: string;

  constructor(k: number, caseId: string, limit: number) {
    super(
      `--k ${k} exceeds the ${limit} product-iteration limit at case ${JSON.stringify(caseId)}; ` +
        'reduce --k or select fewer cases',
    );
    this.name = 'PassKLimitError';
  }
}

/** Reserve the actual product iterations for one report or comparison. */
export class PassKBudget {
  remaining: number;

  constructor(readonly limit = MAX_PASS_K_TERMS) {
    this.remaining = limit;
  }

  reserve(records: readonly CaseRecord[], k: number): void {
    for (const record of records) {
      const n = countedTrials(record);
      for (const good of [n - record.passes, record.passes]) {
        if (good < k) continue;
        if (k > this.remaining) throw new PassKLimitError(k, record.caseId, this.limit);
        this.remaining -= k;
      }
    }
  }
}

function enoughTrials(record: CaseRecord, k: number): boolean {
  return countedTrials(record) >= k;
}

/** pass@k and pass^k of a case that has at least k counted trials. */
function passKValues(
  record: CaseRecord,
  k: number,
): { passAtK: number; passHatK: number; trials: number } {
  const n = countedTrials(record);
  return {
    trials: n,
    passAtK: passAtK(record.passes, n, k),
    passHatK: passHatK(record.passes, n, k),
  };
}

function casePassK(record: CaseRecord, k: number, early: boolean, budget: PassKBudget): PassKCase {
  if (early) return { caseId: record.caseId, ...unavailable(EARLY_STOP) };
  if (!isVerdict(record)) {
    return { caseId: record.caseId, ...unavailable(`case outcome is ${record.outcome}`) };
  }
  if (!enoughTrials(record, k)) {
    return { caseId: record.caseId, ...unavailable('fewer than k counted trials') };
  }
  budget.reserve([record], k);
  return { caseId: record.caseId, ...passKValues(record, k) };
}

/** The latest completed run's per-case estimates and their case-ordered mean. */
export function summarizePassK(
  run: HistoryRun,
  k: number,
  budget = new PassKBudget(),
): PassKSummary {
  const early = stopsEarly(run.policy);
  const cases = run.cases.map((record) => casePassK(record, k, early, budget));
  if (early) return { k, included: null, excluded: null, ...unavailable(EARLY_STOP), cases };
  let included = 0;
  let excluded = 0;
  let trials = 0;
  let at = 0;
  let hat = 0;
  for (const [i, result] of cases.entries()) {
    const record = run.cases[i];
    if (!(record && isVerdict(record))) continue;
    if (result.passAtK === null || result.passHatK === null) {
      excluded++;
      continue;
    }
    included++;
    trials = addCounts('counted trials', trials, countedTrials(record));
    at += result.passAtK;
    hat += result.passHatK;
  }
  const values =
    included === 0
      ? unavailable('no verdict cases have at least k counted trials')
      : { trials, passAtK: at / included, passHatK: hat / included };
  return { k, included, excluded, ...values, cases };
}

/** Compare means over the same verdict cases, leaving out a pair when either side has too few trials. */
export function comparePassK(
  pairs: readonly { base: CaseRecord; head: CaseRecord }[],
  basePolicy: RunPolicy,
  headPolicy: RunPolicy,
  k: number,
  budget = new PassKBudget(),
): PassKComparison {
  const early = stopsEarly(basePolicy) || stopsEarly(headPolicy);
  const cases: PassKCaseComparison[] = [];
  let included = 0;
  let excluded = 0;
  let baseTrials = 0;
  let headTrials = 0;
  let baseAt = 0;
  let baseHat = 0;
  let headAt = 0;
  let headHat = 0;
  for (const { base, head } of pairs) {
    const caseId = base.caseId;
    if (early) {
      cases.push(unavailablePair(caseId, EARLY_STOP));
      continue;
    }
    if (!(isVerdict(base) && isVerdict(head))) {
      const reason = `case outcome is ${base.outcome} in base and ${head.outcome} in head`;
      cases.push(unavailablePair(caseId, reason));
      continue;
    }
    if (!(enoughTrials(base, k) && enoughTrials(head, k))) {
      excluded++;
      const reason = 'fewer than k counted trials on at least one side';
      cases.push(unavailablePair(caseId, reason));
      continue;
    }
    budget.reserve([base, head], k);
    const before = passKValues(base, k);
    const after = passKValues(head, k);
    cases.push({
      caseId,
      base: before,
      head: after,
      change: {
        passAtK: after.passAtK - before.passAtK,
        passHatK: after.passHatK - before.passHatK,
      },
    });
    included++;
    baseTrials = addCounts('counted trials', baseTrials, before.trials);
    headTrials = addCounts('counted trials', headTrials, after.trials);
    baseAt += before.passAtK;
    baseHat += before.passHatK;
    headAt += after.passAtK;
    headHat += after.passHatK;
  }
  if (early) {
    return {
      k,
      included: null,
      excluded: null,
      base: null,
      head: null,
      change: null,
      cases,
      status: 'not computed',
      reason: EARLY_STOP,
    };
  }
  if (included === 0) {
    return {
      k,
      included,
      excluded,
      base: null,
      head: null,
      change: null,
      cases,
      status: 'not computed',
      reason: 'no shared verdict cases have at least k counted trials on both sides',
    };
  }
  const base = { trials: baseTrials, passAtK: baseAt / included, passHatK: baseHat / included };
  const head = { trials: headTrials, passAtK: headAt / included, passHatK: headHat / included };
  const change = {
    passAtK: head.passAtK - base.passAtK,
    passHatK: head.passHatK - base.passHatK,
  };
  return { k, included, excluded, base, head, change, cases };
}
