import { BRAND, hidden, misuse, QUIET_BRAND, read } from './brands.js';
import { describeValue, errorMessage } from './text.js';
import type { ErrorInfo } from './types.js';

/** The internal abort reason of a suite's designed end, not caller cancellation. */
export class SuiteEnded extends Error {}

const MAX_CAUSE_DEPTH = 3;
const MAX_ERROR_VALUES = 64;
const USAGE_READ_CAUSE = Symbol.for('trialkit:usage-read-cause');
const REPORTED_ERROR_CLASS = Symbol('trialkit:reported-error-class');
/** Names used by fetch and common SDKs for timeouts, aborts and connection failures. */
const INFRASTRUCTURE_NAMES: readonly string[] = [
  'AbortError',
  'TimeoutError',
  'APIConnectionTimeoutError',
  'APIConnectionError',
  'APIUserAbortError',
  'APITimeoutError',
  'TimeoutException',
  'ReadTimeout',
  'ConnectTimeout',
  'WriteTimeout',
  'PoolTimeout',
  'ConnectError',
  'RemoteProtocolError',
  'ServerDisconnectedError',
  'ClientConnectorError',
];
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
 * An error for a mistake in the dataset or in the options of the caller, found while an eval runs:
 * a case without the `expected` value that a scorer needs, a picker that returns `undefined`. It is
 * a `TypeError` that core knows: the trial ends in `error`, not in `fail`, because nothing is wrong
 * with the answer under test, and the test of the case in a runner keeps the class `TypeError`.
 * Any other error that a scorer throws is a `fail`, with its message as the reason. `cause`, when
 * given, is the `cause` of the error.
 */
export function misuseError(message: string, options?: { cause?: unknown }): TypeError {
  const error = misuse(new TypeError(message, options));
  // Not every runtime has it. It starts the stack at the caller, so that the first code frame in a
  // test runner points at the code that found the mistake, not at this function.
  Error.captureStackTrace?.(error, misuseError);
  return error;
}

type ErrorLink = { value: unknown; depth: number };

/**
 * True for an infrastructure signal on the value or a linked error. The breadth-first walk follows
 * `cause`, `lastError` and `errors` up to three links and at most 64 values. It checks brands, SDK
 * class and error names, exhausted retry errors, network codes, HTTP statuses on the value or its
 * response, and Node's `TypeError: fetch failed`. It never imports SDKs and never throws.
 */
export function isInfrastructureError(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return false;
  const reported = read(value, REPORTED_ERROR_CLASS);
  if (reported !== undefined) return reported === 'infrastructure';
  if (infrastructureShape(value)) return true;
  const pending: ErrorLink[] = [{ value, depth: 0 }];
  const seen = new Set<object>();
  seen.add(value);
  appendLinkedErrors(value, 1, pending);
  for (const { value: current, depth } of pending) {
    if (typeof current !== 'object' || current === null || seen.has(current)) continue;
    seen.add(current);
    if (infrastructureShape(current)) return true;
    if (depth < MAX_CAUSE_DEPTH) appendLinkedErrors(current, depth + 1, pending);
  }
  return false;
}

function appendLinkedErrors(value: object, depth: number, pending: ErrorLink[]): void {
  const cause = read(value, 'cause');
  if (cause != null && pending.length < MAX_ERROR_VALUES) pending.push({ value: cause, depth });
  const lastError = read(value, 'lastError');
  if (lastError != null && pending.length < MAX_ERROR_VALUES) {
    pending.push({ value: lastError, depth });
  }
  const errors = read(value, 'errors');
  let length = 0;
  try {
    if (Array.isArray(errors)) {
      const size = read(errors, 'length');
      if (typeof size === 'number' && Number.isSafeInteger(size) && size >= 0) length = size;
    }
  } catch {
    // A revoked proxy is not a readable array.
  }
  for (let item = 0; item < length && pending.length < MAX_ERROR_VALUES; item++) {
    pending.push({ value: read(errors, item), depth });
  }
}

/**
 * True when a value that the task, a scorer, a set check or the test body threw is a failure of
 * quality: the trial (or the check) ends in `fail`, with the message of the value as the reason. A
 * value about infrastructure (`isInfrastructureError`), an error that core made about a mistake in
 * the use of trialkit (`misuse`), and the signal of `ctx.skip` are not: they end in `error` or `skip`.
 */
