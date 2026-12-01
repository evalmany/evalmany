import { describeValue } from '@trialkit/core/util';
import { stopsEarly } from '../rates.js';
import type { CaseRecord, HistoryRun, RunPolicy } from '../read/types.js';
import { compareNames } from '../util.js';
import type {
  CaseFlip,
  CheckFlip,
  CompareOptions,
  Comparison,
  Coverage,
  FlipKind,
  GateReasons,
  GateRule,
  NotCompared,
  PassRateChanges,
} from './types.js';

const DEFAULT_FLIPS = ['regression'];

/** Unknown cost fails an enabled limit; equality is allowed. */
export function failsCostLimit(cost: HistoryRun['cost'], limit: number | undefined): boolean {
  return limit !== undefined && (cost == null || cost > limit);
}

/**
 * True when the head run of a series that was not compared did not run all its cases: no head run
 * completed, the head run stopped early, or it has fewer case results than its dataset.
 */
export function headStopped({ head, headStoppedBy, headPartial }: NotCompared): boolean {
  return head === 'incomplete' || headStoppedBy !== undefined || headPartial !== undefined;
}

/** Gate reasons for a series that has no paired completed runs. */
export function unpairedFailure(series: NotCompared): boolean {
  return series.failureCategories.length > 0;
}

/**
 * Why `trialkit compare` exits with code 1 after it wrote the comparison, or undefined.
 * `regression`: a cost limit failed; with `failOnRegression`, an eval regressed; or a head run did
 * not run all its cases and no case was compared. `nothing compared`: no series was compared, and
 * the base was not allowed to be missing.
 */
export function gateFailure(
  { evals, notCompared, failed }: Comparison,
  { failOnRegression, missingBase }: { failOnRegression: boolean; missingBase: boolean },
): 'gate failed' | 'nothing compared' | undefined {
  const costFailed =
    evals.some(({ failure }) => failure?.cost !== undefined) ||
    notCompared.some(({ cost }) => cost !== undefined);
  const compared = evals.some(({ cases }) => cases.compared > cases.uncounted.length);
  const stopped =
    evals.some(({ failure }) => failure?.stoppedEarly || failure?.partial !== undefined) ||
    notCompared.some(headStopped);
  if (costFailed || (failOnRegression && failed) || (!compared && stopped)) return 'gate failed';
  const onlyRemovals =
    notCompared.length > 0 && notCompared.every((series) => series.allowedRemoval === true);
  if (evals.length === 0 && !missingBase && !onlyRemovals) return 'nothing compared';
  return undefined;
}

/**
 * True when the paired case-mean interval is wholly below zero.
 */
function trialRateFell({ paired }: PassRateChanges): boolean {
  return paired.change !== null && paired.change.high < 0;
}

/** Outcome-dependent stopping biases the per-case sample mean, even under an unchanged policy. */
export function trialRatesApart(base: RunPolicy, head: RunPolicy): string | undefined {
  return stopsEarly(base) || stopsEarly(head)
    ? 'earlyStop is enabled with trials > 1; stopping depends on the outcomes'
    : undefined;
}

/**
 * The rule from the options of `compareRuns`, with the defaults filled in. Throws a `RangeError`
 * when `gateFlips` is not `'all'`, `'none'` or a non-empty list of non-empty strings, and a
 * `TypeError` when `gateRate` is not a boolean. The message names the option and shows the value.
 */
export function resolveGate({
  gateFlips = DEFAULT_FLIPS,
  gateRate = true,
  maxCost,
  minCoverage = 0.8,
  allowDatasetChange = false,
}: CompareOptions): GateRule {
  if (typeof gateRate !== 'boolean') {
    throw new TypeError(`compareRuns: gateRate must be a boolean, got ${describeValue(gateRate)}`);
  }
  if (
    typeof minCoverage !== 'number' ||
    !Number.isFinite(minCoverage) ||
    minCoverage <= 0 ||
    minCoverage > 1
  ) {
    throw new RangeError(
      `compareRuns: minCoverage must be finite and in (0, 1], got ${describeValue(minCoverage)}`,
    );
  }
  if (typeof allowDatasetChange !== 'boolean') {
    throw new TypeError(
      `compareRuns: allowDatasetChange must be a boolean, got ${describeValue(allowDatasetChange)}`,
    );
  }
  if (
    maxCost !== undefined &&
    (typeof maxCost !== 'number' || !Number.isFinite(maxCost) || maxCost < 0)
  ) {
    throw new RangeError(
      `compareRuns: maxCost must be finite and >= 0, got ${describeValue(maxCost)}`,
    );
  }
  return {
    flips: checkedFlips(gateFlips),
    rate: gateRate,
    minCoverage,
    allowDatasetChange,
    ...(maxCost !== undefined && { maxCost }),
  };
}

function checkedFlips(value: unknown): GateRule['flips'] {
  if (value === 'all' || value === 'none') return value;
  if (Array.isArray(value) && value.length > 0 && value.every(isTag)) return [...new Set(value)];
  throw new RangeError(
    `compareRuns: gateFlips must be 'all', 'none' or a non-empty list of tags (non-empty strings), got ${describeValue(value)}`,
  );
}

const isTag = (tag: unknown): tag is string => typeof tag === 'string' && tag !== '';

/**
 * How an outcome changed. Errors are not quality regressions.
 */
