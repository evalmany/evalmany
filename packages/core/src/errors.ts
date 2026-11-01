import type { ErrorInfo } from './types.js';
import { describeValue } from './util.js';

// Brands are plain enumerable properties, not symbols or classes: they survive a second copy of
// this package (ESM and CommonJS builds), JSON, and the error serialization of test-runner workers.
const BRAND = 'trialkit';
/**
 * The brand of the errors that no runner may print: the test error of an `error` case, and an error
 * that core throws about a mistake in the use of trialkit. A runner prints the own properties of an
 * error, also the ones that are not enumerable (Vitest copies them into its `Serialized Error`
 * block). A symbol from the global registry survives a second copy of the package, and no runner
 * prints it. Nothing on the other side of a runner worker reads it.
 */
const QUIET_BRAND = Symbol.for(BRAND);
const MAX_CAUSE_DEPTH = 3;

/** An error that is about infrastructure (a timeout, a 5xx), not about quality. */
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

export function isInfrastructureError(value: unknown): boolean {
  return read(value, BRAND) === 'infrastructure' || read(value, QUIET_BRAND) === 'infrastructure';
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

/**
 * Marks an error that core throws about a mistake in the use of trialkit inside a trial, for example
 * a `run` call that the body did not await, an input that is not JSON, a scorer result that is not
 * valid, or a runner feature that does not combine with trials. The trial ends in `error`, as for
 * any error, but the test of the case fails with an error of this error's class, not with an
 * `InfrastructureError`: nothing is wrong with the infrastructure. `frames`, when given, replaces
 * the stack frames of the error, so that the runner points at the call in the user's code; an
 * empty string leaves no frame, and the test error then gets the frames of the declaring call.
 */
export function misuse<T extends Error>(error: T, frames?: string): T {
  Object.defineProperty(error, QUIET_BRAND, hidden('misuse'));
  if (frames !== undefined) {
    const header = `${error.name}: ${error.message}`;
    error.stack = frames === '' ? header : `${header}\n${frames}`;
  }
  return error;
}

/** True for an error that `misuse` marked, and for the `ErrorInfo` that `toErrorInfo` made of one. */
export function isMisuse(value: unknown): boolean {
  return read(value, QUIET_BRAND) === 'misuse';
}

/** A property that is not enumerable, as the own properties of a native error are. */
export function hidden(value: unknown): PropertyDescriptor {
  return { value, enumerable: false, writable: true, configurable: true };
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

/**
 * A property of a value, or `undefined`: for a value that is not an object, and when a getter or a
 * Proxy trap throws. It never throws.
 */
export function read(value: unknown, key: PropertyKey): unknown {
  if (typeof value !== 'object' || value === null) return undefined;
  try {
    return (value as Record<PropertyKey, unknown>)[key];
  } catch {
    return undefined;
  }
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
