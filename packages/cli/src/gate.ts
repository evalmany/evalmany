import { describeValue } from '@trialkit/core/util';
import { trialRateFell } from './rates.js';
import type {
  CaseFlip,
  CaseRecord,
  CheckFlip,
  CompareOptions,
  FlipKind,
  GateRule,
  HistoryRun,
  PassRates,
  Regression,
} from './types.js';

const DEFAULT_FLIPS = ['regression'];

/**
 * The rule from the options of `compareRuns`, with the defaults filled in. Throws a `RangeError`
 * when `gateFlips` is not `'all'`, `'none'` or a non-empty list of non-empty strings, and a
 * `TypeError` when `gateRate` is not a boolean. The message names the option and shows the value.
 */
export function resolveGate({
  gateFlips = DEFAULT_FLIPS,
  gateRate = true,
}: CompareOptions): GateRule {
  if (typeof gateRate !== 'boolean') {
    throw new TypeError(`compareRuns: gateRate must be a boolean, got ${describeValue(gateRate)}`);
  }
  return { flips: checkedFlips(gateFlips), rate: gateRate };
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
export function changeKind(base: string, head: string): Exclude<FlipKind, 'flipped'> {
  const failed = (outcome: string) => outcome === 'fail' || outcome === 'error';
  if (base === 'pass' && failed(head)) return 'regression';
  if (head === 'pass' && failed(base)) return 'improvement';
  return 'change';
}

/**
 * The kind of a case flip. A case that changed from pass to fail or error is a `regression` when
 * the rule covers it, and `flipped` when it does not.
 */
export function caseFlipKind(base: CaseRecord, head: CaseRecord, { flips }: GateRule): FlipKind {
  const kind = changeKind(base.outcome, head.outcome);
  return kind === 'regression' && !covers(flips, base, head) ? 'flipped' : kind;
}

/** True when the rule covers the case: it has one of the tags in the base run or in the head run. */
function covers(flips: GateRule['flips'], base: CaseRecord, head: CaseRecord): boolean {
  if (flips === 'all') return true;
  if (flips === 'none') return false;
  return [...base.tags, ...head.tags].some((tag) => flips.includes(tag));
}

/**
 * Why the eval regressed, or null. The reasons: a case that the rule covers changed from pass to
 * fail or error; a set check changed from pass to fail or error; the rule counts the trial pass rate
 * and its 95% interval is below 0; the head run stopped early (the cases that did not run cannot
 * show a regression).
 */
export function regressionOf(
  flips: readonly CaseFlip[],
  checkFlips: readonly CheckFlip[],
  rates: PassRates,
  { stoppedBy }: HistoryRun,
  { rate }: GateRule,
): Regression | null {
  const cases = flips.filter(({ kind }) => kind === 'regression').map(({ caseId }) => caseId);
  const checks = checkFlips.filter(({ kind }) => kind === 'regression').map(({ name }) => name);
  const trialPassRate = rate && trialRateFell(rates);
  const stoppedEarly = stoppedBy !== undefined;
  const regressed = cases.length > 0 || checks.length > 0 || trialPassRate || stoppedEarly;
  return regressed ? { cases, checks, trialPassRate, stoppedEarly } : null;
}