export function changeKind(base: string, head: string): Exclude<FlipKind, 'flipped'> {
  if (head === 'error') return 'errored';
  if (base === 'pass' && head === 'fail') return 'regression';
  if (head === 'pass' && (base === 'fail' || base === 'error')) return 'improvement';
  return 'change';
}

/**
 * A covered pass-to-fail case is a quality regression. Every error has its own kind.
 */
export function caseFlipKind(base: CaseRecord, head: CaseRecord, { flips }: GateRule): FlipKind {
  const kind = changeKind(base.outcome, head.outcome);
  if (kind === 'regression' && covers(flips, base, head)) return 'regression';
  if (head.outcome === 'error') return 'errored';
  return kind === 'regression' ? 'flipped' : kind;
}

/** True when the rule covers the case: it has one of the tags in the base run or in the head run. */
export function covers(flips: GateRule['flips'], base: CaseRecord, head: CaseRecord): boolean {
  if (flips === 'all') return true;
  if (flips === 'none') return false;
  return [...base.tags, ...head.tags].some((tag) => flips.includes(tag));
}

/** A changed recorded input is not comparable; a missing hash gives no proof of a change. */
export function inputDiffers(base: CaseRecord, head: CaseRecord): boolean {
  return (
    base.inputHash !== undefined &&
    head.inputHash !== undefined &&
    base.inputHash !== head.inputHash
  );
}

/** Gated base verdicts absent in head or replaced by skip, xfail or xpass for the same input. */
export function removedCases(base: HistoryRun, head: HistoryRun, { flips }: GateRule): string[] {
  const present = new Map(head.cases.map((record) => [record.caseId, record]));
  return base.cases
    .filter((record) => {
      if (record.outcome !== 'pass' && record.outcome !== 'fail') return false;
      const after = present.get(record.caseId);
      if (after && inputDiffers(record, after)) return false;
      if (!covers(flips, record, after ?? record)) return false;
      return (
        !after || after.outcome === 'skip' || after.outcome === 'xfail' || after.outcome === 'xpass'
      );
    })
    .map(({ caseId }) => caseId)
    .sort(compareNames);
}

/** Set checks with a base verdict which are absent or no longer have a head verdict. */
export function lostChecks(base: HistoryRun, head: HistoryRun): string[] {
  const present = new Map(head.checks.map((check) => [check.name, check]));
  return base.checks
    .flatMap((check) => {
      if (check.outcome !== 'pass' && check.outcome !== 'fail') return [];
      const after = present.get(check.name);
      return !after || after.outcome === 'skip' ? [check.name] : [];
    })
    .sort(compareNames);
}

/** A completed run can still lack cases, for example after a runner name filter. */
export function partialRun({ cases, dataset }: HistoryRun): GateReasons['partial'] {
  return cases.length < dataset.size ? { ran: cases.length, size: dataset.size } : undefined;
}

function coverageFailure(coverage: Coverage | undefined, minimum: number): GateReasons['coverage'] {
  if (!coverage || coverage.ratio === null || coverage.accepted || coverage.ratio >= minimum)
    return undefined;
  return { ratio: coverage.ratio, minimum };
}

/** Detailed reasons for a failed series; errors never become quality regressions. */
export function failureOf(
  flips: readonly CaseFlip[],
  checkFlips: readonly CheckFlip[],
  rates: PassRateChanges,
  base: HistoryRun,
  head: HistoryRun,
  { rate, maxCost, minCoverage }: GateRule,
  removed: string[] = [],
  missingChecks: string[] = [],
  coverage?: Coverage,
  partialTrials?: string,
): GateReasons | null {
  const cases = flips.filter(({ kind }) => kind === 'regression').map(({ caseId }) => caseId);
  const errored = head.cases
    .filter(({ outcome }) => outcome === 'error')
    .map(({ caseId }) => caseId)
    .sort(compareNames);
  const checks = checkFlips
    .filter(({ kind }) => kind === 'regression')
    .map(({ name }) => name)
    .sort(compareNames);
  const trialPassRate = rate && trialRateFell(rates);
  const incompleteRate = rate ? partialTrials : undefined;
  const lowCoverage = coverageFailure(coverage, minCoverage);
  const stoppedEarly = head.stoppedBy !== undefined;
  const baseStoppedBy = base.stoppedBy;
  const partial = partialRun(head);
  const cost =
    maxCost !== undefined && failsCostLimit(head.cost, maxCost)
      ? { limit: maxCost, actual: head.cost ?? null }
      : undefined;
  const regressed =
    cases.length > 0 ||
    errored.length > 0 ||
    removed.length > 0 ||
    checks.length > 0 ||
    missingChecks.length > 0 ||
    head.checks.some(({ outcome }) => outcome === 'error') ||
    trialPassRate ||
    stoppedEarly ||
    baseStoppedBy !== undefined ||
    partial !== undefined ||
    incompleteRate !== undefined ||
    lowCoverage !== undefined ||
    cost !== undefined;
  return regressed
    ? {
        cases,
        errored,
        checks,
        trialPassRate,
        stoppedEarly,
        ...(baseStoppedBy !== undefined && { baseStoppedBy }),
        ...(missingChecks.length > 0 && { missingChecks }),
        ...(lowCoverage && { coverage: lowCoverage }),
        ...(removed.length > 0 && { removed }),
        ...(partial !== undefined && { partial }),
        ...(incompleteRate !== undefined && { partialTrials: incompleteRate }),
        ...(cost !== undefined && { cost }),
      }
    : null;
}
