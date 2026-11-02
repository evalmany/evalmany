import type { TrialPolicy, Verdict } from './types.js';
import { describeValue, isPlainObject } from './util.js';

export type ResolvedPolicy = Required<TrialPolicy>;

const DEFAULT_POLICY: ResolvedPolicy = {
  attempts: 1,
  verdict: 'all',
  earlyStop: true,
  errorRetries: 0,
};

/**
 * The four fields of the trial policy, each one set. Each field that is missing, `undefined` or
 * `null` takes its default: a spread of the defaults and the fields would let an explicit
 * `undefined` win, and `earlyStop: undefined` would then switch early stop off. The result has the
 * four fields only. Throws a `RangeError` for a number or a verdict that is out of range, and a
 * `TypeError` for an `earlyStop` that is not a boolean: an event with it would not match the
 * schema. A message names a field as a definition and the options of `describeEval` have it, at
 * their top level: `attempts must be an integer >= 1, got 0`.
 */
export function resolvePolicy(
  policy: {
    [Field in keyof TrialPolicy]?: TrialPolicy[Field] | undefined;
  },
): ResolvedPolicy {
  const attempts = policy.attempts ?? DEFAULT_POLICY.attempts;
  const verdict = policy.verdict ?? DEFAULT_POLICY.verdict;
  const earlyStop = policy.earlyStop ?? DEFAULT_POLICY.earlyStop;
  const errorRetries = policy.errorRetries ?? DEFAULT_POLICY.errorRetries;
  if (!isCount(attempts, 1)) {
    throw new RangeError(`attempts must be an integer >= 1, got ${describeValue(attempts)}`);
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
    attempts,
    verdict: typeof verdict === 'object' ? { atLeast: verdict.atLeast } : verdict,
    earlyStop,
    errorRetries,
  };
  const required = requiredPasses(resolved);
  if (required > attempts) {
    throw new RangeError(`verdict needs ${required} passes, but there are ${attempts} attempts`);
  }
  return resolved;
}

/** How many counted trials must pass for the case to pass. */
export function requiredPasses({
  attempts,
  verdict,
}: Pick<ResolvedPolicy, 'attempts' | 'verdict'>) {
  if (verdict === 'all') return attempts;
  if (verdict === 'majority') return Math.floor(attempts / 2) + 1;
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
  if (passes + (policy.attempts - counted) < required) return 'fail';
  return undefined;
}

function isCount(value: number, min: number): boolean {
  return Number.isInteger(value) && value >= min;
}

/** The kinds of verdict. `resolvePolicy` checks the number of passes of `{ atLeast }` after this. */
function isVerdict(value: unknown): value is Verdict {
  return (
    value === 'all' ||
    value === 'majority' ||
    (isPlainObject(value) && typeof value.atLeast === 'number')
  );
}
