// How core writes and reads JSON. `@trialkit/core/util` exports `canonicalJson` and `isPlainObject`.
// It imports nothing, so every other module of core can import it. The Python package has the same
// rules (`_jsontext.py`, `_util.py`).

/**
 * The most levels of arrays and objects that one JSON text may have, where core reads it or writes
 * it: a line of a JSON Lines file, the canonical JSON of a dataset, and an event. A scalar has no
 * level, `[]` has one, and `[[]]` has two.
 */
export const MAX_JSON_DEPTH = 500;

/** Why a value is too deep. The text is the same in TypeScript and in Python. */
export const TOO_DEEP = `nested deeper than ${MAX_JSON_DEPTH} levels`;

// A value that a user gives sits in an event, and the limit counts the whole line of the event. So a
// writer counts the levels of the event that hold the value, and `readRuns` can read every line
// that a reporter writes.

/** The `AttachmentAdded` event holds the value of `ctx.attach`. */
export const ATTACHMENT_LEVELS = 1;
/** The `TrialCompleted` event holds the `scores` array, and the array holds the score with its `data`. */
export const SCORER_DATA_LEVELS = 3;
/** The `CheckCompleted` event holds the `data` of a set check. */
export const CHECK_DATA_LEVELS = 1;
/** The `RunStarted` event holds the `config` of the run. */
export const CONFIG_LEVELS = 1;
/**
 * The `AttachmentAdded` event named `run` holds `{ input, output }` of one task call: the event and the
 * object take two levels. The canonical JSON of a dataset takes two levels around an input too (the
 * list and the case), so an input that a dataset may hold fits in the attachment.
 */
export const RUN_LEVELS = 2;

/** What the writer throws for a value that is not JSON. `reason` has no function name before it. */
export class NotJson extends TypeError {
  readonly reason: string;

  constructor(reason: string) {
    super(reason);
    this.reason = reason;
  }
}

/** True for a non-null, non-array object, including class instances and cross-realm objects. */
export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * True for an object made by `{}`, `Object.create(null)` or `JSON.parse`, also when the object comes
 * from another realm (a `vm` context, Jest, Vitest `vmThreads`), where `Object.prototype` is not the
 * `Object.prototype` of the caller. The check is that the prototype chain ends one step after the
 * object's own prototype, which no `Date`, `Map`, array or class instance does.
 */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === null || Object.getPrototypeOf(prototype) === null;
}

/** Classifies a plain container without invoking its getters or conversion hooks. */
export function plainJsonContainerKind(value: unknown): 'array' | 'object' | undefined {
  if (value === null || typeof value !== 'object') return undefined;
  const kind = Array.isArray(value) ? 'array' : 'object';
  const builtin = kind === 'array' ? Array : Object;
  const prototype: object | null = Object.getPrototypeOf(value);
  if (prototype === null || prototype === builtin.prototype) return kind;
  // Accept the actual intrinsic from another realm without reading inherited properties.
  const intrinsic: unknown = Object.getOwnPropertyDescriptor(prototype, 'constructor')?.value;
  if (
    typeof intrinsic === 'function' &&
    Object.getOwnPropertyDescriptor(intrinsic, 'prototype')?.value === prototype &&
    Function.prototype.toString.call(intrinsic) === Function.prototype.toString.call(builtin)
  ) {
    return kind;
  }
  return undefined;
}

/** Copies plain case input containers without traversing non-plain objects. */
export function copyInput<I>(value: I): I {
  if (!copyableInput(value)) return value;
  const result = emptyInputCopy(value);
  const copies = new Map<object, object>([[value, result]]);
  const pending: { source: object; target: object }[] = [{ source: value, target: result }];
  const copyOf = (item: unknown): unknown => {
    if (!copyableInput(item)) return item;
    const prior = copies.get(item);
    if (prior !== undefined) return prior;
    const target = emptyInputCopy(item);
    copies.set(item, target);
    pending.push({ source: item, target });
    return target;
  };
  while (pending.length > 0) {
    const { source, target } = pending.pop() as { source: object; target: object };
    const descriptors = Object.getOwnPropertyDescriptors(source);
    for (const key of Reflect.ownKeys(descriptors)) {
      const descriptor = Reflect.get(descriptors, key) as PropertyDescriptor;
      if ('value' in descriptor) descriptor.value = copyOf(descriptor.value);
    }
    Object.defineProperties(target, descriptors);
  }
  return result as I;
}

