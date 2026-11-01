import type { ErrorInfo } from './types.js';
import { describeValue } from './util.js';

// Brands are plain enumerable properties, not symbols or classes: they survive a second copy of
// this package (ESM and CommonJS builds), JSON, and the error serialization of test-runner workers.
const BRAND = 'trialkit';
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
  return hasBrand(value, 'infrastructure');
}

/** Thrown by `ctx.skip()`; ends the case with the outcome `skip`. */
export function skipSignal(reason: string): Error {
  return Object.assign(new Error(reason), { name: 'Skip', [BRAND]: 'skip' });
}

export function isSkipSignal(value: unknown): value is Error {
  return hasBrand(value, 'skip');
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

function read(value: object, key: string): unknown {
  try {
    return (value as Record<string, unknown>)[key];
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

function hasBrand(value: unknown, kind: string): boolean {
  return typeof value === 'object' && value !== null && read(value, BRAND) === kind;
}
