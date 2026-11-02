import { infrastructureError, type ModelReply } from '@trialkit/core';
import { describeValue, errorMessage, isPlainObject } from '@trialkit/core/util';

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
  const object = readObject(reply);
  const missing = names.filter((name) => !Object.hasOwn(object, name));
  if (missing.length > 0) throw unreadable(`missing ${fields(missing)}`);
  const extra = Object.keys(object).filter((name) => !names.includes(name));
  if (extra.length > 0) throw unreadable(`unexpected ${fields(extra)}`);
  return object;
}

/** The structured output when it is an object, else the reply text as JSON. */
function readObject(reply: ModelReply): Record<string, unknown> {
  if (isPlainObject(reply.json)) return reply.json;
  const text = typeof reply.text === 'string' ? reply.text.trim() : '';
  let value: unknown;
  try {
    value = JSON.parse(JSON_FENCE.exec(text)?.[1] ?? text);
  } catch (cause) {
    throw unreadable(`the reply is not valid JSON: ${describeValue(text)}`, cause);
  }
  if (!isPlainObject(value))
    throw unreadable(`the reply is not a JSON object: ${describeValue(text)}`);
  return value;
}

function fields(names: readonly string[]): string {
  const list = names.map((name) => JSON.stringify(name)).join(', ');
  return `${names.length === 1 ? 'field' : 'fields'} ${list}`;
}

function unreadable(detail: string, cause?: unknown): Error {
  const message = `judge reply unreadable: ${detail}`;
  return infrastructureError(message, cause === undefined ? undefined : { cause });
}

/**
 * The error of a model call that rejected. It is about infrastructure whatever the model client
 * threw: an HTTP error, an abort, a plain `Error` that has no `status` and no `code`, or a value
 * that is not an error. Core would sort a plain `Error` as a failure of quality, and a model that
 * is down must never lower a pass rate. The error that the call threw is the `cause`.
 */
export function modelCallFailed(cause: unknown): Error {
  const message = `judge model call failed: ${errorMessage(cause)}`;
  return infrastructureError(message, cause === undefined ? undefined : { cause });
}
