import { misuse } from './brands.js';
import { failureReason, isFailure, isMisuse, toErrorInfo } from './errors.js';
import { trialRateChecks } from './policy.js';
import { parseScore } from './score.js';
import { passRates, type Rate, rateDifference, wilson } from './stats.js';
import { describeValue, percent } from './text.js';
import type { CasePredicate, CaseResult, CheckResult, EvalCase, SetCheck } from './types.js';
import {
  optionNames,
  plainResult,
  rejectUnknownKeys,
  requirePlainFunction,
  requireText,
} from './validate.js';

export const INCOMPLETE_TRIALS = Symbol('incomplete trials');
const COVERED_SKIPS = Symbol.for('trialkit:covered-skips');

type TrialSample = Readonly<{ observed: number; requested: number }>;

export function incompleteTrialReason(check: CheckResult): string | undefined {
  const sample = Object.getOwnPropertyDescriptor(check, INCOMPLETE_TRIALS)?.value as
    | TrialSample
    | undefined;
  return sample === undefined ? undefined : trialSampleReason(sample);
}

function trialSampleReason({ observed, requested }: TrialSample): string {
  return `partial: ${observed} of ${requested} trials ran`;
}

/** Selects the cases that have the tag. */
export function tag(name: string): CasePredicate {
  return (evalCase) => evalCase.tags?.includes(name) ?? false;
}

export interface RateOptions {
  name: string;
  where?: CasePredicate | undefined;
  /**
   * Rate of passing cases (default), or of passing trials over all counted trials. `'trials'` needs
   * fixed trials: a run that stops early with more than one trial refuses the check.
   */
  over?: 'cases' | 'trials' | undefined;
}

const RATE_OPTIONS = optionNames<RateOptions>({ name: true, where: true, over: true });

/**
 * A pass-rate check: `rate({ name, where: tag('x') }).atLeast(0.95)` for an absolute bar, or
 * `.notWorseThan({ passes: 222, n: 240 })` against the counts of a baseline run. Throws a
 * `TypeError` for an unknown option and a `RangeError` when `over` is not `'cases'` or `'trials'`,
 * `atLeast` throws one when the threshold is not a number from 0 to 1, and `notWorseThan` when
 * the baseline is not whole numbers `0 <= passes <= n` with `n >= 1`.
 * `notWorseThan` fails when the upper bound of the 95% Newcombe interval for the rate change is
 * below zero. This check assumes independent observations. The CLI uses a paired case-mean
 * interval instead.
 */
export function rate(options: RateOptions): {
  atLeast(threshold: number): SetCheck;
  notWorseThan(baseline: Rate): SetCheck;
} {
  rejectUnknownKeys('rate', options, RATE_OPTIONS);
  const { name, where, over = 'cases' } = options;
  requireText('rate: name', name);
  if (where !== undefined) requirePlainFunction('rate: where', where);
  if (over !== 'cases' && over !== 'trials') {
    throw new RangeError(
      `rate ${describeValue(name)}: over must be 'cases' or 'trials', got ${describeValue(over)}`,
    );
  }
  const check = (evaluate: SetCheck['evaluate']): SetCheck => {
    const made: SetCheck = { name, ...(where && { where }), evaluate };
    if (over === 'trials') Object.defineProperty(evaluate, trialRateChecks, { value: true });
    return made;
  };
  return {
    atLeast(threshold) {
      // `typeof` first: a string such as '1' passes the comparisons, because JavaScript converts it.
      if (!(typeof threshold === 'number' && threshold >= 0 && threshold <= 1)) {
        throw new RangeError(
          `rate ${describeValue(name)}: threshold must be from 0 to 1, got ${describeValue(threshold)}`,
        );
      }
      return check((results) => {
        const { passes, n } = passRates(results)[over];
        const value = passes / n;
        const { low, high } = wilson(passes, n);
        return {
          value,
          pass: value >= threshold,
          reason: `${passes}/${n} ${over} passed (${percent(value)}, 95% CI ${percent(low)}–${percent(high)}); needs ≥ ${percent(threshold)}`,
          data: { passes, n, low, high, threshold },
        };
      });
    },
    notWorseThan(baseline) {
      const before = baselineOf(name, baseline);
      return check((results) => {
        const { passes, n } = passRates(results)[over];
        const value = passes / n;
        const { difference, low, high } = rateDifference({ passes, n }, before);
        return {
          value,
          pass: high >= 0,
          reason: `${passes}/${n} ${over} passed (${percent(value)}); baseline ${before.passes}/${before.n} (${percent(before.passes / before.n)}); change 95% CI ${percent(low)} to ${percent(high)}; fails when the whole interval is below 0`,
          data: { passes, n, baseline: before, change: { difference, low, high } },
        };
      });
    },
  };
}