export function isFailure(value: unknown): boolean {
  return !(isMisuse(value) || isSkipSignal(value) || isInfrastructureError(value));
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

/** True for one value of the error graph, without its linked errors. */
function infrastructureShape(value: object): boolean {
  if (read(value, BRAND) === 'infrastructure' || read(value, QUIET_BRAND) === 'infrastructure') {
    return true;
  }
  const name = read(value, 'name');
  if (isInfrastructureName(name, value) || isInfrastructureName(constructorName(value), value)) {
    return true;
  }
  if (name === 'TypeError' && read(value, 'message') === 'fetch failed') return true;
  const code = read(value, 'code');
  if (typeof code === 'string' && NETWORK_CODES.includes(code)) return true;
  const response = read(value, 'response');
  return (
    isErrorStatus(read(value, 'status')) ||
    isErrorStatus(read(value, 'statusCode')) ||
    isErrorStatus(read(response, 'status')) ||
    isErrorStatus(read(response, 'statusCode'))
  );
}

function isInfrastructureName(name: unknown, value: object): boolean {
  if (typeof name !== 'string') return false;
  if (INFRASTRUCTURE_NAMES.includes(name)) return true;
  return (
    (name === 'RetryError' || name === 'AI_RetryError') &&
    read(value, 'reason') === 'maxRetriesExceeded'
  );
}

function constructorName(value: object): unknown {
  const errorType = read(value, 'constructor');
  try {
    return typeof errorType === 'function' ? errorType.name : undefined;
  } catch {
    return undefined;
  }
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
  if (read(value, REPORTED_ERROR_CLASS) === 'misuse') return true;
  return read(value, QUIET_BRAND) === 'misuse';
}

/** Thrown by `ctx.skip()`; ends the case with the outcome `skip`. */
export function skipSignal(reason: string): Error {
  return Object.assign(new Error(reason), { name: 'Skip', [BRAND]: 'skip' });
}

export function isSkipSignal(value: unknown): value is Error {
  return read(value, BRAND) === 'skip';
}

/** Record a safe cause but leave the original thrown value available to JavaScript callers. */
export function throwUnreadableUsage(cause: unknown, source: unknown): never {
  const other = typeof cause === 'object' && cause !== null && cause !== source ? cause : undefined;
  if (other !== undefined && ownData(other, QUIET_BRAND) === 'misuse') throw cause;
  const given = other === undefined ? undefined : ownData(other, 'message');
  const message = typeof given === 'string' ? given : 'an unreadable thrown value';
  const error = misuse(
    new TypeError(`addUsage: usage could not be read (${message}); pass readable usage fields`, {
      cause,
    }),
  );
  Object.defineProperty(error, USAGE_READ_CAUSE, hidden(message));
  throw error;
}

function ownData(value: object, key: string | symbol): unknown {
  try {
    const field = Object.getOwnPropertyDescriptor(value, key);
    return field !== undefined && Object.hasOwn(field, 'value') ? field.value : undefined;
  } catch {
    return undefined;
  }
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
  const original = read(value, 'cause');
  const misused = isMisuse(value);
  const recorded = misused ? ownData(value, USAGE_READ_CAUSE) : undefined;
  let cause: ErrorInfo | undefined;
  if (depth < MAX_CAUSE_DEPTH) {
    if (typeof recorded === 'string') cause = { name: 'Error', message: recorded };
    else if (original !== undefined) cause = toErrorInfo(original, depth + 1);
  }
  const info: ErrorInfo = {
    name: typeof name === 'string' ? name : 'Error',
    message: typeof message === 'string' ? message : safeString(value),
    ...(typeof stack === 'string' && { stack }),
    ...(cause !== undefined && { cause }),
  };
  if (misused) Object.defineProperty(info, QUIET_BRAND, hidden('misuse'));
  return info;
}

/** A native error from what a trial recorded about an error, with its stack and its causes. */
export function errorFrom(
  { name, message, stack, cause }: ErrorInfo,
  classification?: 'failure' | 'infrastructure' | 'misuse',
): Error {
  const error = new Error(message, cause && { cause: errorFrom(cause) });
  if (name !== 'Error') Object.defineProperty(error, 'name', hidden(name));
  error.stack = stack ?? `${name}: ${message}`;
  if (classification !== undefined)
    Object.defineProperty(error, REPORTED_ERROR_CLASS, hidden(classification));
  return error;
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
