import { BRAND, hidden, QUIET_BRAND, read } from './marks.js';
import type { ErrorInfo } from './types.js';
import { describeValue, errorMessage } from './util.js';

const MAX_CAUSE_DEPTH = 3;
/** The names of the errors of an aborted or timed-out operation: `fetch`, `AbortSignal.timeout`, an SDK. */
const STOPPED = ['AbortError', 'TimeoutError'];
/**
 * The `code` of an error whose connection failed, broke or timed out: Node.js and Bun sockets and
 * DNS, and undici, which is the `fetch` of Node.js.
 */
const NETWORK_CODES: readonly string[] = [
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EPIPE',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'UND_ERR_SOCKET',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
];

/**
 * An error that is about infrastructure (a timeout, an HTTP error, a reply that cannot be read), not
 * about quality: its trial ends in `error`.
 */
export function infrastructureError(message: string, options?: { cause?: unknown }): Error {
  const error = Object.assign(new Error(message, options), {
    name: 'InfrastructureError',
    [BRAND]: 'infrastructure',
  });
  // Not every runtime has it. It starts the stack at the caller, so that the first code frame in a
  // test runner points at the caller's code, not at this function.
  Error.captureStackTrace?.(error, infrastructureError);
  return error;
}

/**
 * True when a thrown value is about infrastructure, so that its trial ends in `error`: the value or
 * one of the first three causes behind it (the causes that a trial records) has the brand of
 * `infrastructureError`, has the name `AbortError` or `TimeoutError`, has an integer `status` or
 * `statusCode` from 400 to 599 (the error of an SDK for an HTTP error reply: a 401, a 404, a 429, a
 * 5xx), has the `code` of a network failure (`ECONNRESET`, `ECONNREFUSED`, `ETIMEDOUT`,
 * `ENOTFOUND`, ...), or is the `TypeError` "fetch failed" of the `fetch` of Node.js. It reads the
 * structure of the value, never its class, so it works for a second copy of a package and for an
 * error of another realm. Never throws.
 */
export function isInfrastructureError(value: unknown): boolean {
  let current = value;
  for (let depth = 0; depth <= MAX_CAUSE_DEPTH; depth++) {
    if (typeof current !== 'object' || current === null) return false;
    if (infrastructureShape(current)) return true;
    current = read(current, 'cause');
  }
  return false;
}

/**
 * True when a value that the task, a scorer, a set check or the test body threw is a failure of
 * quality: the trial (or the check) ends in `fail`, with the message of the value as the reason. A
 * value about infrastructure (`isInfrastructureError`), an error that core made about a mistake in
 * the use of trialkit (`misuse`), and the signal of `ctx.skip` are not: they end in `error` or `skip`.
 */
export function isFailure(value: unknown): boolean {
  return !(isInfrastructureError(value) || isMisuse(value) || isSkipSignal(value));
}

/**
 * The reason of a `fail` that a thrown value caused (`isFailure`): its `message`, or its name when
 * the message is empty. A value that is not an error gives its `describeValue` text. Never throws.
 */
export function failureReason(value: unknown): string {
  const message = errorMessage(value);
  if (message !== '') return message;
  const name = read(value, 'name');
  return typeof name === 'string' && name !== '' ? name : 'Error';
}

/** True for one error of a cause chain that is about infrastructure (see `isInfrastructureError`). */
function infrastructureShape(value: object): boolean {
  if (read(value, BRAND) === 'infrastructure' || read(value, QUIET_BRAND) === 'infrastructure') {
    return true;
  }
  const name = read(value, 'name');
  if (typeof name === 'string' && STOPPED.includes(name)) return true;
  if (name === 'TypeError' && read(value, 'message') === 'fetch failed') return true;
  const code = read(value, 'code');
  if (typeof code === 'string' && NETWORK_CODES.includes(code)) return true;
  return isErrorStatus(read(value, 'status')) || isErrorStatus(read(value, 'statusCode'));
}

/** The HTTP status of an error reply: 400 to 599. Such a reply is no answer of the model. */
function isErrorStatus(status: unknown): boolean {
  return typeof status === 'number' && Number.isInteger(status) && status >= 400 && status <= 599;
}

/**
 * An infrastructure error that no runner prints a brand for: the brand is a property that is not
 * enumerable, under a symbol. `isInfrastructureError` knows it. The adapters throw it for a case
 * that ended in `error`, so that the output says each thing once.
 */
export function quietInfrastructureError(message: string, cause?: unknown): Error {
  const error = new Error(message, cause === undefined ? undefined : { cause });
  Object.defineProperty(error, 'name', hidden('InfrastructureError'));
  Object.defineProperty(error, QUIET_BRAND, hidden('infrastructure'));
  return error;
}

/** True for an error that `misuse` marked, and for the `ErrorInfo` that `toErrorInfo` made of one. */
export function isMisuse(value: unknown): boolean {
  return read(value, QUIET_BRAND) === 'misuse';
}

/** Thrown by `ctx.skip()`; ends the case with the outcome `skip`. */
export function skipSignal(reason: string): Error {
  return Object.assign(new Error(reason), { name: 'Skip', [BRAND]: 'skip' });
}

export function isSkipSignal(value: unknown): value is Error {
  return read(value, BRAND) === 'skip';
}

/**
 * Describes any thrown value. Never throws, whatever the value is: a getter or a Proxy trap that
 * throws gives no value for its field. The description of an error that `misuse` marked has the
 * mark too, as a property that is not enumerable: no event and no JSON shows it.
 */
export function toErrorInfo(value: unknown, depth = 0): ErrorInfo {
  if (typeof value !== 'object' || value === null)
    return { name: 'Error', message: safeString(value) };
  const name = read(value, 'name');
  const message = read(value, 'message');
  const stack = read(value, 'stack');
  const cause = read(value, 'cause');
  const info: ErrorInfo = {
    name: typeof name === 'string' ? name : 'Error',
    message: typeof message === 'string' ? message : safeString(value),
    ...(typeof stack === 'string' && { stack }),
    ...(cause !== undefined && depth < MAX_CAUSE_DEPTH && { cause: toErrorInfo(cause, depth + 1) }),
  };
  if (isMisuse(value)) Object.defineProperty(info, QUIET_BRAND, hidden('misuse'));
  return info;
}

/** The whole text of a value, unclipped: a message should not lose the end of a thrown object. */
function safeString(value: unknown): string {
  try {
    const json = typeof value === 'object' && value !== null ? JSON.stringify(value) : undefined;
    return json ?? String(value);
  } catch {
    return describeValue(value);
  }
}
