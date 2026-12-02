import { plural } from '@trialkit/core/internal';
import { canonicalJson, describeValue, errorMessage, isPlainObject } from '@trialkit/core/util';
import { SHORT_HASH } from '../format.js';
import type { HistoryRun } from '../read/types.js';
import type { Difference } from './types.js';
import { difference, fieldValue, hashValue, longHash, showApart } from './value.js';

/** The name in `by` for the hash of the whole config. A name `config.<path>` is a field of the config. */
export const CONFIG = 'config';
const FIELD_PREFIX = `${CONFIG}.`;

/** What this module and the series read from a run. */
export type Configured = Pick<HistoryRun, 'labels' | 'config' | 'configHash'>;

/** The keys of a `config.<path>` name, or undefined for any other name. */
export function configPath(name: string): string[] | undefined {
  return name.startsWith(FIELD_PREFIX) ? name.slice(FIELD_PREFIX.length).split('.') : undefined;
}

/**
 * The value at the path in the config, or undefined. A path goes through objects only, so it
 * never reaches into an array, and it never reads an inherited property such as `constructor`.
 */
export function configValue(
  config: Record<string, unknown> | undefined,
  path: readonly string[],
): unknown {
  let value: unknown = config;
  for (const key of path) {
    if (!(isPlainObject(value) && Object.hasOwn(value, key))) return undefined;
    value = value[key];
  }
  return value;
}

/** The `by` names in words: `the label model`, `the labels model, prompt`, `the config field effort`. */
export function byText(by: readonly string[]): string {
  const fields = by
    .filter((name) => name.startsWith(FIELD_PREFIX))
    .map((name) => name.slice(FIELD_PREFIX.length));
  const labels = by.filter((name) => name !== CONFIG && !name.startsWith(FIELD_PREFIX));
  return [
    ...(labels.length > 0
      ? [`the ${labels.length === 1 ? 'label' : 'labels'} ${labels.join(', ')}`]
      : []),
    ...(by.includes(CONFIG) ? ['the config'] : []),
    ...(fields.length > 0
      ? [`the config ${fields.length === 1 ? 'field' : 'fields'} ${fields.join(', ')}`]
      : []),
  ].join(' and ');
}

/**
 * What differs between the configs of two runs: each field (`model`) whose value differs, in the
 * order of the head config, then the fields that only the base config has. A field is one key of
 * the top level, so a nested object is one value. When a run has no config, the fields cannot be
 * compared, and the difference is the config hash, if the hashes differ.
 *
 * Two values are the same when their canonical JSON is, so the order of the keys does not matter,
 * and `null` is not the string `"null"`. When two values that differ would show the same text, each
 * shows as its exact text (`null → "null"`), and a hash in full.
 */
export function configDifferences(base: Configured, head: Configured): Difference[] {
  if (base.config && head.config) return fieldDifferences(base.config, head.config);
  return difference('config', 'hash', hashValue(base.configHash), hashValue(head.configHash));
}

function fieldDifferences(
  base: Record<string, unknown>,
  head: Record<string, unknown>,
): Difference[] {
  const field = (config: Record<string, unknown>, name: string) =>
    fieldValue(Object.hasOwn(config, name) ? config[name] : undefined);
  const names = [...new Set([...Object.keys(head), ...Object.keys(base)])];
  return names.flatMap((name) => difference('config', name, field(base, name), field(head, name)));
}

/**
 * How `<field>=<value>` of `--base-config` and `--head-config` reads its value: a short hash, JSON,
 * or a string. See `fieldMatch`.
 */
type FieldMatch =
  | { kind: 'shortHash'; text: string }
  | { kind: 'json'; json: string }
  | { kind: 'string'; text: string };

/** A choice among the runs of a side by their config: the hash, or the value of a field. */
export type ConfigSelector =
  | { kind: 'hash'; label: string; prefix: string }
  | { kind: 'field'; label: string; path: string[]; match: FieldMatch };

/** Parse CLI or library config selectors with the same value semantics. */
export function configSelectors(
  label: string,
  given: readonly string[] | undefined,
): ConfigSelector[] {
  if (given === undefined) return [];
  if (!Array.isArray(given) || given.some((text) => typeof text !== 'string')) {
    throw new TypeError(`${label} must be a list of config selectors, got ${describeValue(given)}`);
  }
  return given.map((text) => configSelector(label, text));
}

