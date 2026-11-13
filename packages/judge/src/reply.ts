import { infrastructureError, type ModelClient, type ModelReply } from '@trialkit/core';
import { describeValue, errorMessage, isPlainObject, trimText } from '@trialkit/core/util';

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
const JSON_FENCE = /^```json[ \t]*\r?\n([\s\S]*)\r?\n[ \t]*```$/;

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

function readFields(reply: ModelReply, names: readonly string[]): Record<string, unknown> {
  const object = readObject(reply, 'judge');
  const problem = fieldsProblem(object, names);
  if (problem !== undefined) throw unreadable(problem);
  return object;
}

/**
 * The structured output when it is an object, else the reply text as JSON. Anything else throws an
 * infrastructure error `<subject> reply unreadable: ...`, with the parse error as its cause.
 */
export function readObject(reply: ModelReply, subject: string): Record<string, unknown> {
  if (isPlainObject(reply.json)) return reply.json;
  const text = typeof reply.text === 'string' ? trimText(reply.text) : '';
  let value: unknown;
  try {
    value = JSON.parse(JSON_FENCE.exec(text)?.[1] ?? text);
  } catch (cause) {
    throw replyUnreadable(subject, `the reply is not valid JSON: ${describeValue(text)}`, cause);
  }
  if (!isPlainObject(value)) {
    throw replyUnreadable(subject, `the reply is not a JSON object: ${describeValue(text)}`);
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

/** True for an object with a string `id` and a `generate` function: what a caller of the model needs. */
export function isModelClient(value: unknown): value is ModelClient {
  return (
    typeof value === 'object' &&
    value !== null &&
    'id' in value &&
    typeof value.id === 'string' &&
    'generate' in value &&
    typeof value.generate === 'function'
  );
}

/** Shared judge/generation temperature rule; unset means no request field. */
export function temperatureOption(subject: string, value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value === 'number' && value >= 0 && value <= 2) return value;
  throw new RangeError(
    `${subject}: temperature must be a number from 0 to 2, got ${describeValue(value)}`,
  );
}
