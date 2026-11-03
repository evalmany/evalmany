import type { TrialPolicy, Verdict } from './types.js';
import { describeValue, isPlainObject } from './util.js';

export type ResolvedPolicy = Required<TrialPolicy>;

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
  policy: {
    [Field in keyof TrialPolicy]?: TrialPolicy[Field] | undefined;
  },
): ResolvedPolicy {
  const trials = policy.trials ?? DEFAULT_POLICY.trials;
  const verdict = policy.verdict ?? DEFAULT_POLICY.verdict;
  const earlyStop = policy.earlyStop ?? DEFAULT_POLICY.earlyStop;
  const errorRetries = policy.errorRetries ?? DEFAULT_POLICY.errorRetries;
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
  if (!isVerdict(verdict)) {
    throw new RangeError(
      `verdict must be 'all', 'majority' or { atLeast: n }, got ${describeValue(verdict)}`,
    );
  }
  if (typeof verdict === 'object' && !isCount(verdict.atLeast, 1)) {
    throw new RangeError(
      `verdict.atLeast must be an integer >= 1, got ${describeValue(verdict.atLeast)}`,
    );
  }
  const resolved: ResolvedPolicy = {
    trials,
    verdict: typeof verdict === 'object' ? { atLeast: verdict.atLeast } : verdict,
    earlyStop,
    errorRetries,
  };
  const required = requiredPasses(resolved);
  if (required > trials) {
    throw new RangeError(`verdict needs ${required} passes, but there are ${trials} trials`);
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

function isCount(value: number, min: number): boolean {
  return Number.isInteger(value) && value >= min;
}

/** The shared case limit of `runEval` and definition suites. */
export function resolveConcurrency(value: number | undefined): number {
  const concurrency = value ?? 1;
  if (
    !(Number.isInteger(concurrency) || concurrency === Number.POSITIVE_INFINITY) ||
    concurrency < 1
  ) {
    throw new RangeError(
      `concurrency must be an integer >= 1 or Infinity, got ${describeValue(concurrency)}`,
    );
  }
  return concurrency;
}

/** The kinds of verdict. `resolvePolicy` checks the number of passes of `{ atLeast }` after this. */
function isVerdict(value: unknown): value is Verdict {
  if (value === 'all' || value === 'majority') return true;
  if (!isPlainObject(value)) return false;
  const { atLeast } = value;
  return typeof atLeast === 'number';
}