function configSelector(flag: string, text: string): ConfigSelector {
  const label = `${flag} ${text}`;
  const prefix = text.endsWith('…') ? text.slice(0, -1) : text;
  if (/^sha256:[0-9a-f]+$/.test(prefix)) return { kind: 'hash', label, prefix };
  const at = text.indexOf('=');
  const path = at > 0 ? text.slice(0, at).split('.') : [];
  if (path.length === 0 || path.includes('')) {
    throw new TypeError(
      `${flag} must be a config hash (sha256: and its first digits) or <field>=<value>, got "${text}". A <value> that is JSON means that JSON value (x=1 is the number 1, x="1" the string 1); any other <value> is a string (x=low).`,
    );
  }
  try {
    return { kind: 'field', label, path, match: fieldMatch(text.slice(at + 1)) };
  } catch (error) {
    throw new TypeError(
      `${label}: the value is JSON that no config can hold (${errorMessage(error)})`,
    );
  }
}

export interface RunSelection {
  all: readonly HistoryRun[];
  ofEval: readonly HistoryRun[];
  selected: readonly HistoryRun[];
  selectors: readonly ConfigSelector[];
}

export class ConfigAmbiguityError extends TypeError {}

/** Select each side once, retaining its pre-config run membership. */
export function selectConfigs(
  all: readonly HistoryRun[],
  selectors: readonly ConfigSelector[],
  evalName?: string,
  path?: string,
): RunSelection {
  const ofEval = evalName === undefined ? all : all.filter((run) => run.evalName === evalName);
  const selected =
    selectors.length === 0
      ? ofEval
      : ofEval.filter((run) => selectors.every((selector) => matchesConfig(run, selector)));
  const ambiguity = configAmbiguity(selected, selectors, path);
  if (ambiguity !== undefined) throw new ConfigAmbiguityError(ambiguity);
  return { all, ofEval, selected, selectors };
}

/** Explain a hash prefix that still names distinct configs after all selectors matched. */
function configAmbiguity(
  selected: readonly HistoryRun[],
  selectors: readonly ConfigSelector[],
  path?: string,
): string | undefined {
  const named = selectors.find((selector) => selector.kind === 'hash');
  if (named === undefined) return undefined;
  const hashes = new Set(selected.flatMap(({ configHash }) => (configHash ? [configHash] : [])));
  if (hashes.size < 2) return undefined;
  const shown = showApart([...hashes].map(hashValue)).join(', ');
  const location = path === undefined ? '' : ` in ${path}`;
  return `${named.label} matches ${plural(hashes.size, 'config')}${location}: ${shown}. Give more digits.`;
}

/**
 * Reads the value of `<field>=<value>` in this order:
 * - A short hash, as a report shows a long text (`sha256:` and 12 hex digits, then `…`): the field
 *   whose text is too long to show, and has this short hash.
 * - JSON (`null`, `true`, `1`, `"1"`, `["###"]`): that JSON value, whatever the order of its keys.
 * - Any other text: that string.
 *
 * So `x=1` is the number 1, `x="1"` is the string `1`, and `x=low` is the string `low`. Throws a
 * `TypeError` for JSON that no config can hold, such as a string with a lone surrogate.
 */
export function fieldMatch(text: string): FieldMatch {
  if (SHORT_HASH.test(text)) return { kind: 'shortHash', text };
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return { kind: 'string', text };
  }
  return { kind: 'json', json: canonicalJson(json) };
}

/**
 * True when the run has the config that the selector names: a config hash that starts with the
 * prefix, or a field with the value that `fieldMatch` read.
 */
function matchesConfig(run: Configured, selector: ConfigSelector): boolean {
  if (selector.kind === 'hash') return run.configHash?.startsWith(selector.prefix) === true;
  const field = configValue(run.config, selector.path);
  return field !== undefined && matchesField(field, selector.match);
}

function matchesField(field: unknown, match: FieldMatch): boolean {
  switch (match.kind) {
    case 'shortHash':
      return longHash(field) === match.text;
    case 'json':
      return canonicalJson(field) === match.json;
    case 'string':
      return field === match.text;
  }
}
