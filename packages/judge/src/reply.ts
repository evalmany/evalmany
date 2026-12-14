import { infrastructureError, type ModelReply, type TokenUsage } from '@trialkit/core';
import { plainJsonContainerKind } from '@trialkit/core/internal';
import { describeValue, errorMessage, isPlainObject, trimText } from '@trialkit/core/util';

const METERED_RESPONSE = Symbol.for('trialkit:metered-response-error');

/** A rejected provider response can still report the usage it consumed. */
export class MeteredResponseError extends Error {
  readonly usage: TokenUsage | undefined;

  constructor(cause: unknown, usage: TokenUsage | undefined) {
    const message = errorMessage(cause);
    super(message, { cause: infrastructureError(message, { cause }) });
    Object.defineProperty(this, METERED_RESPONSE, { value: true });
    this.usage = usage;
    this.name = 'InfrastructureError';
  }
}

/** Recognize rejections from either build without reading properties on an unbranded error. */
export function isMeteredResponseError(value: unknown): value is { readonly usage?: unknown } {
  if (typeof value !== 'object' || value === null) return false;
  try {
    return Object.getOwnPropertyDescriptor(value, METERED_RESPONSE)?.value === true;
  } catch {
    return false;
  }
}

export interface Verdict {
  reason: string;
  pass: boolean;
}

export interface Choice {
  reason: string;
  label: string;
  /** The score of the label. */
  value: number;
}

// One surrounding fence, as models often write it. Nothing else around the JSON is accepted.
const JSON_FENCE = /^```(?:json)?[ \t]*\r?\n([\s\S]*)\r?\n[ \t]*```$/;

/**
 * Reads `{ reason, pass }`. The fields must be exactly these two, with these types.
 * Anything else throws an infrastructure error, so the trial ends in `error`, never in `pass`.
 */
export function parseVerdict(reply: ModelReply): Verdict {
  const { reason, pass } = readFields(reply, ['reason', 'pass']);
  if (typeof reason !== 'string')
    throw unreadable(`"reason" must be a string, got ${describeValue(reason)}`);
  if (typeof pass !== 'boolean')
    throw unreadable(`"pass" must be a boolean, got ${describeValue(pass)}`);
  return { reason, pass };
}

/** Reads `{ reason, label }`. The label must be one of the labels in `scores`. */
export function parseChoice(reply: ModelReply, scores: ReadonlyMap<string, number>): Choice {
  const { reason, label } = readFields(reply, ['reason', 'label']);
  if (typeof reason !== 'string')
    throw unreadable(`"reason" must be a string, got ${describeValue(reason)}`);
  const value = typeof label === 'string' ? scores.get(label) : undefined;
  if (typeof label !== 'string' || value === undefined) {
    const labels = Array.from(scores.keys(), (name) => JSON.stringify(name)).join(', ');
    throw unreadable(`"label" must be one of ${labels}, got ${describeValue(label)}`);
  }
  return { reason, label, value };
}

export interface MatchSelection {
  mode: 'one' | 'all';
  fields: Readonly<Record<string, string | undefined>>;
}

export interface LabelMatch {
  label: string;
  field: string;
  quote: string;
  found: boolean;
}

/** A quote can need review without making the whole classification unreadable. */
export function parseMatches(
  reply: ModelReply,
  scores: ReadonlyMap<string, number>,
  { mode, fields: sources }: MatchSelection,
): { reason: string; matches: LabelMatch[] } {
  const { reason, matches } = readFields(reply, ['reason', 'matches']);
  if (typeof reason !== 'string')
    throw unreadable(`"reason" must be a string, got ${describeValue(reason)}`);
  if (!Array.isArray(matches)) throw unreadable('"matches" must be an array');
  if (mode === 'one' && matches.length > 1)
    throw unreadable('"matches" must contain at most one label');
  const byLabel = new Map<string, LabelMatch>();
  for (const [index, item] of matches.entries()) {
    const match = readMatch(item, `matches[${index}]`, scores, sources);
    if (byLabel.has(match.label)) {
      throw unreadable(`matches[${index}] has duplicate label ${describeValue(match.label)}`);
    }
    byLabel.set(match.label, match);
  }
  const ordered: LabelMatch[] = [];
  for (const label of scores.keys()) {
    const match = byLabel.get(label);
    if (match) ordered.push(match);
  }
  return { reason, matches: ordered };
}

function readMatch(
  item: unknown,
  where: string,
  scores: ReadonlyMap<string, number>,
  sources: MatchSelection['fields'],
): LabelMatch {
  if (!isPlainObject(item)) throw unreadable(`${where} must be an object`);
  const problem = fieldsProblem(item, ['label', 'field', 'quote']);
  if (problem) throw unreadable(`${where} ${problem}`);
  const { label, field, quote } = item;
  if (typeof label !== 'string' || !scores.has(label)) {
    throw unreadable(`${where} has unknown label ${describeValue(label)}`);
  }
  if (typeof field !== 'string' || !Object.hasOwn(sources, field) || sources[field] === undefined) {
    throw unreadable(`${where} must cite a selected field, got ${describeValue(field)}`);
  }
  if (typeof quote !== 'string' || !quote.isWellFormed() || !trimText(quote)) {
    throw unreadable(`${where}.quote must be nonblank, well-formed text`);
  }
  return { label, field, quote, found: sources[field].includes(quote) };
}

/** Reads exactly `{ reason, grade }`, with an integer grade from 1 through 10. */
export function parseGrade(reply: ModelReply): { reason: string; grade: number } {
  const { reason, grade } = readFields(reply, ['reason', 'grade']);
  if (typeof reason !== 'string')
    throw unreadable(`"reason" must be a string, got ${describeValue(reason)}`);
  if (typeof grade !== 'number' || !Number.isInteger(grade) || grade < 1 || grade > 10)
    throw unreadable(`"grade" must be an integer from 1 to 10, got ${describeValue(grade)}`);
  return { reason, grade };
}

