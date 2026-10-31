import type { TrialPolicy } from './types.js';

export type ResolvedPolicy = Required<TrialPolicy>;

export const DEFAULT_POLICY: ResolvedPolicy = {
  attempts: 1,
  verdict: 'all',
  earlyStop: true,
  errorRetries: 0,
};

export function resolvePolicy(policy: TrialPolicy | undefined): ResolvedPolicy {
  const resolved = { ...DEFAULT_POLICY, ...policy };
  if (!isCount(resolved.attempts, 1)) {
    throw new RangeError(`policy.attempts must be an integer >= 1, got ${resolved.attempts}`);
  }
  if (!isCount(resolved.errorRetries, 0)) {
    throw new RangeError(
      `policy.errorRetries must be an integer >= 0, got ${resolved.errorRetries}`,
    );
  }
  const required = requiredPasses(resolved);
  if (!isCount(required, 1) || required > resolved.attempts) {
    throw new RangeError(
      `policy.verdict needs ${required} passes, but there are ${resolved.attempts} attempts`,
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
