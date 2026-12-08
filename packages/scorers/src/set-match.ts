import type { Scorer } from '@trialkit/core';
import { optionNames, rejectUnknownKeys } from '@trialkit/core/internal';
import { describeValue } from '@trialkit/core/util';
import { assertUnit, checkName, expectedFrom, pickOutput } from './common.js';

export type SetMetric = 'f1' | 'jaccard' | 'precision' | 'recall';

/** An item of a set: a string or a finite number. Duplicates count once. */
export type SetItem = string | number;

export interface SetMatchOptions<O, E> {
  /** Name of the scorer. Default: `set-match`. */
  name?: string | undefined;
  /** The metric that is the value. Default: `f1`. */
  metric?: SetMetric | undefined;
  /** The value needed to pass, from 0 to 1. Default: 1. With `f1`, 1 requires equal sets. */
  threshold?: number | undefined;
  /** Picks the items of the output. Default: the output itself. */
  output?: ((output: O) => Iterable<SetItem> | undefined) | undefined;
  /**
   * The expected items: an iterable, or a function that picks it from the `expected` of the case.
   * Default: the `expected` of the case. A case without `expected`, a function that returns
   * `undefined`, and a value that is not an iterable of strings or finite numbers end the trial in
   * `error`: they are mistakes in the dataset, not wrong answers.
   */
  expected?: Iterable<SetItem> | ((expected: E) => Iterable<SetItem> | undefined) | undefined;
}

const OPTIONS = optionNames<SetMatchOptions<unknown, unknown>>({
  name: true,
  metric: true,
  threshold: true,
  output: true,
  expected: true,
});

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
export function setMatch<O = unknown, E = unknown>(
  options: SetMatchOptions<O, E> = {},
): Scorer<unknown, O, E> {
  rejectUnknownKeys('setMatch', options, OPTIONS);
  const { name = 'set-match', metric = 'f1', threshold = 1, output, expected } = options;
  checkName('setMatch', name);
  if (!Object.hasOwn(METRICS, metric)) {
    throw new TypeError(
      `${name}: metric must be one of f1, jaccard, precision, recall, got ${describeValue(metric)}`,
    );
  }
  assertUnit(name, 'threshold', threshold);
  const wanted = expectedFrom(name, expected, (value) => toSet(name, 'expected', value));
  return {
    name,
    version: '4',
    score({ evalCase, output: raw }) {
      const want = wanted(evalCase);
      const actual = toSet(name, 'output', pickOutput(raw, output));
      const extra = [...actual].filter((item) => !want.has(item));
      const missing = [...want].filter((item) => !actual.has(item));
      const hits = actual.size - extra.length;
      const value = setValue(METRICS[metric], hits, actual.size, want.size);
      const pass = value >= threshold;
      return {
        value,
        pass,
        reason:
          `${metric} ${pass ? value.toFixed(3) : value}; expected ${want.size} items, got ${actual.size}; ` +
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
      `${name}: ${label} must be an iterable of strings or numbers, got ${describeValue(value)}`,
    );
  }
  const set = new Set<SetItem>();
  for (const item of value as Iterable<unknown>) {
    if (typeof item === 'string') set.add(item);
    else if (typeof item === 'number' && Number.isFinite(item)) set.add(item);
    else
      throw new TypeError(
        `${name}: ${label} items must be strings or finite numbers, got ${describeValue(item)}`,
      );
  }
  return set;
}

/** Shows up to 10 items, then how many more there are. */
function listed(items: readonly SetItem[]): string {
  if (items.length === 0) return 'none';
  const shown = items.slice(0, MAX_LISTED).map((item) => describeValue(item));
  const more = items.length - MAX_LISTED;
  return more > 0 ? `${shown.join(', ')}, and ${more} more` : shown.join(', ');
}
