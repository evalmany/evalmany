import { canonicalJson } from '@trialkit/core/util';
import { SHORT_HASH, shortHash, shortHashes } from '../format.js';
import { firstCodePoints, MISSING, SEPARATOR } from '../util.js';
import type { Difference, DifferenceKind } from './types.js';

/** A config value with more characters than this, or with a line break, shows as its short hash. */
const MAX_SHOWN = 40;

/** What the reports write for an empty string, which would show nothing. */
const EMPTY = '""';

/**
 * One value of a run: a label, a config hash or a field of the config. Two values are the same
 * when their `id` is the same, so `id` is exact. `text` is what the reports show. `exact` is what
 * they show instead when two values that are not the same would show the same text.
 */
export interface Value {
  /** Undefined for a value that the run lacks. */
  id: string | undefined;
  text: string;
  exact: string;
}

/** A value that the run lacks. */
export const ABSENT: Value = { id: undefined, text: MISSING, exact: MISSING };

/** A label. Its text is its identity, so `-` and `""` are values, and a missing label is not. */
export function labelValue(text: string | undefined): Value {
  return text === undefined ? ABSENT : shown(text, text, readable(text));
}

/** A config hash. The whole hash is its identity. The reports cut it to 12 hex digits. */
export function hashValue(hash: string | undefined): Value {
  return hash === undefined ? ABSENT : shown(hash, shortHashes(hash), readable(hash));
}

/** A field of the config. Its canonical JSON is its identity. `undefined` is a field that the config lacks. */
export function fieldValue(field: unknown): Value {
  if (field === undefined) return ABSENT;
  const text = fieldText(field);
  const exact = typeof field === 'string' ? fieldText(readable(field)) : text;
  return shown(canonicalJson(field), text, exact);
}

/**
 * A config value as the reports show it: a string as it is, any other value as canonical JSON. A
 * text of more than 40 characters, or with a line break, is its short hash (`sha256:0123456789ab…`).
 * The value must be JSON; the reader (`decodeEvent`) has checked that.
 */
export function fieldText(value: unknown): string {
  const text = textOf(value);
  return shortened(text) ?? text;
}

/** The short hash that the reports show for a value with a long text, or undefined for a value that they show in full. */
export function longHash(value: unknown): string | undefined {
  return shortened(textOf(value));
}

function textOf(value: unknown): string {
  return typeof value === 'string' ? value : canonicalJson(value);
}

function shortened(text: string): string | undefined {
  // A character is one or two UTF-16 units, so count the characters only when `length` is above the limit.
  const long = text.length > MAX_SHOWN && firstCodePoints(text, MAX_SHOWN).rest !== '';
  return long || /[\r\n]/.test(text) ? shortHash(text) : undefined;
}

/** A value of a run. An empty text shows as `""`, because it would show nothing. */
function shown(id: string, text: string, exact: string): Value {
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

/**
 * The texts of a value in the base run and a value in the head run, or undefined when the values
 * are the same. When the two texts would be the same, each shows as its exact text: `"null" → null`.
 */
export function apart(before: Value, after: Value): [string, string] | undefined {
  if (before.id === after.id) return undefined;
  return before.text === after.text ? [before.exact, after.exact] : [before.text, after.text];
}

/** The texts of values that are not the same, each in its exact text when two of them would be the same. */
export function showApart(values: readonly Value[]): string[] {
  const clash =
    new Set(values.map(({ text }) => text)).size < new Set(values.map(({ id }) => id)).size;
  return values.map(({ text, exact }) => (clash ? exact : text));
}

/** What differs for a name between the base run and the head run: one difference, or none when the values are the same. */
export function difference(
  kind: DifferenceKind,
  name: string,
  before: Value,
  after: Value,
): Difference[] {
  const texts = apart(before, after);
  return texts ? [{ kind, name, base: texts[0], head: texts[1] }] : [];
}