/** The counts of a baseline, each read once. Throws a `RangeError` unless they are a rate with n >= 1. */
function baselineOf(name: string, baseline: unknown): Rate {
  const { passes, n } = (typeof baseline === 'object' && baseline !== null ? baseline : {}) as {
    passes?: unknown;
    n?: unknown;
  };
  if (
    typeof passes === 'number' &&
    typeof n === 'number' &&
    Number.isInteger(passes) &&
    Number.isInteger(n) &&
    passes >= 0 &&
    passes <= n &&
    n >= 1
  ) {
    return { passes, n };
  }
  throw new RangeError(
    `rate ${describeValue(name)}: baseline must be { passes, n } with integers 0 <= passes <= n and n >= 1, got ${describeValue(baseline)}`,
  );
}

/**
 * Runs one check over the cases it covers. A check never passes or fails over a subset: when a
 * covered case did not run in this process, the outcome is `skip` (or `fail` with `partialChecks`).
 * A `where` that throws, and an `evaluate` that throws a value about infrastructure, end the check
 * in `error` (`the check threw: <message>`). Any other value that `evaluate` throws is a `fail`, with
 * the message of the value as the reason (`isFailure`).
 */
export function evaluateCheck(
  check: SetCheck,
  cases: readonly EvalCase<unknown, unknown>[],
  results: ReadonlyMap<string, CaseResult>,
  partialChecks: 'skip' | 'fail',
  trials: number,
): CheckResult {
  try {
    return { name: check.name, ...decideCheck(check, cases, results, partialChecks, trials) };
  } catch (error) {
    return {
      name: check.name,
      outcome: 'error',
      reason: `the check threw: ${toErrorInfo(error).message}`,
      errorClass: isMisuse(error) ? 'misuse' : 'infrastructure',
    };
  }
}

function decideCheck(
  check: SetCheck,
  cases: readonly EvalCase<unknown, unknown>[],
  results: ReadonlyMap<string, CaseResult>,
  partialChecks: 'skip' | 'fail',
  trials: number,
): Omit<CheckResult, 'name'> {
  // Cases marked `skip` in the dataset are left out by design, so they never make a check partial.
  // A mark that is `null` is not given.
  let covered: readonly EvalCase<unknown, unknown>[];
  try {
    covered = cases.filter(
      (c) =>
        c.skip == null &&
        (check.where === undefined ||
          Boolean(plainResult(`check "${check.name}".where`, check.where(c)))),
    );
  } catch (error) {
    return {
      outcome: 'error',
      errorClass: 'misuse',
      reason: `the check threw: ${toErrorInfo(error).message}`,
    };
  }
  if (covered.length === 0)
    return { outcome: 'error', errorClass: 'misuse', reason: 'no cases match' };

  const ran = covered.flatMap((c) => {
    const result = results.get(c.id);
    return result && result.outcome !== 'skip' ? [result] : [];
  });
  const casePartial = ran.length < covered.length;
  if (!casePartial) {
    const errored = ran.filter((r) => r.outcome === 'error').length;
    if (errored > 0)
      return { outcome: 'error', reason: `${errored} of ${ran.length} cases errored` };
  }

  const counted = ran.filter((r) => r.outcome === 'pass' || r.outcome === 'fail');
  const sample = incompleteTrialSample(check, counted, trials);
  if (casePartial) {
    const skipped = covered.flatMap((row) =>
      results.get(row.id)?.outcome === 'skip' ? [row.id] : [],
    );
    return Object.assign(
      {
        outcome: partialChecks,
        reason: `partial: ${ran.length} of ${covered.length} cases ran`,
      },
      { [COVERED_SKIPS]: skipped, ...(sample && { [INCOMPLETE_TRIALS]: sample }) },
    );
  }

  if (counted.length === 0)
    return { outcome: 'skip', reason: 'every covered case is xfail or xpass' };
  if (sample !== undefined) {
    return Object.assign(
      { outcome: partialChecks, reason: trialSampleReason(sample), data: sample },
      { [INCOMPLETE_TRIALS]: sample },
    );
  }

  let result: unknown;
  try {
    result = plainResult(
      `check "${check.name}".evaluate`,
      check.evaluate(counted),
      'return a plain ScoreValue from a synchronous check',
    );
  } catch (error) {
    if (!isFailure(error)) throw error;
    return { outcome: 'fail', reason: failureReason(error) };
  }
  return checkResult(check, result);
}

