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
 * The policy with every field set. Each field that is missing, `undefined` or `null` takes its
 * default: a spread of the defaults and the policy would let an explicit `undefined` win, and
 * `earlyStop: undefined` would then switch early stop off. The result has the four fields only.
 */
export function resolvePolicy(policy: TrialPolicy | undefined): ResolvedPolicy {
  const attempts = policy?.attempts ?? DEFAULT_POLICY.attempts;
  const verdict = policy?.verdict ?? DEFAULT_POLICY.verdict;
  const earlyStop = policy?.earlyStop ?? DEFAULT_POLICY.earlyStop;
  const errorRetries = policy?.errorRetries ?? DEFAULT_POLICY.errorRetries;
  if (!isCount(attempts, 1)) {
    throw new RangeError(`policy.attempts must be an integer >= 1, got ${describeValue(attempts)}`);
  }
  if (!isCount(errorRetries, 0)) {
    throw new RangeError(
      `policy.errorRetries must be an integer >= 0, got ${describeValue(errorRetries)}`,
    );
  }
  if (!isVerdict(verdict)) {
    throw new RangeError(
      `policy.verdict must be 'all', 'majority' or { atLeast: n }, got ${describeValue(verdict)}`,
    );
  }
  const resolved: ResolvedPolicy = {
    attempts,
    verdict: typeof verdict === 'object' ? { atLeast: verdict.atLeast } : verdict,
    earlyStop,
    errorRetries,
  };
  const required = requiredPasses(resolved);
  if (!isCount(required, 1) || required > attempts) {
    throw new RangeError(
      `policy.verdict needs ${required} passes, but there are ${attempts} attempts`,
    );
  }
  return resolved;
}

/** How many counted trials must pass for the case to pass. */
export function requiredPasses({ attempts, verdict }: Pick<TrialPolicy, 'attempts' | 'verdict'>) {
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

/** The kinds of verdict. The number of passes of `{ atLeast }` is checked against the attempts later. */
function isVerdict(value: unknown): value is Verdict {
  return (
    value === 'all' ||
    value === 'majority' ||
    (isPlainObject(value) && typeof value.atLeast === 'number')
  );
}
