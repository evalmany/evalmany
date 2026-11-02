import { canonicalJson, isPlainObject } from '@trialkit/core/util';
import { shortHash, shortHashes } from './format.js';
import type { Difference, HistoryRun } from './types.js';
import { label, MISSING } from './util.js';

/** The name in `by` for the hash of the whole config. A name `config.<path>` is a field of the config. */
export const CONFIG = 'config';
const FIELD_PREFIX = `${CONFIG}.`;

/** A config value with more characters than this, or with a line break, shows as its short hash. */
const MAX_SHOWN = 40;

/** What this module reads from a run. */
type Configured = Pick<HistoryRun, 'labels' | 'config' | 'configHash'>;

/** The keys of a `config.<path>` name, or undefined for any other name. */
export function configPath(name: string): string[] | undefined {
  return name.startsWith(FIELD_PREFIX) ? name.slice(FIELD_PREFIX.length).split('.') : undefined;
}

/**
 * The value at the path in the config, or undefined. A path goes through objects only, so it
 * never reaches into an array, and it never reads an inherited property such as `constructor`.
 */
function configValue(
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

/**
 * A config value as the reports show it: a string as it is, any other value as canonical JSON. A
 * text of more than 40 characters, or with a line break, is its short hash (`sha256:0123456789ab…`).
 * The value must be JSON; the reader (`decodeEvent`) has checked that.
 */
export function fieldText(value: unknown): string {
  const text = typeof value === 'string' ? value : canonicalJson(value);
  // A character is one or two UTF-16 units, so count the characters only when `length` is above the limit.
  const long = text.length > MAX_SHOWN && Array.from(text).length > MAX_SHOWN;
  return long || /[\r\n]/.test(text) ? shortHash(text) : text;
}

/**
 * The values of the `by` names for a run, in order: a label, `config` (the short hash of the
 * config), or `config.<path>` (a field of the config). `-` for a value that the run lacks.
 */
export function seriesKey(run: Configured, by: readonly string[]): string[] {
  return by.map((name) => seriesValue(run, name) || MISSING);
}

function seriesValue(run: Configured, name: string): string | undefined {
  if (name === CONFIG) return run.configHash && shortHashes(run.configHash);
  const path = configPath(name);
  if (path === undefined) return label(run.labels, name);
  const value = configValue(run.config, path);
  return value === undefined ? undefined : fieldText(value);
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
 */
export function configDifferences(base: Configured, head: Configured): Difference[] {
  if (base.config && head.config) return fieldDifferences(base.config, head.config);
  if (base.configHash === head.configHash) return [];
  return [
    {
      kind: 'config',
      name: 'hash',
      base: base.configHash === undefined ? MISSING : shortHashes(base.configHash),
      head: head.configHash === undefined ? MISSING : shortHashes(head.configHash),
    },
  ];
}

function fieldDifferences(
  base: Record<string, unknown>,
  head: Record<string, unknown>,
): Difference[] {
  const names = [...new Set([...Object.keys(head), ...Object.keys(base)])];
  return names.flatMap((name): Difference[] => {
    const before = Object.hasOwn(base, name) ? base[name] : undefined;
    const after = Object.hasOwn(head, name) ? head[name] : undefined;
    if (sameValue(before, after)) return [];
    return [
      {
        kind: 'config',
        name,
        base: before === undefined ? MISSING : fieldText(before),
        head: after === undefined ? MISSING : fieldText(after),
      },
    ];
  });
}

/** Two config values are the same when their canonical JSON is, so the order of the keys does not matter. */
function sameValue(a: unknown, b: unknown): boolean {
  if (a === undefined || b === undefined) return a === b;
  return canonicalJson(a) === canonicalJson(b);
}

/** A choice among the runs of a side by their config: the hash, or the value of a field. */
export type ConfigSelector =
  | { kind: 'hash'; label: string; prefix: string }
  | { kind: 'field'; label: string; path: string[]; value: string };

/**
 * True when the run has the config that the selector names: a config hash that starts with the
 * prefix, or a field whose text (`fieldText`) is the value.
 */
export function matchesConfig(run: Configured, selector: ConfigSelector): boolean {
  if (selector.kind === 'hash') return run.configHash?.startsWith(selector.prefix) === true;
  const value = configValue(run.config, selector.path);
  return value !== undefined && fieldText(value) === selector.value;
}
