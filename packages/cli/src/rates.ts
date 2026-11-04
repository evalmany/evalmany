import { passRates, type Rate, wilson } from '@trialkit/core';
import type { CaseRecord, HistoryRun, PassRates, RateEstimate, RunPolicy } from './types.js';

/**
 * The case pass rate and the trial pass rate of the cases, as `passRates` of `@trialkit/core`
 * counts them (only a case that passed or failed counts), each with its 95% Wilson interval.
 * A rate is null when nothing counts.
 */
export function estimates(cases: readonly CaseRecord[]): {
  cases: RateEstimate | null;
  trials: RateEstimate | null;
} {
  const rates = passRates(cases);
  return { cases: estimate(rates.cases), trials: estimate(rates.trials) };
}

function estimate({ passes, n }: Rate): RateEstimate | null {
  return n === 0 ? null : { passes, n, rate: passes / n, ...wilson(passes, n) };
}

/**
 * True when the whole 95% interval of the change of the overall trial pass rate is below 0, so the
 * rate fell. False when the interval includes 0, and when a side has no counted trial. The gate
 * and the output both use this test, so that they agree.
 */
export function trialRateFell({ trials }: PassRates): boolean {
  return trials.change !== null && trials.change.high < 0;
}

/** Early stop weights a pooled trial rate toward cases that ran more trials. */
export function earlyStopWarning({ earlyStop, trials }: RunPolicy): string | undefined {
  return earlyStop && trials > 1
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
