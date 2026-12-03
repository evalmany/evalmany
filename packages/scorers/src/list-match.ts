import type { Scorer, ScoreValue } from '@trialkit/core';
import { optionNames, rejectUnknownKeys } from '@trialkit/core/internal';
import { describeValue, misuseError } from '@trialkit/core/util';
import {
  assertUnit,
  expectedFrom,
  isArrayLength,
  meetsSimilarityThreshold,
  pickOutput,
  similarityHeading,
  sumSimilarities,
} from './common.js';
import { editPoints, editSimilarity, levenshtein, MAX_EDIT_WORK } from './edit-distance.js';

export interface ListMatchOptions<O = unknown, E = unknown> {
  /** Default: `list-match`. */
  name?: string | undefined;
  /** Minimum similarity to pass. Default: 0.8. */
  threshold?: number | undefined;
  /** Normalize by expected length rather than the longer length. Default: false. */
  allowExtra?: boolean | undefined;
  /** Default: code-point edit similarity for strings. */
  similarity?: ((output: unknown, expected: unknown) => number) | undefined;
  /** Default: the task output itself. */
  output?: ((output: O) => readonly unknown[] | undefined) | undefined;
  /** Default: the case reference. A literal list or a picker overrides it. */
  expected?: readonly unknown[] | ((expected: E) => readonly unknown[] | undefined) | undefined;
}

const OPTIONS = optionNames<ListMatchOptions>({
  name: true,
  threshold: true,
  allowExtra: true,
  similarity: true,
  output: true,
  expected: true,
});
const MAX_ITEMS = 200;
const SHOWN = 5;

/** Maximum total similarity over distinct pairs, divided by the selected list length. */
export function listMatch<O = unknown, E = unknown>(
  options: ListMatchOptions<O, E> = {},
): Scorer<unknown, O, E> {
  rejectUnknownKeys('listMatch', options, OPTIONS);
  const {
    name = 'list-match',
    threshold = 0.8,
    allowExtra = false,
    similarity,
    output,
    expected,
  } = options;
  if (typeof name !== 'string' || name.length === 0) {
    throw new TypeError(`listMatch: name must be a non-empty string, got ${describeValue(name)}`);
  }
  assertUnit(name, 'threshold', threshold);
  if (typeof allowExtra !== 'boolean') {
    throw new TypeError(`${name}: allowExtra must be a boolean, got ${describeValue(allowExtra)}`);
  }
  for (const [option, value] of [
    ['similarity', similarity],
    ['output', output],
  ] as const) {
    if (value !== undefined && typeof value !== 'function') {
      throw new TypeError(`${name}: ${option} must be a function, got ${describeValue(value)}`);
    }
  }
  const score = (weights: number[][], n: number, m: number) =>
    summarize(weights, n, m, threshold, allowExtra);
  if (similarity !== undefined) {
    const wanted = expectedFrom(name, expected, (value) => listItems(name, 'expected', value));
    return {
      name,
      version: '1',
      score({ evalCase, output: raw, ctx }) {
        const want = wanted(evalCase);
        const actual = listItems(name, 'output', pickOutput(raw, output));
        const weights: number[][] = [];
        for (const [i, item] of actual.entries()) {
          const row: number[] = [];
          for (const [j, reference] of want.entries()) {
            ctx.signal.throwIfAborted();
            const weight = similarity(item, reference);
            if (typeof weight !== 'number' || !(weight >= 0 && weight <= 1)) {
              throw invalidWeight(name, i, j, weight);
            }
            row.push(weight);
          }
          weights.push(row);
        }
        return score(weights, actual.length, want.length);
      },
    };
  }
  const wanted = expectedFrom(name, expected, (value) => listText(name, 'expected', value));
  return {
    name,
    version: '1',
    score({ evalCase, output: raw }) {
      const want = wanted(evalCase);
      const actual = listText(name, 'output', pickOutput(raw, output));
      if (actual.points * want.points > MAX_EDIT_WORK) {
        throw new RangeError(
          `${name}: default similarity exceeds ${MAX_EDIT_WORK} edit cells; shorten the lists or supply similarity`,
        );
      }
      const weights = actual.items.map((a) =>
        want.items.map((b) => editSimilarity(levenshtein(a, b), Math.max(a.length, b.length))),
      );
      return score(weights, actual.items.length, want.items.length);
    },
  };
}

function invalidWeight(name: string, i: number, j: number, weight: unknown): Error {
  const got = typeof weight === 'number' ? `, got ${weight}` : '';
  return misuseError(
    `${name}: similarity(${i}, ${j}) must synchronously return a number from 0 to 1${got}`,
  );
}

function listItems(name: string, label: string, value: unknown): unknown[] {
  if (!Array.isArray(value)) {
    throw new TypeError(`${name}: ${label} must be a list, got ${describeValue(value)}`);
  }
  const length: unknown = value.length;
  if (!isArrayLength(length) || length > MAX_ITEMS) {
    throw new RangeError(
      `${name}: ${label} must have at most ${MAX_ITEMS} items, got length ${describeValue(length)}`,
    );
  }
  const items: unknown[] = [];
  for (let index = 0; index < length; index++) {
    const slot = Object.getOwnPropertyDescriptor(value, index);
    if (!(slot && 'value' in slot)) {
      throw new TypeError(`${name}: ${label} slot ${index} must be a present data item`);
    }
    items.push(slot.value);
  }
  return items;
}

