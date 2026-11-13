import { label, SEPARATOR } from '../util.js';
import { CONFIG, type Configured, configPath, configValue } from './config.js';
import { fieldValue, hashValue, labelValue, type Value } from './value.js';

/** The items (runs) of one series, and what the reports show for its values. */
export interface SeriesGroup<T> {
  /** The values of the `by` names, in order, as the reports show them. */
  key: string[];
  /** True when no run of the series has a value for any `by` name. */
  unlabeled: boolean;
  items: T[];
}

/**
 * Groups the runs of one eval into series. Two runs are in one series when, for each name in `by`,
 * they have the same value. A label is the same by its exact text, `config` by the whole
 * `configHash`, and `config.<path>` by the canonical JSON of the field. So the number `1`, the
 * string `"1"`, `null`, the string `"null"`, the empty string and a missing value are six series,
 * and two configs with equal short hashes are two series.
 *
 * The key shows a label as it is, a field as `fieldText` shows it, `config` as its short hash, and
 * a missing value as `-`. When two series of the eval would show the same name, every series of
 * the eval shows each string that reads like another kind of value in JSON quotes (`"null"`,
 * `"-"`), and each hash in full, so that the names tell the series apart.
 */
export function groupSeries<T>(
  items: readonly T[],
  runOf: (item: T) => Configured,
  by: readonly string[],
): SeriesGroup<T>[] {
  const groups = new Map<string, { values: Value[]; items: T[] }>();
  for (const item of items) {
    const values = by.map((name) => seriesValue(runOf(item), name));
    const identity = JSON.stringify(values.map(({ id }) => id ?? null));
    const group = groups.get(identity);
    if (group) group.items.push(item);
    else groups.set(identity, { values, items: [item] });
  }
  const series = [...groups.values()];
  const names = series.map(({ values }) => values.map(({ text }) => text).join(SEPARATOR));
  const clash = new Set(names).size < names.length;
  return series.map(({ values, items: grouped }) => ({
    key: values.map((value) => (clash ? value.exact : value.text)),
    unlabeled: values.every(({ id }) => id === undefined),
    items: grouped,
  }));
}

function seriesValue(run: Configured, name: string): Value {
  if (name === CONFIG) return hashValue(run.configHash);
  const path = configPath(name);
  if (path === undefined) return labelValue(label(run.labels, name));
  return fieldValue(configValue(run.config, path));
}
