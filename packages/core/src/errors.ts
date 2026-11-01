import type { ErrorInfo } from './types.js';
import { describeValue } from './util.js';

// Brands are plain enumerable properties, not symbols or classes: they survive a second copy of
// this package (ESM and CommonJS builds), JSON, and the error serialization of test-runner workers.
const BRAND = 'trialkit';
/**
 * The brand of the test error of an `error` case, the one exception: a runner prints the own
 * properties of an error, also the ones that are not enumerable (Vitest copies them into its
 * `Serialized Error` block). A symbol from the global registry survives a second copy of the
 * package, and no runner prints it. Nothing on the other side of a runner worker reads it.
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
 * throws gives no value for its field.
 */
export function toErrorInfo(value: unknown, depth = 0): ErrorInfo {
  if (typeof value !== 'object' || value === null)
    return { name: 'Error', message: safeString(value) };
  const name = read(value, 'name');
  const message = read(value, 'message');
  const stack = read(value, 'stack');
  const cause = read(value, 'cause');
  return {
    name: typeof name === 'string' ? name : 'Error',
    message: typeof message === 'string' ? message : safeString(value),
    ...(typeof stack === 'string' && { stack }),
    ...(cause !== undefined && depth < MAX_CAUSE_DEPTH && { cause: toErrorInfo(cause, depth + 1) }),
  };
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