/** Only ordinary arrays and plain objects are copied. */
function copyableInput(value: unknown): value is object {
  if (typeof value !== 'object' || value === null) return false;
  if (Array.isArray(value)) return Object.getPrototypeOf(value) === Array.prototype;
  return isPlainObject(value);
}

function emptyInputCopy(value: object): object {
  return Array.isArray(value)
    ? new Array(value.length)
    : (Object.create(Object.getPrototypeOf(value)) as object);
}

/** Freezes an owned, already materialized JSON-shaped record without copying or recursion. */
export function freezeRecorded<T>(value: T): T {
  if (typeof value !== 'object' || value === null || Object.isFrozen(value)) return value;
  const pending: object[] = [value];
  while (pending.length > 0) {
    const item = pending.pop() as Record<string, unknown>;
    if (Object.isFrozen(item)) continue;
    Object.freeze(item);
    for (const key in item) {
      const member = Object.hasOwn(item, key) ? item[key] : undefined;
      if (typeof member === 'object' && member !== null) pending.push(member);
    }
  }
  return value;
}

/**
 * The canonical JSON of a value, as RFC 8785 has it: object keys sorted by UTF-16 code units, and
 * the numbers as ECMAScript writes them. Throws `NotJson` for a value that is not JSON: a number
 * that is not finite, a lone surrogate, a value that is nested too deep, and any value that is not
 * a plain object, an array, a string, a number, a boolean or `null` (an object with `toJSON` counts
 * as what `toJSON` gives).
 */
export function canonicalText(value: unknown): string {
  return write(value, 0, true, new Set());
}

/**
 * JSON with object keys sorted by UTF-16 code units and ECMAScript number formatting, as in
 * RFC 8785 (JCS). Every implementation must give the same bytes, so dataset hashes compare.
 * Accepts JSON values only: plain objects, arrays, strings, finite numbers, booleans, null, and
 * objects with `toJSON` (such as `Date`). Anything else throws a `TypeError`: a lone surrogate, a
 * number that is not finite, a cycle, a value that is not JSON, and a value that has more than 500
 * levels of arrays and objects. The Python implementation gives the same reasons:
 * `NaN is not valid JSON`, `a string has a lone surrogate`, `a value contains a cycle`,
 * `nested deeper than 500 levels`.
 */
export function canonicalJson(value: unknown): string {
  try {
    return canonicalText(value);
  } catch (error) {
    if (error instanceof NotJson) throw new TypeError(`canonicalJson: ${error.reason}`);
    throw error;
  }
}

/**
 * The levels of arrays and objects in a JSON value: none for a scalar, one for `[]` and two for
 * `[[]]`. It counts with a list of its own, so a value that is deeper than the stack cannot break
 * it. The Python implementation is `json_levels`.
 */
export function jsonLevels(value: unknown): number {
  let deepest = 0;
  const pending: [unknown, number][] = [[value, 1]];
  for (let item = pending.pop(); item !== undefined; item = pending.pop()) {
    const [current, level] = item;
    const members = membersOf(current);
    if (members !== undefined) {
      deepest = Math.max(deepest, level);
      for (const member of members) pending.push([member, level + 1]);
    }
  }
  return deepest;
}

/** The most levels of arrays and objects in a case file, as both case-file readers count them. */
export const MAX_CASE_FILE_DEPTH = 64;

/**
 * True when a case row is too deep for a case file: the file's `cases` key and its array add two
 * levels above the row. The Python implementation is `case_row_too_deep`.
 */
export function caseRowTooDeep(row: unknown): boolean {
  return 2 + jsonLevels(row) > MAX_CASE_FILE_DEPTH;
}

/** The items of an array or the values of a plain object, and nothing for any other value. */
function membersOf(value: unknown): unknown[] | undefined {
  if (Array.isArray(value)) return value;
  return isPlainObject(value) ? Object.values(value) : undefined;
}

/**
 * The canonical JSON of a value that `inside` levels of a text hold, so that the limit of the depth
 * counts them. The text is the same as the text of `canonicalText`. Throws `NotJson`.
 */
export function canonicalAt(value: unknown, inside: number): string {
  return write(value, inside, true, new Set());
}

/** Canonical config text, refusing members that JSON.stringify would silently omit. */
export function configText(value: unknown, inside: number, preserveOrder = false): string {
  return write(value, inside, true, new Set(), true, preserveOrder);
}

/**
 * A validated event value as JSON, so its caller can keep a snapshot without serializing twice.
 * `preserveOrder` keeps object property order in the text, not in validation's first-problem order.
 */
export function eventText(value: unknown, inside: number, preserveOrder = false): string {
  return write(value, inside, false, new Set(), false, preserveOrder);
}

