import { describeValue } from '@trialkit/core/util';
import { policyValueText } from '../format.js';
import { stopsEarly } from '../rates.js';
import type { CaseRecord, HistoryRun, RunPolicy } from '../read/types.js';
import { compareNames } from '../util.js';
import { policyChanges } from './changes.js';
import type {
  CaseFlip,
  CheckFlip,
  CompareOptions,
  Comparison,
  FlipKind,
  GateRule,
  NotCompared,
  PassRateChanges,
  Regression,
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
export function unpairedRegression(series: NotCompared): boolean {
  return (
    headStopped(series) ||
    series.cost !== undefined ||
    series.noComparableCases === true ||
    series.comparison?.regression != null ||
    (series.base === 'completed' &&
      series.head === 'none' &&
      !series.baseNoVerdicts &&
      !series.allowedRemoval)
  );
}

/**
 * Why `trialkit compare` exits with code 1 after it wrote the comparison, or undefined.
 * `regression`: a cost limit failed; with `failOnRegression`, an eval regressed; or a head run did
 * not run all its cases and no case was compared. `nothing compared`: no series was compared, and
 * the base was not allowed to be missing.
 */
export function gateFailure(
  { evals, notCompared, regressed }: Comparison,
  { failOnRegression, missingBase }: { failOnRegression: boolean; missingBase: boolean },
): 'regression' | 'nothing compared' | undefined {
  const costFailed =
    evals.some(({ regression }) => regression?.cost !== undefined) ||
    notCompared.some(({ cost }) => cost !== undefined);
  const compared = evals.some(({ cases }) => cases.compared > cases.uncounted.length);
  const stopped =
    evals.some(({ regression }) => regression?.stoppedEarly || regression?.partial !== undefined) ||
    notCompared.some(headStopped);
  if (costFailed || (failOnRegression && regressed) || (!compared && stopped)) return 'regression';
  const onlyRemovals =
    notCompared.length > 0 && notCompared.every((series) => series.allowedRemoval === true);
  if (evals.length === 0 && !missingBase && !onlyRemovals) return 'nothing compared';
  return undefined;
}

/**
 * True when the whole 95% interval of the change of the overall trial pass rate is below 0, so the
 * rate fell. False when the interval includes 0, when a side has no counted trial, and when the two
 * trial pass rates do not compare (`trialRatesApart`). The regression model stores the result in
 * `trialPassRate`, which the output reads.
 */
function trialRateFell({ trials }: PassRateChanges): boolean {
  return trials.change !== null && trials.change.high < 0;
}

/**
 * Why the trial pass rates of two runs do not compare, or undefined when they do. A run that stops
 * early (`stopsEarly`) gives each case the trials that it ran before its verdict was decided, so its
 * pooled trial pass rate weights the cases by how long they ran, and that weight depends on
 * `trials`, `verdict` and `earlyStop`. The rates compare when neither run stops early, or when both
 * have the same three fields: an unchanged system then weights its cases alike. `errorRetries` adds
 * trials only after an error, which does not count, so it does not matter.
 */
export function trialRatesApart(base: RunPolicy, head: RunPolicy): string | undefined {
  if (!(stopsEarly(base) || stopsEarly(head))) return undefined;
  const changed = policyChanges(base, head).filter(({ field }) => field !== 'errorRetries');
  if (changed.length === 0) return undefined;
  const fields = changed.map(
    ({ field, previous, latest }) =>
      `${field} ${policyValueText(previous)} → ${policyValueText(latest)}`,
  );
  return `the trial policy differs (${fields.join(', ')}), and a run with early stop weights its trial pass rate toward the cases that ran more trials`;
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
}: CompareOptions): GateRule {
  if (typeof gateRate !== 'boolean') {
    throw new TypeError(`compareRuns: gateRate must be a boolean, got ${describeValue(gateRate)}`);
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
 * How an outcome changed. `regression`: pass to fail or error. `improvement`: fail or error to pass.
 * `change`: any other change.
 */
export function changeKind(base: string, head: string): Exclude<FlipKind, 'errored' | 'flipped'> {
  const failed = (outcome: string) => outcome === 'fail' || outcome === 'error';
  if (base === 'pass' && failed(head)) return 'regression';
  if (head === 'pass' && failed(base)) return 'improvement';
  return 'change';
}

/**
 * True when a case that passed or failed in the base run ended in `error` in the head run. The
 * pass rates leave such a case out of both sides, so only this test shows that the head run lost
 * the verdict of the case.
 */
function endedInError(base: CaseRecord, head: CaseRecord): boolean {
  return (base.outcome === 'pass' || base.outcome === 'fail') && head.outcome === 'error';
}

/**
 * The kind of a case flip. A case that changed from pass to fail or error is a `regression` when
 * the rule covers it. A case that passed or failed and ended in `error` is `errored` when the rule
 * does not cover it, and a case that changed from pass to fail is `flipped` then.
 */
export function caseFlipKind(base: CaseRecord, head: CaseRecord, { flips }: GateRule): FlipKind {
  const kind = changeKind(base.outcome, head.outcome);
  if (kind === 'regression' && covers(flips, base, head)) return 'regression';
  if (endedInError(base, head)) return 'errored';
  return kind === 'regression' ? 'flipped' : kind;
}

/** True when the rule covers the case: it has one of the tags in the base run or in the head run. */
function covers(flips: GateRule['flips'], base: CaseRecord, head: CaseRecord): boolean {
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
  return base.checks.flatMap((check) => {
    if (check.outcome !== 'pass' && check.outcome !== 'fail') return [];
    const after = present.get(check.name);
    return !after || after.outcome === 'skip' || after.outcome === 'error' ? [check.name] : [];
  });
}

/** A completed run can still lack cases, for example after a runner name filter. */
export function partialRun({ cases, dataset }: HistoryRun): Regression['partial'] {
  return cases.length < dataset.size ? { ran: cases.length, size: dataset.size } : undefined;
}

/**
 * Why the eval regressed, or null. The reasons: a case that the rule covers changed from pass to
 * fail or error; a case that passed or failed in the base run ended in `error` in the head run,
 * whatever its tags; a set check changed from pass to fail or error; the rule counts the trial pass
 * rate and its 95% interval is below 0; a gated case with a verdict was removed; or head stopped
 * early or has fewer case results than its recorded dataset size.
 */
export function regressionOf(
  flips: readonly CaseFlip[],
  checkFlips: readonly CheckFlip[],
  rates: PassRateChanges,
  head: HistoryRun,
  { rate, maxCost }: GateRule,
  removed: string[] = [],
  missingChecks: string[] = [],
): Regression | null {
  const cases = flips.filter(({ kind }) => kind === 'regression').map(({ caseId }) => caseId);
  const errored = flips
    .filter(({ base, head: after }) => endedInError(base, after))
    .map(({ caseId }) => caseId)
    .sort(compareNames);
  const checks = [
    ...new Set([
      ...checkFlips.filter(({ kind }) => kind === 'regression').map(({ name }) => name),
      ...missingChecks,
    ]),
  ].sort(compareNames);
  const trialPassRate = rate && trialRateFell(rates);
  const stoppedEarly = head.stoppedBy !== undefined;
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
    trialPassRate ||
    stoppedEarly ||
    partial !== undefined ||
    cost !== undefined;
  return regressed
    ? {
        cases,
        errored,
        checks,
        trialPassRate,
        stoppedEarly,
        ...(removed.length > 0 && { removed }),
        ...(partial !== undefined && { partial }),
        ...(cost !== undefined && { cost }),
      }
    : null;
}
