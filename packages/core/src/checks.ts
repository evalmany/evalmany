import { misuse } from './brands.js';
import { failureReason, isFailure, isMisuse, toErrorInfo } from './errors.js';
import { countsTrials, type TrialCounting, trialCounting } from './policy.js';
import { parseScore } from './score.js';
import { passRates, type Rate, rateDifference, wilson } from './stats.js';
import { describeValue, percent } from './text.js';
import type {
  CasePredicate,
  CaseResult,
  CheckResult,
  EvalCase,
  ScoreValue,
  SetCheck,
} from './types.js';
import {
  optionNames,
  plainResult,
  rejectUnknownKeys,
  requirePlainFunction,
  requireText,
} from './validate.js';

type TrialSample = Readonly<{ observed: number; requested: number }>;

type IncompleteTrial = TrialSample & { readonly name: string };

/** Coverage facts merged from checks that skipped over incomplete evidence. */
export interface CheckCoverage {
  skippedIds: Set<string>;
  trials: IncompleteTrial[];
}

export interface CloseCoverage {
  skipped: readonly Pick<CaseResult, 'caseId' | 'reason'>[];
  counted: number;
  trials: readonly IncompleteTrial[];
}

export function trialSampleReason({ observed, requested }: TrialSample): string {
  return `partial: ${observed} of ${requested} trials ran`;
}

/** Selects the cases that have the tag. */
export function tag(name: string): CasePredicate {
  return (evalCase) => evalCase.tags?.includes(name) ?? false;
}

/** Options of `rate`. */
export interface RateOptions {
  /** A non-empty check name, unique in the eval. */
  name: string;
  /**
   * The cases the check covers. Default: every case without a `skip` mark. A case that skips at
   * run time (`ctx.skip()`, `filter`) can make the check partial.
   */
  where?: CasePredicate | undefined;
  /**
   * Rate of passing cases (default), or of passing trials over all counted trials. `'trials'` needs
   * fixed trials: a run that stops early with more than one trial refuses the check.
   */
  over?: 'cases' | 'trials' | undefined;
}

const RATE_OPTIONS = optionNames<RateOptions>({ name: true, where: true, over: true });

/** A set check from its `evaluate`. A check that counts trials carries its `TrialCounting`. */
function setCheck(
  name: string,
  where: CasePredicate | undefined,
  evaluate: SetCheck['evaluate'],
  counting?: TrialCounting,
): SetCheck {
  if (counting !== undefined) Object.defineProperty(evaluate, countsTrials, { value: counting });
  return { name, ...(where && { where }), evaluate };
}

/** A mean that differs from its threshold by no more than this passes: summing rounds. */
const MEAN_TOLERANCE = 1e-12;

function noTrialToAverage(name: string): string {
  return `mean ${describeValue(name)}: no counted trial to average`;
}