/** Copies event data into local plain containers without running conversion hooks or accessors. */
export function snapshotPlainEvent(value: unknown): unknown {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value === 0 ? 0 : value;
  return JSON.parse(write(value, 0, false, new Set(), true, true, true)) as unknown;
}

/**
 * Why a reporter cannot write the value in an event, or `undefined` when it can. The rules are the
 * ones of `canonicalText`, except for a lone surrogate: `JSON.stringify` writes it as an escape, so
 * it is not a problem. `inside` is how many levels of the event hold the value.
 */
export function eventProblem(value: unknown, inside: number): string | undefined {
  try {
    eventText(value, inside);
  } catch (error) {
    if (error instanceof NotJson) return error.reason;
    throw error;
  }
  return undefined;
}

/**
 * True when the text has arrays and objects nested deeper than `MAX_JSON_DEPTH`. It counts the
 * brackets and braces that are outside of strings, and it does not parse the text, so it also gives
 * an answer for a text that is not valid JSON, and the answer is the same as in Python.
 */
export function nestsTooDeep(text: string): boolean {
  let depth = 0;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (char === '"') {
      index = endOfString(text, index);
    } else if (char === '[' || char === '{') {
      depth++;
      if (depth > MAX_JSON_DEPTH) return true;
    } else if (char === ']' || char === '}') {
      depth--;
    }
  }
  return false;
}

export const INVALID_JSON = 'invalid JSON';

/** A JSON Lines value or its refusal. Run and case readers allow duplicate keys by default. */
export function parseJsonLine(
  text: string,
  uniqueKeys = false,
): { value: unknown; reason?: never } | { value?: never; reason: string } {
  if (nestsTooDeep(text)) return { reason: `${INVALID_JSON}: ${TOO_DEEP}` };
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { reason: INVALID_JSON };
  }
  if (uniqueKeys && hasDuplicateJsonKeys(text)) return { reason: 'duplicate JSON object key' };
  return { value };
}

/** The text already passed JSON.parse; only the keys of each open object need tracking. */
function hasDuplicateJsonKeys(text: string): boolean {
  const stack: (Set<string> | undefined)[] = [];
  for (let index = 0; index < text.length; index += 1) {
    switch (text[index]) {
      case '{':
        stack.push(new Set());
        break;
      case '[':
        stack.push(undefined);
        break;
      case '}':
      case ']':
        stack.pop();
        break;
      case '"': {
        const start = index;
        index = endOfString(text, index);
        const keys = stack.at(-1);
        if (keys === undefined || !followedByColon(text, index + 1)) break;
        const key = JSON.parse(text.slice(start, index + 1)) as string;
        if (keys.has(key)) return true;
        keys.add(key);
        break;
      }
    }
  }
  return false;
}

function followedByColon(text: string, index: number): boolean {
  for (let at = index; at < text.length; at += 1) {
    const char = text[at];
    if (char !== ' ' && char !== '\t' && char !== '\n' && char !== '\r') return char === ':';
  }
  return false;
}

/**
 * The index of the quote that ends the string which starts at `start`. A backslash takes the next
 * character with it. A string that has no end goes to the end of the text.
 */
function endOfString(text: string, start: number): number {
  for (let index = start + 1; index < text.length; index++) {
    if (text[index] === '\\') index++;
    else if (text[index] === '"') return index;
  }
  return text.length;
}

/** `strict` refuses a lone surrogate, as the canonical JSON of RFC 8785 does. */
function write(
  value: unknown,
  depth: number,
  strict: boolean,
  active: Set<object>,
  rejectOmitted = false,
  preserveOrder = false,
  plain = false,
): string {
  if (value === null || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'string') return jsonString(value, strict);
  if (typeof value === 'number') return jsonNumber(value);
  if (typeof value !== 'object') throw new NotJson(`${kindOf(value)} is not a JSON value`);
  if (active.has(value)) throw new NotJson('a value contains a cycle');
  active.add(value);
  try {
    if (plain) return writePlainContainer(value, depth, active);
    if (Array.isArray(value)) {
      return writeArray(value, depth, strict, active, rejectOmitted, preserveOrder);
    }
    const toJson = (value as { toJSON?: unknown }).toJSON;
    if (typeof toJson === 'function') {
      return write(toJson.call(value), depth, strict, active, rejectOmitted, preserveOrder);
    }
    if (isPlainObject(value)) {
      return writeObject(value, depth, strict, active, rejectOmitted, preserveOrder);
    }
  } finally {
    active.delete(value);
  }
  throw new NotJson(`${kindOf(value)} is not a JSON value`);
}