function listText(
  name: string,
  label: string,
  value: unknown,
): { items: string[][]; points: number } {
  let points = 0;
  const items = listItems(name, label, value).map((item, index) => {
    const text = editPoints(name, `${label}[${index}]`, item);
    points += Math.max(1, text.length);
    return text;
  });
  return { items, points };
}

function limited(items: readonly (string | number)[]): string {
  if (items.length === 0) return 'none';
  const more = items.length > SHOWN ? ` (+${items.length - SHOWN} more)` : '';
  return items.slice(0, SHOWN).join(', ') + more;
}

function summarize(
  weights: number[][],
  n: number,
  m: number,
  threshold: number,
  allowExtra: boolean,
): ScoreValue {
  const longer = Math.max(n, m);
  const assignment = weights[0]?.length ? assign(weights, longer) : [];
  const pairs: [number, number, number][] = [];
  const links: string[] = [];
  const unmatchedOutput: number[] = [];
  const matchedExpected = new Uint8Array(m);
  const scores: number[] = [];
  for (let i = 0; i < n; i++) {
    const j = assignment[i] ?? m;
    const weight = weights[i]?.[j] ?? 0;
    if (weight === 0) {
      unmatchedOutput.push(i);
    } else {
      scores.push(weight);
      links.push(`${i}->${j}`);
      if (pairs.length < SHOWN) pairs.push([i, j, weight]);
      matchedExpected[j] = 1;
    }
  }
  const unmatchedExpected: number[] = [];
  for (let j = 0; j < m; j++) {
    if (!matchedExpected[j]) unmatchedExpected.push(j);
  }
  const denominator = allowExtra ? m : longer;
  const value = longer === 0 ? 1 : sumSimilarities(scores) / Math.max(1, denominator);
  const pass = meetsSimilarityThreshold(value, threshold);
  return {
    value,
    pass,
    reason:
      `${similarityHeading(value, threshold, pass)}; matched ${limited(links)}; ` +
      `unmatched output ${limited(unmatchedOutput)}; unmatched expected ${limited(unmatchedExpected)}`,
    data: { pairs },
  };
}

// Express a binary64 weight as an integer in units of 2^-1074. Exact reduced costs keep
// almost equal assignments distinct; converting to 1 - weight would also erase tiny weights.
function negativeCosts(weights: number[][]): bigint[][] {
  const bits = new DataView(new ArrayBuffer(8));
  return weights.map((row) =>
    row.map((weight) => {
      if (weight === 0) return 0n;
      bits.setFloat64(0, weight);
      const raw = bits.getBigUint64(0);
      const exponent = (raw >> 52n) & 0x7ffn;
      const fraction = raw & 0xfffffffffffffn;
      return exponent === 0n ? -fraction : -((fraction | (1n << 52n)) << (exponent - 1n));
    }),
  );
}

// Shortest augmenting path form of Hungarian. Row and column 0 are sentinels;
// the padded positions have cost zero and are omitted from the score.
function assign(weights: number[][], size: number): number[] {
  const costs = negativeCosts(weights);
  const u = new Array<bigint>(size + 1).fill(0n);
  const v = new Array<bigint>(size + 1).fill(0n);
  const owner = new Int32Array(size + 1);
  const parent = new Int32Array(size + 1);
  const slack = new Array<bigint>(size + 1);
  const used = new Uint8Array(size + 1);
  // Greater than every possible slack with weights <= 2^1074 and size <= 200.
  const unseen = 1n << 1100n;

  function updatePotentials(delta: bigint): void {
    for (let j = 0; j <= size; j++) {
      if (used[j]) {
        const row = owner[j] ?? 0;
        u[row] = (u[row] ?? 0n) + delta;
        v[j] = (v[j] ?? 0n) - delta;
      } else {
        slack[j] = (slack[j] ?? unseen) - delta;
      }
    }
  }

  function extend(column: number): number {
    used[column] = 1;
    const row = owner[column] as number;
    const cost = costs[row - 1];
    const potential = u[row] ?? 0n;
    let delta = unseen;
    let next = 0;
    for (let j = 1; j <= size; j++) {
      if (used[j]) continue;
      const reduced = (cost?.[j - 1] ?? 0n) - potential - (v[j] ?? 0n);
      let best = slack[j] ?? unseen;
      if (reduced < best) {
        slack[j] = best = reduced;
        parent[j] = column;
      }
      if (best < delta) {
        delta = best;
        next = j;
      }
    }
    updatePotentials(delta);
    return next;
  }

  for (let i = 1; i <= size; i++) {
    owner[0] = i;
    used.fill(0);
    slack.fill(unseen);
    let column = 0;
    do {
      column = extend(column);
    } while (owner[column]);
    while (column !== 0) {
      const previous = parent[column] ?? 0;
      owner[column] = owner[previous] ?? 0;
      column = previous;
    }
  }
  const assignment = new Array<number>(size);
  for (let j = 1; j <= size; j++) assignment[(owner[j] ?? 0) - 1] = j - 1;
  return assignment;
}