function requireThreshold(kind: string, name: string, threshold: unknown): void {
  // `typeof` first: a string such as '1' passes the comparisons, because JavaScript converts it.
  if (!(typeof threshold === 'number' && threshold >= 0 && threshold <= 1)) {
    throw new RangeError(
      `${kind} ${describeValue(name)}: threshold must be from 0 to 1, got ${describeValue(threshold)}`,
    );
  }
}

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
  const check = (evaluate: SetCheck['evaluate']): SetCheck =>
    setCheck(
      name,
      where,
      evaluate,
      over === 'trials' ? { words: "over 'trials'", needsEvidence: false } : undefined,
    );
  return {
    atLeast(threshold) {
      requireThreshold('rate', name, threshold);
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

/** Options of `mean`. */
export interface MeanOptions {
  /** A non-empty check name, unique in the eval. */
  name: string;
  /** The name of the scorer whose `value` the check averages. */
  scorer: string;
  /**
   * The cases the check covers. Default: every case without a `skip` mark. A case that skips at
   * run time (`ctx.skip()`, `filter`) can make the check partial.
   */
  where?: CasePredicate | undefined;
}

const MEAN_OPTIONS = optionNames<MeanOptions>({ name: true, scorer: true, where: true });

/**
 * A check on the mean score of one scorer: `mean({ name, scorer: 'quality' }).atLeast(0.8)`. It
 * averages the `value` of that scorer over the pass and fail trials of the covered cases. Like a
 * trial rate, it needs fixed trials. It ends in `error` when a counted trial has no score from the
 * scorer, for example after a wrong scorer name. Throws a `TypeError` for an unknown option and
 * `atLeast` throws a `RangeError` unless the threshold is a number from 0 to 1.
 */
export function mean(options: MeanOptions): { atLeast(threshold: number): SetCheck } {
  rejectUnknownKeys('mean', options, MEAN_OPTIONS);
  const { name, scorer, where } = options;
  requireText('mean: name', name);
  requireText('mean: scorer', scorer);
  if (where !== undefined) requirePlainFunction('mean: where', where);
  return {
    atLeast(threshold) {
      requireThreshold('mean', name, threshold);
      return setCheck(
        name,
        where,
        (results): ScoreValue => {
          const average = meanScore(name, scorer, results);
          return {
            value: average.mean,
            pass: average.mean >= threshold - MEAN_TOLERANCE,
            reason: `mean ${scorer} ${percent(average.mean)} (n=${average.n}); needs ≥ ${percent(threshold)}`,
            data: { ...average, threshold },
          };
        },
        { words: 'mean', needsEvidence: true },
      );
    },
  };
}

/**
 * The mean of the scores of one scorer over the pass and fail trials of the results. Throws a
 * misuse error when there is no such trial, or when a trial has no score from the scorer.
 */
function meanScore(
  name: string,
  scorer: string,
  results: readonly CaseResult[],
): { mean: number; n: number } {
  let sum = 0;
  let n = 0;
  let trials = 0;
  let unscored = 0;
  for (const { trials: ran } of results) {
    for (const trial of ran) {
      if (trial.outcome === 'error') continue;
      trials++;
      const scores = trial.scores.filter((score) => score.name === scorer);
      if (scores.length === 0) unscored++;
      for (const { value } of scores) {
        sum += value;
        n++;
      }
    }
  }
  if (trials === 0) throw misuse(new Error(noTrialToAverage(name)));
  if (unscored > 0) {
    throw misuse(
      new Error(
        `mean ${describeValue(name)}: ${unscored} of ${trials} counted trials have no score from scorer ${describeValue(scorer)}; check the scorer name and that every trial ran the scorer`,
      ),
    );
  }
  return { mean: sum / n, n };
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
  coverage: CheckCoverage,
): CheckResult {
  try {
    return {
      name: check.name,
      ...decideCheck(check, cases, results, partialChecks, trials, coverage),
    };
  } catch (error) {
    return {
      name: check.name,
      outcome: 'error',
      reason: `the check threw: ${toErrorInfo(error).message}`,
      errorClass: isMisuse(error) ? 'misuse' : 'infrastructure',
    };
  }
}

function checkCases(
  check: SetCheck,
  cases: readonly EvalCase<unknown, unknown>[],
  results: ReadonlyMap<string, CaseResult>,
  partialChecks: 'skip' | 'fail',
  trials: number,
) {
  const counted: CaseResult[] = [];
  const skipped: string[] | undefined = partialChecks === 'skip' ? [] : undefined;
  let covered = 0;
  let ran = 0;
  let errored = 0;
  let observed = 0;
  let short = false;
  try {
    const { where, name } = check;
    const path = `check "${name}".where`;
    for (const row of cases) {
      if (row.skip != null || (where !== undefined && !plainResult(path, where.call(check, row)))) {
        continue;
      }
      covered++;
      const result = results.get(row.id);
      if (result === undefined) continue;
      switch (result.outcome) {
        case 'skip':
          skipped?.push(row.id);
          continue;
        case 'error':
          errored++;
          break;
        case 'pass':
        case 'fail':
          counted.push(result);
          observed = observed + result.passes + result.failures;
          short ||= result.passes + result.failures < trials;
          break;
        case 'xfail':
        case 'xpass':
          break;
      }
      ran++;
    }
  } catch (error) {
    return { error };
  }
  return { counted, skipped, covered, ran, errored, observed, short };
}

/**
 * The `error` of a check with nothing to evaluate: every covered case errored, or a check that
 * needs evidence has no counted trial. Such a check never ends in `skip` or a partial outcome.
 */
function noEvidence(
  check: SetCheck,
  counted: number,
  covered: number,
  ran: number,
  errored: number,
): Omit<CheckResult, 'name'> | undefined {
  if (ran === covered && errored > 0) {
    return { outcome: 'error', reason: `${errored} of ${ran} cases errored` };
  }
  if (counted === 0 && trialCounting(check)?.needsEvidence) {
    return { outcome: 'error', errorClass: 'misuse', reason: noTrialToAverage(check.name) };
  }
  return undefined;
}

function decideCheck(
  check: SetCheck,
  cases: readonly EvalCase<unknown, unknown>[],
  results: ReadonlyMap<string, CaseResult>,
  partialChecks: 'skip' | 'fail',
  trials: number,
  coverage: CheckCoverage,
): Omit<CheckResult, 'name'> {
  const slice = checkCases(check, cases, results, partialChecks, trials);
  if ('error' in slice) {
    return {
      outcome: 'error',
      errorClass: 'misuse',
      reason: `the check threw: ${toErrorInfo(slice.error).message}`,
    };
  }
  const { counted, skipped, covered, ran, errored, observed, short } = slice;
  if (covered === 0) return { outcome: 'error', errorClass: 'misuse', reason: 'no cases match' };
  const withoutEvidence = noEvidence(check, counted.length, covered, ran, errored);
  if (withoutEvidence !== undefined) return withoutEvidence;
  const sample = trialSample(check, counted.length, trials, observed, short);
  if (sample !== undefined && partialChecks === 'skip') {
    coverage.trials.push({ name: check.name, ...sample });
  }
  if (ran < covered) {
    if (skipped !== undefined) for (const id of skipped) coverage.skippedIds.add(id);
    return { outcome: partialChecks, reason: `partial: ${ran} of ${covered} cases ran` };
  }
  if (counted.length === 0) {
    return { outcome: 'skip', reason: 'every covered case is xfail or xpass' };
  }
  if (sample !== undefined) {
    return { outcome: partialChecks, reason: trialSampleReason(sample), data: sample };
  }
  return evaluateSample(check, counted);
}

function evaluateSample(
  check: SetCheck,
  counted: readonly CaseResult[],
): Omit<CheckResult, 'name'> {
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

function trialSample(
  check: SetCheck,
  counted: number,
  trials: number,
  observed: number,
  short: boolean,
): TrialSample | undefined {
  if (trialCounting(check) === undefined) return undefined;
  const requested = counted * trials;
  if (!Number.isFinite(requested)) {
    throw misuse(
      new RangeError(
        `trial-rate requested count for ${counted} cases with trials ${describeValue(trials)} exceeds the finite-double range; use fewer cases or trials`,
      ),
    );
  }
  return short ? Object.freeze({ observed, requested }) : undefined;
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
