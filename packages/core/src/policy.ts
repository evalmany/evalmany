import { isPlainObject } from './json.js';
import { describeValue } from './text.js';
import type { SetCheck, TrialPolicy, Verdict } from './types.js';

export type ResolvedPolicy = {
  [Field in keyof TrialPolicy]-?: NonNullable<TrialPolicy[Field]>;
};

const DEFAULT_POLICY: ResolvedPolicy = {
  trials: 1,
  verdict: 'all',
  earlyStop: true,
  errorRetries: 0,
};

/**
 * The trial policy fields, each one set. Each field that is missing, `undefined` or
 * `null` takes its default: a spread of the defaults and the fields would let an explicit
 * `undefined` win, and `earlyStop: undefined` would then switch early stop off. The result has
 * these fields only. Throws a `RangeError` for a number or a verdict that is out of range, and a
 * `TypeError` for an `earlyStop` that is not a boolean: an event with it would not match the
 * schema. A message names a field as a definition and the options of `describeEval` have it, at
 * their top level: `trials must be an integer >= 1, got 0`.
 */
export function resolvePolicy(
  policy: TrialPolicy,
  defaults: ResolvedPolicy = DEFAULT_POLICY,
): ResolvedPolicy {
  const trials = policy.trials ?? defaults.trials;
  const verdict = policy.verdict ?? defaults.verdict;
  const earlyStop = policy.earlyStop ?? defaults.earlyStop;
  const errorRetries = policy.errorRetries ?? defaults.errorRetries;
  if (!isCount(trials, 1)) {
    throw new RangeError(`trials must be an integer >= 1, got ${describeValue(trials)}`);
  }
  if (!isCount(errorRetries, 0)) {
    throw new RangeError(
      `errorRetries must be an integer >= 0, got ${describeValue(errorRetries)}`,
    );
  }
  if (typeof earlyStop !== 'boolean') {
    throw new TypeError(`earlyStop must be a boolean, got ${describeValue(earlyStop)}`);
  }
  const resolved: ResolvedPolicy = {
    trials,
    verdict: resolveVerdict(verdict),
    earlyStop,
    errorRetries,
  };
  const required = requiredPasses(resolved);
  if (required > resolved.trials) {
    throw new RangeError(
      `verdict needs ${required} passes, but there are ${resolved.trials} trials`,
    );
  }
  return resolved;
}

/** How many counted trials must pass for the case to pass. */
export function requiredPasses({ trials, verdict }: Pick<ResolvedPolicy, 'trials' | 'verdict'>) {
  if (verdict === 'all') return trials;
  if (verdict === 'majority') return Math.floor(trials / 2) + 1;
  return verdict.atLeast;
}

/**
 * The verdict once no further trial can change it, else undefined.
 * `counted` is the number of pass and fail trials; `error` trials do not count.
 */
export function decide(
  passes: number,
  counted: number,
  policy: ResolvedPolicy,
): 'pass' | 'fail' | undefined {
  const required = requiredPasses(policy);
  if (passes >= required) return 'pass';
  if (passes + (policy.trials - counted) < required) return 'fail';
  return undefined;
}

/** What a check that counts trials says about itself. */
export interface TrialCounting {
  /** Names the check in the refusal under early stop, such as `mean`. */
  readonly words: string;
  /** Whether the check ends in `error`, not `skip` or `fail`, when no trial counted. */
  readonly needsEvidence: boolean;
}

/**
 * Stable key of the `TrialCounting` on the `evaluate` of a check: copied checks and ESM/CommonJS
 * instances share the rule.
 */
export const countsTrials = Symbol.for('evalmany:trial-rate');

/** The `TrialCounting` of a check, or `undefined` when it does not count trials. */
export function trialCounting(check: SetCheck): TrialCounting | undefined {
  const counting: unknown = Object.getOwnPropertyDescriptor(check.evaluate, countsTrials)?.value;
  return typeof counting === 'object' && counting !== null
    ? (counting as TrialCounting)
    : undefined;
}

/**
 * Refuses a check that counts trials (a trial rate, a mean score) under early stop with more than
 * one trial. A case stops once its verdict is decided, so the pooled trials weight each case by the
 * trials it ran and are biased.
 */
export function requireFixedTrials(
  checks: readonly SetCheck[] | null | undefined,
  { trials, earlyStop }: ResolvedPolicy,
): void {
  if (!(earlyStop && trials > 1)) return;
  for (const [index, check] of (checks ?? []).entries()) {
    const counting = trialCounting(check);
    if (counting !== undefined) {
      throw new RangeError(
        `checks[${index}] ${describeValue(check.name)}: ${counting.words} needs fixed trials, so earlyStop must be false when trials is above 1; got earlyStop true and trials ${trials}`,
      );
    }
  }
}

function isCount(value: number, min: number): boolean {
  return Number.isInteger(value) && value >= min;
}

function resolveVerdict(value: unknown): Verdict {
  if (value === 'all' || value === 'majority') return value;
  const record = isPlainObject(value) ? value : undefined;
  const atLeast = record?.['atLeast'];
  if (typeof atLeast !== 'number') {
    throw new RangeError(
      `verdict must be 'all', 'majority' or { atLeast: n }, got ${describeValue(record ? { atLeast } : value)}`,
    );
  }
  if (!isCount(atLeast, 1)) {
    throw new RangeError(`verdict.atLeast must be an integer >= 1, got ${describeValue(atLeast)}`);
  }
  return { atLeast };
}
