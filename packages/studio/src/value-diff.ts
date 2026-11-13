// The Save preview: a line diff of two JSON values, and the case rows as the validator returns them.

import { casesFromRows } from '@trialkit/core';
import { canonicalJson } from '@trialkit/core/util';
import type { JsonObject } from './protocol.js';

export interface DiffLine {
  kind: 'same' | 'added' | 'removed';
  text: string;
}

/**
 * The most lines per side that the line diff compares after it cuts the common start and end. The
 * table has one 16-bit cell per pair of lines, so this limit keeps it near 8 MB.
 */
const MAX_DIFFED_LINES = 2000;

/** The case fields in the order of `EvalCase`. */
const CASE_FIELDS = ['id', 'input', 'expected', 'tags', 'metadata', 'skip', 'xfail'] as const;

/**
 * The line diff of two JSON values, each written as canonical JSON with 2-space indentation: the
 * keys have a fixed order, so a value with its keys in another order shows no change. Throws a
 * `TypeError` for a value that is not JSON (see `canonicalJson`).
 *
 * The lines that both values share at the start and at the end stay `same`. In the middle, a longest
 * common subsequence gives the fewest changed lines. When the middle has more than 2000 lines on a
 * side, the whole middle of `loaded` shows as removed and the whole middle of `next` as added.
 */
export function jsonDiff(loaded: unknown, next: unknown): DiffLine[] {
  const before = prettyLines(loaded);
  const after = prettyLines(next);
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) start++;
  let beforeEnd = before.length;
  let afterEnd = after.length;
  while (beforeEnd > start && afterEnd > start && before[beforeEnd - 1] === after[afterEnd - 1]) {
    beforeEnd--;
    afterEnd--;
  }
  return [
    ...lines('same', before.slice(0, start)),
    ...middleDiff(before.slice(start, beforeEnd), after.slice(start, afterEnd)),
    ...lines('same', before.slice(beforeEnd)),
  ];
}

/**
 * The cases as the shared validator returns them (a duplicate id, an unknown field or a wrong type
 * throws its error), as new plain objects with the fields in the order of `EvalCase`. The rows stay
 * unchanged.
 */
export function normalizeCases(rows: readonly JsonObject[]): JsonObject[] {
  return casesFromRows(rows, { source: 'studio' }).map((validated) => {
    const row: JsonObject = {};
    for (const field of CASE_FIELDS) {
      if (field in validated) row[field] = validated[field];
    }
    return row;
  });
}

/** The cases as `jsonDiff` compares them; a test file that has not run yet has none. */
export function caseRows(rows: readonly JsonObject[]): JsonObject[] {
  return rows.length === 0 ? [] : normalizeCases(rows);
}

function prettyLines(value: unknown): string[] {
  return JSON.stringify(JSON.parse(canonicalJson(value)), null, 2).split('\n');
}

function lines(kind: DiffLine['kind'], texts: readonly string[]): DiffLine[] {
  return texts.map((text) => ({ kind, text }));
}

/** The diff of two line lists that share no first line and no last line. */
function middleDiff(removed: readonly string[], added: readonly string[]): DiffLine[] {
  if (removed.length > MAX_DIFFED_LINES || added.length > MAX_DIFFED_LINES) {
    return [...lines('removed', removed), ...lines('added', added)];
  }
  const common = commonLengths(removed, added);
  const diff: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < removed.length && j < added.length) {
    if (removed[i] === added[j]) {
      diff.push({ kind: 'same', text: removed[i] ?? '' });
      i++;
      j++;
    } else if (common(i + 1, j) >= common(i, j + 1)) {
      diff.push({ kind: 'removed', text: removed[i] ?? '' });
      i++;
    } else {
      diff.push({ kind: 'added', text: added[j] ?? '' });
      j++;
    }
  }
  return [...diff, ...lines('removed', removed.slice(i)), ...lines('added', added.slice(j))];
}

/** Gives the length of the longest common subsequence of `x[i..]` and `y[j..]`. */
function commonLengths(
  x: readonly string[],
  y: readonly string[],
): (i: number, j: number) => number {
  const width = y.length + 1;
  const table = new Uint16Array((x.length + 1) * width);
  for (let i = x.length - 1; i >= 0; i--) {
    for (let j = y.length - 1; j >= 0; j--) {
      table[i * width + j] =
        x[i] === y[j]
          ? (table[(i + 1) * width + j + 1] ?? 0) + 1
          : Math.max(table[(i + 1) * width + j] ?? 0, table[i * width + j + 1] ?? 0);
    }
  }
  return (i, j) => table[i * width + j] ?? 0;
}
