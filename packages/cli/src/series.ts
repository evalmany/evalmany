import { canonicalJson } from '@trialkit/core/util';
import { CONFIG, type Configured, configPath, configValue, fieldText } from './config.js';
import { shortHashes } from './format.js';
import { label, MISSING, SEPARATOR } from './util.js';

/** What the reports write for an empty string, which would show nothing. */
const EMPTY = '""';

/** `sha256:` and 12 hex digits, then `…`: how the reports show a hash. */
const SHORT_HASH = /^sha256:[0-9a-f]{12}…$/;

/**
 * One value that a run has for a name in `by`. Two runs are in one series when the `id` of each of
 * their values is equal, so `id` is exact. `text` is what the reports show. `exact` is what they
 * show instead when two series of an eval would show the same name.
 */
interface SeriesValue {
  /** Undefined for a value that the run lacks. */
  id: string | undefined;
  text: string;
  exact: string;
}

/** A value that the run lacks. */
const ABSENT: SeriesValue = { id: undefined, text: MISSING, exact: MISSING };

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
  const groups = new Map<string, { values: SeriesValue[]; items: T[] }>();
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

function seriesValue(run: Configured, name: string): SeriesValue {
  if (name === CONFIG) {
    const hash = run.configHash;
    return hash === undefined ? ABSENT : shown(hash, shortHashes(hash), readable(hash));
  }
  const path = configPath(name);
  if (path === undefined) {
    const own = label(run.labels, name);
    return own === undefined ? ABSENT : shown(own, own, readable(own));
  }
  const field = configValue(run.config, path);
  return field === undefined ? ABSENT : fieldValue(field);
}

function fieldValue(field: unknown): SeriesValue {
  const text = fieldText(field);
  const exact = typeof field === 'string' ? fieldText(readable(field)) : text;
  return shown(canonicalJson(field), text, exact);
}

/** A value of a run. An empty text shows as `""`, because it would show nothing. */
function shown(id: string, text: string, exact: string): SeriesValue {
  return { id, text: text || EMPTY, exact: exact || EMPTY };
}

/** A string as the reports show it when it must not read like another kind of value. */
function readable(text: string): string {
  return readsLikeAnotherKind(text) ? JSON.stringify(text) : text;
}

/**
 * True when a report could show the text for a value of another kind: the missing mark, a short
 * hash, the canonical JSON of a value (`null`, `1`, `["a"]`), or the separator of a series name.
 */
function readsLikeAnotherKind(text: string): boolean {
  return (
    text === MISSING || SHORT_HASH.test(text) || text.includes(SEPARATOR) || isCanonicalJson(text)
  );
}

function isCanonicalJson(text: string): boolean {
  try {
    return canonicalJson(JSON.parse(text)) === text;
  } catch {
    return false;
  }
}
