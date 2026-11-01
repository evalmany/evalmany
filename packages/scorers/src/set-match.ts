import type { EvalCase, Scorer } from '@trialkit/core';
import { assertUnit, pickExpected, pickOutput, show } from './common.js';

export type SetMetric = 'f1' | 'jaccard' | 'precision' | 'recall';

/** An item of a set: a string or a finite number. Duplicates count once. */
export type SetItem = string | number;

export interface SetMatchOptions<I, O, E> {
  /** Name of the scorer. Default: `set-match`. */
  name?: string;
  /** The metric that is the value. Default: `f1`. */
  metric?: SetMetric;
  /** The value needed to pass, from 0 to 1. Default: 1 (an exact match). */
  threshold?: number;
  /** Picks the items of the output. Default: the output itself. */
  output?: (output: O) => Iterable<SetItem>;
  /** Picks the expected items. Default: `evalCase.expected`. `undefined` throws (the case has no expected value). */
  expected?: (evalCase: EvalCase<I, E>) => Iterable<SetItem> | undefined;
}

const MAX_LISTED = 10;

/** Each metric, from the number of hits, the actual items and the expected items. */
const METRICS: Record<SetMetric, (hits: number, actual: number, expected: number) => number> = {
  precision: (hits, actual) => hits / actual,
  recall: (hits, _actual, expected) => hits / expected,
  f1: (hits, actual, expected) => (2 * hits) / (actual + expected),
  jaccard: (hits, actual, expected) => hits / (actual + expected - hits),
};

/**
 * Compares the output and the expected value as sets. The value is the metric. The score passes
 * when the value is at least `threshold`. Two empty sets match exactly, with the value 1. A bare
 * string is not a set: it throws, because iterating it would give characters.
 */
export function setMatch<I = unknown, O = unknown, E = unknown>(
  options: SetMatchOptions<I, O, E> = {},
): Scorer<I, O, E> {
  const { name = 'set-match', metric = 'f1', threshold = 1, output, expected } = options;
  if (!Object.hasOwn(METRICS, metric)) {
    throw new TypeError(
      `${name}: metric must be one of f1, jaccard, precision, recall, got ${show(metric)}`,
    );
  }
  assertUnit(name, 'threshold', threshold);
  return {
    name,
    version: '1',
    score({ evalCase, output: raw }) {
      const actual = toSet(name, 'output', pickOutput(raw, output));
      const want = toSet(name, 'expected', pickExpected(evalCase, name, expected));
      const extra = [...actual].filter((item) => !want.has(item));
      const missing = [...want].filter((item) => !actual.has(item));
      const hits = actual.size - extra.length;
      const value = setValue(METRICS[metric], hits, actual.size, want.size);
      return {
        value,
        pass: value >= threshold,
        reason:
          `${metric} ${value.toFixed(3)}; expected ${want.size} items, got ${actual.size}; ` +
          `missing ${listed(missing)}; extra ${listed(extra)}`,
      };
    },
  };
}

function setValue(
  metric: (hits: number, actual: number, expected: number) => number,
  hits: number,
  actual: number,
  expected: number,
): number {
  if (actual === 0 && expected === 0) return 1;
  return hits === 0 ? 0 : metric(hits, actual, expected);
}

function toSet(name: string, label: string, value: unknown): Set<SetItem> {
  if (typeof value !== 'object' || value === null || !(Symbol.iterator in value)) {
    throw new TypeError(
      `${name}: ${label} must be an iterable of strings or numbers, got ${show(value)}`,
    );
  }
  const set = new Set<SetItem>();
  for (const item of value as Iterable<unknown>) {
    if (typeof item === 'string') set.add(item);
    else if (typeof item === 'number' && Number.isFinite(item)) set.add(item);
    else
      throw new TypeError(
        `${name}: ${label} items must be strings or finite numbers, got ${show(item)}`,
      );
  }
  return set;
}

/** Shows up to 10 items, then how many more there are. */
function listed(items: readonly SetItem[]): string {
  if (items.length === 0) return 'none';
  const shown = items.slice(0, MAX_LISTED).map((item) => show(item));
  const more = items.length - MAX_LISTED;
  return more > 0 ? `${shown.join(', ')}, and ${more} more` : shown.join(', ');
}