function writeArray(
  items: unknown[],
  depth: number,
  strict: boolean,
  active: Set<object>,
  rejectOmitted: boolean,
  preserveOrder: boolean,
): string {
  const inner = enter(depth);
  // Array.from visits holes too, which `map` would skip.
  const members = Array.from(items, (item) => {
    if (isOmitted(item) && !rejectOmitted) return 'null';
    return write(item, inner, strict, active, rejectOmitted, preserveOrder);
  });
  return `[${members.join(',')}]`;
}

function writePlainContainer(value: object, depth: number, active: Set<object>): string {
  const inner = enter(depth);
  const kind = plainJsonContainerKind(value);
  if (kind === 'array') {
    const length: unknown = Object.getOwnPropertyDescriptor(value, 'length')?.value;
    if (typeof length !== 'number' || Reflect.ownKeys(value).length !== length + 1)
      throw new NotJson('an array must have only its own dense elements');
    const members = Array.from({ length }, (_, index) =>
      write(jsonMember(value, String(index)), inner, false, active, true, true, true),
    );
    return `[${members.join(',')}]`;
  }
  if (kind === 'object') {
    const keys = Object.keys(value);
    if (Reflect.ownKeys(value).length !== keys.length)
      throw new NotJson('an object must have only enumerable string keys');
    const members = keys.map(
      (key) =>
        `${JSON.stringify(key)}:${write(jsonMember(value, key), inner, false, active, true, true, true)}`,
    );
    return `{${members.join(',')}}`;
  }
  throw new NotJson('a container must be a plain object or array');
}

function writeObject(
  object: Record<string, unknown>,
  depth: number,
  strict: boolean,
  active: Set<object>,
  rejectOmitted: boolean,
  preserveOrder: boolean,
): string {
  const inner = enter(depth);
  const keys = Object.keys(object);
  const ordered = preserveOrder ? new Map<string, string>() : undefined;
  const members: string[] = [];
  for (const key of preserveOrder ? keys.toSorted() : keys.sort()) {
    const name = jsonString(key, strict);
    const value = object[key];
    if (isOmitted(value) && !rejectOmitted) continue;
    const member = `${name}:${write(value, inner, strict, active, rejectOmitted, preserveOrder)}`;
    if (ordered !== undefined) {
      ordered.set(key, member);
      continue;
    }
    members.push(member);
  }
  if (ordered !== undefined) {
    for (const key of keys) {
      const member = ordered.get(key);
      if (member !== undefined) members.push(member);
    }
  }
  return `{${members.join(',')}}`;
}

function jsonMember(object: object, key: string): unknown {
  const field = Object.getOwnPropertyDescriptor(object, key);
  if (!(field?.enumerable && Object.hasOwn(field, 'value')))
    throw new NotJson('a member must be an own enumerable data property');
  return field.value;
}

/** The depth of what an array or an object holds. Throws when that is deeper than the limit. */
function enter(depth: number): number {
  if (depth >= MAX_JSON_DEPTH) throw new NotJson(TOO_DEEP);
  return depth + 1;
}

function jsonString(text: string, strict: boolean): string {
  if (strict && !text.isWellFormed()) throw new NotJson('a string has a lone surrogate');
  return JSON.stringify(text);
}

/** `NaN`, `Infinity` and `-Infinity` have no JSON text. */
function jsonNumber(value: number): string {
  if (!Number.isFinite(value)) throw new NotJson(`${value} is not valid JSON`);
  return JSON.stringify(value);
}

/** `JSON.stringify` leaves out such a member of an object, and writes `null` for such an item of an array. */
function isOmitted(value: unknown): boolean {
  return value === undefined || typeof value === 'function' || typeof value === 'symbol';
}

/** The kind of a value that is not JSON, with an indefinite article. */
function kindOf(value: unknown): string {
  if (typeof value !== 'object' || value === null) return withArticle(typeof value);
  try {
    const name: unknown = value.constructor?.name;
    if (typeof name === 'string' && name !== '') {
      return withArticle(name === 'Object' ? 'object' : name);
    }
  } catch {
    // A getter or a Proxy trap that throws gives no name.
  }
  return 'an object';
}

function withArticle(name: string): string {
  const lower = name.toLowerCase();
  const vowel = /^[aeiou]/.test(lower);
  const article = vowel && !/^(uint|uni|user)/.test(lower) ? 'an' : 'a';
  return `${article} ${name}`;
}
