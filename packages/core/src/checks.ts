import { wilson } from './stats.js';
import type { CasePredicate, CaseResult, CheckResult, EvalCase, SetCheck } from './types.js';

/** Selects the cases that have the tag. */
export function tag(name: string): CasePredicate {
  return (evalCase) => evalCase.tags?.includes(name) ?? false;
}

export interface RateOptions {
  name: string;
  where?: CasePredicate;
  /** Rate of passing cases (default), or of passing trials over all counted trials. */
  over?: 'cases' | 'trials';
}

/** A pass-rate check: `rate({ name, where: tag('x') }).atLeast(0.95)`. */
export function rate({ name, where, over = 'cases' }: RateOptions): {
  atLeast(threshold: number): SetCheck;
} {
  return {
    atLeast(threshold) {
      if (!(threshold >= 0 && threshold <= 1)) {
        throw new RangeError(`rate "${name}": threshold must be from 0 to 1, got ${threshold}`);
      }
      return {
        name,
        ...(where && { where }),
        evaluate(results) {
          const passes = sum(results, (r) =>
            over === 'cases' ? Number(r.outcome === 'pass') : r.passes,
          );
          const n = over === 'cases' ? results.length : sum(results, (r) => r.passes + r.failures);
          const value = passes / n;
          const { low, high } = wilson(passes, n);
          return {
            value,
            pass: value >= threshold,
            reason: `${passes}/${n} ${over} passed (${percent(value)}, 95% CI ${percent(low)}–${percent(high)}); needs ≥ ${percent(threshold)}`,
            data: { passes, n, low, high, threshold },
          };
        },
      };
    },
  };
}

/**
 * Runs one check over the cases it covers. A check never passes or fails over a subset: when a
 * covered case did not run in this process, the outcome is `skip` (or `fail` with `partialChecks`).
 */
export function evaluateCheck(
  check: SetCheck,
  cases: readonly EvalCase<unknown, unknown>[],
  results: ReadonlyMap<string, CaseResult>,
  partialChecks: 'skip' | 'fail',
): CheckResult {
  const covered = check.where ? cases.filter(check.where) : cases;
  if (covered.length === 0) return { name: check.name, outcome: 'error', reason: 'no cases match' };

  const ran = covered.flatMap((c) => {
    const result = results.get(c.id);
    return result && result.outcome !== 'skip' ? [result] : [];
  });
  if (ran.length < covered.length) {
    const reason = `partial: ${ran.length} of ${covered.length} cases ran`;
    return { name: check.name, outcome: partialChecks, reason };
  }

  const errored = ran.filter((r) => r.outcome === 'error').length;
  if (errored > 0) {
    return {
      name: check.name,
      outcome: 'error',
      reason: `${errored} of ${ran.length} cases errored`,
    };
  }

  const counted = ran.filter((r) => r.outcome === 'pass' || r.outcome === 'fail');
  if (counted.length === 0) {
    return { name: check.name, outcome: 'skip', reason: 'every covered case is marked xfail' };
  }

  try {
    const { pass, ...rest } = check.evaluate(counted);
    return { name: check.name, outcome: pass ? 'pass' : 'fail', ...rest };
  } catch (error) {
    return { name: check.name, outcome: 'error', reason: String(error) };
  }
}

function sum<T>(items: readonly T[], value: (item: T) => number): number {
  return items.reduce((total, item) => total + value(item), 0);
}

function percent(fraction: number): string {
  return `${(fraction * 100).toFixed(1)}%`;
}
