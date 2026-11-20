// Equal parts for strata. The plan says "take the first n of each stratum": the same n for each
// stratum of a label, and the same n for each label. A stratum is part of the label that
// `selectBalanced` balances (`sufficient|2-hop`), so the groups of a split are chosen for each
// stratum of each label, and a small split still gets all of them. The strata of `selectBalanced`
// itself follow what the pool can give, and need a pool larger than the split.
import { describeValue } from '@trialkit/core/util';

/** The `stratum` of a candidate whose strata are in its label. */
export const NO_STRATUM = 'all';

/** The label of a candidate with a stratum. */
export const inStratum = (label: string, stratum: string): string => `${label}|${stratum}`;

/** `total` items in equal parts for each of `strata`: the first strata take what is left over. */
export function evenly(total: number, strata: readonly string[]): Record<string, number> {
  if (!(Number.isInteger(total) && total >= 0) || strata.length === 0) {
    throw new RangeError(
      `evenly: needs a total of at least 0 and some strata, got ${describeValue(total)} and ${describeValue(strata)}`,
    );
  }
  const base = Math.floor(total / strata.length);
  const extra = total % strata.length;
  return Object.fromEntries(
    strata.map((stratum, index) => [stratum, base + (index < extra ? 1 : 0)]),
  );
}

/**
 * `perLabel` for labels with strata: each label gets its total in equal parts over the strata, and
 * the same part for the same stratum in every label, so that a stratum never carries a label.
 */
export function perStratum(
  totals: Readonly<Record<string, number>>,
  strata: readonly string[],
): Record<string, number> {
  const parts = Object.values(totals).map((total) => evenly(total, strata));
  return Object.fromEntries(
    Object.keys(totals).flatMap((label, at) =>
      strata.map((stratum) => [inStratum(label, stratum), parts[at]?.[stratum] ?? 0]),
    ),
  );
}