function readFields(reply: ModelReply, names: readonly string[]): Record<string, unknown> {
  const object = readObject(reply.text, reply.json, 'judge');
  const problem = fieldsProblem(object, names);
  if (problem !== undefined) throw unreadable(problem);
  return object;
}

export function readTextField<K extends keyof ModelReply>(
  reply: ModelReply,
  field: K,
  subject: string,
): ModelReply[K] {
  try {
    return reply[field];
  } catch (cause) {
    throw replyUnreadable(subject, `cannot read ${field}: ${errorMessage(cause)}`, cause);
  }
}

/** Check the envelope before a caller reads any usage or payload. */
export function readTextEnvelope(reply: ModelReply, subject: string): ModelReply {
  if (typeof reply !== 'object' || reply === null)
    throw replyUnreadable(subject, 'expected a model reply object');
  const text = readTextField(reply, 'text', subject);
  if (typeof text !== 'string') throw replyUnreadable(subject, 'text must be a string');
  const model = readTextField(reply, 'model', subject);
  if (typeof model !== 'string' || model === '')
    throw replyUnreadable(subject, 'model must be a nonempty string');
  return { text, model };
}

/** Read the reply object, requiring agreement when the client supplies both representations. */
export function readObject(text: string, json: unknown, subject: string): Record<string, unknown> {
  if (json == null) return readTextObject(text, subject);
  const parsed = text === '' ? undefined : readTextObject(text, subject);
  if (!isPlainObject(json))
    throw replyUnreadable(subject, 'structured output is not a JSON object');
  if (parsed !== undefined) {
    let matches: boolean;
    try {
      matches = sameJson(parsed, json);
    } catch (cause) {
      throw replyUnreadable(subject, 'cannot compare reply payloads', cause);
    }
    if (!matches) throw replyUnreadable(subject, 'text and structured output must match');
    return parsed;
  }
  return json;
}

/** Walk only the parsed tree. The untrusted payload can share objects or contain cycles. */
function sameJson(parsed: object, structured: object): boolean {
  const pending: [unknown, unknown][] = [[parsed, structured]];
  for (let pair = pending.pop(); pair !== undefined; pair = pending.pop()) {
    const [left, right] = pair;
    if (left === right) continue;
    if (left === null || typeof left !== 'object' || right === null || typeof right !== 'object')
      return false;
    if (!compareMembers(left, right, pending)) return false;
  }
  return true;
}

function compareMembers(left: object, right: object, pending: [unknown, unknown][]): boolean {
  const array = Array.isArray(left);
  if (plainJsonContainerKind(right) !== (array ? 'array' : 'object')) return false;
  if (array && Object.getOwnPropertyDescriptor(right, 'length')?.value !== left.length)
    return false;
  const keys = Reflect.ownKeys(left);
  if (keys.length !== Reflect.ownKeys(right).length) return false;
  for (const key of keys) {
    const field = Object.getOwnPropertyDescriptor(right, key);
    if (!(field && Object.hasOwn(field, 'value'))) return false;
    if (field.enumerable !== (!array || key !== 'length')) return false;
    pending.push([Reflect.get(left, key), field.value]);
  }
  return true;
}

function readTextObject(text: string, subject: string): Record<string, unknown> {
  const trimmed = trimText(text);
  let value: unknown;
  try {
    value = JSON.parse(JSON_FENCE.exec(trimmed)?.[1] ?? trimmed);
  } catch (cause) {
    throw replyUnreadable(subject, `the reply is not valid JSON: ${describeValue(trimmed)}`, cause);
  }
  if (!isPlainObject(value)) {
    throw replyUnreadable(subject, `the reply is not a JSON object: ${describeValue(trimmed)}`);
  }
  return value;
}

/**
 * Says what is wrong when the object has other fields than `names`: the missing ones first, then
 * the unexpected ones. Nothing when it has exactly these fields.
 */
export function fieldsProblem(
  object: Record<string, unknown>,
  names: readonly string[],
): string | undefined {
  const missing = names.filter((name) => !Object.hasOwn(object, name));
  if (missing.length > 0) return `missing ${fields(missing)}`;
  const extra = Object.keys(object).filter((name) => !names.includes(name));
  if (extra.length > 0) return `unexpected ${fields(extra)}`;
  return undefined;
}

function fields(names: readonly string[]): string {
  const list = names.map((name) => JSON.stringify(name)).join(', ');
  return `${names.length === 1 ? 'field' : 'fields'} ${list}`;
}

function unreadable(detail: string, cause?: unknown): Error {
  return replyUnreadable('judge', detail, cause);
}

/** The error of a reply that cannot be read. It is about infrastructure: never a verdict or a case. */
export function replyUnreadable(subject: string, detail: string, cause?: unknown): Error {
  const message = `${subject} reply unreadable: ${detail}`;
  return infrastructureError(message, cause === undefined ? undefined : { cause });
}

/**
 * The error of a model call that rejected. It is about infrastructure whatever the model client
 * threw: an HTTP error, an abort, a plain `Error` that has no `status` and no `code`, or a value
 * that is not an error. Core would sort a plain `Error` as a failure of quality, and a model that
 * is down must never lower a pass rate. The error that the call threw is the `cause`.
 * `subject` names the caller in the message: `judge`.
 */
export function modelCallFailed(subject: string, cause: unknown): Error {
  const message = `${subject} model call failed: ${errorMessage(cause)}`;
  return infrastructureError(message, cause === undefined ? undefined : { cause });
}