function incompleteTrialSample(
  check: SetCheck,
  counted: readonly CaseResult[],
  trials: number,
): TrialSample | undefined {
  if (Object.getOwnPropertyDescriptor(check.evaluate, trialRateChecks)?.value !== true)
    return undefined;
  const requested = counted.length * trials;
  if (!Number.isFinite(requested)) {
    throw misuse(
      new RangeError(
        `trial-rate requested count for ${counted.length} cases with trials ${describeValue(trials)} exceeds the finite-double range; use fewer cases or trials`,
      ),
    );
  }
  if (counted.some((row) => row.passes + row.failures < trials)) {
    const observed = counted.reduce((n, row) => n + row.passes + row.failures, 0);
    return Object.freeze({ observed, requested });
  }
  return undefined;
}

/**
 * The cases that skipped while they ran (`ctx.skip`, `filter`, the token budget), when a set check
 * skipped as partial, and how many cases without a skip mark have a result. Such a run checked a
 * part of its cases: it is not `ok`, and the `close()` of an adapter says why. A case with a skip
 * mark is left out by design, and a case with no result did not start: a name filter, `it.skip` or
 * `it.only` chose that. `undefined` when no check is partial, or when no such case skipped.
 */
export function skippedWhileRunning<C extends Pick<CaseResult, 'caseId' | 'outcome'>>(
  cases: readonly C[],
  checks: readonly Pick<CheckResult, 'outcome' | 'reason'>[],
  dataset: readonly Pick<EvalCase<unknown, unknown>, 'id' | 'skip'>[],
): { skipped: C[]; counted: number } | undefined {
  const ids = new Set<string>();
  let unscopedPartial = false;
  for (const check of checks) {
    if (check.outcome !== 'skip' || !check.reason?.startsWith('partial:')) continue;
    const covered = Object.getOwnPropertyDescriptor(check, COVERED_SKIPS)?.value as
      | readonly string[]
      | undefined;
    // Public check results retain the partial marker even without core's coverage bookkeeping.
    if (covered === undefined) {
      if (Object.hasOwn(check, INCOMPLETE_TRIALS)) continue;
      unscopedPartial = true;
      break;
    }
    for (const id of covered) ids.add(id);
  }
  if (!unscopedPartial && ids.size === 0) return undefined;
  const marked = new Set(dataset.flatMap(({ id, skip }) => (skip == null ? [] : [id])));
  const counted = cases.filter(({ caseId }) => !marked.has(caseId));
  const skipped = counted.filter(
    ({ caseId, outcome }) => outcome === 'skip' && (unscopedPartial || ids.has(caseId)),
  );
  return skipped.length === 0 ? undefined : { skipped, counted: counted.length };
}

/**
 * The outcome of a check from what `evaluate` returned. A result that is not a valid score ends in
 * `error`, and the reason names the check. The result keeps only `value`, `reason` and `data`.
 */
function checkResult(check: SetCheck, result: unknown): Omit<CheckResult, 'name'> {
  const parsed = parseScore(result, 'finite');
  if ('problem' in parsed) {
    return {
      outcome: 'error',
      errorClass: 'misuse',
      reason: `check "${check.name}" returned ${parsed.problem}`,
    };
  }
  const { pass, ...score } = parsed.score;
  return { outcome: pass ? 'pass' : 'fail', ...score };
}
