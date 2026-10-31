import type { ErrorInfo } from './types.js';

// Brands are plain enumerable properties, not symbols or classes: they survive a second copy of
// this package (ESM and CommonJS builds), JSON, and the error serialization of test-runner workers.
const BRAND = 'trialkit';
const MAX_CAUSE_DEPTH = 3;

/** An error that is about infrastructure (a timeout, a 5xx), not about quality. */
export function infrastructureError(message: string, options?: { cause?: unknown }): Error {
  return Object.assign(new Error(message, options), {
    name: 'InfrastructureError',
    [BRAND]: 'infrastructure',
  });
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

/** Describes any thrown value. Never throws, whatever the value is. */
export function toErrorInfo(value: unknown, depth = 0): ErrorInfo {
  if (typeof value !== 'object' || value === null)
    return { name: 'Error', message: safeString(value) };
  const { name, message, stack, cause } = value as Record<string, unknown>;
  return {
    name: typeof name === 'string' ? name : 'Error',
    message: typeof message === 'string' ? message : safeString(value),
    ...(typeof stack === 'string' && { stack }),
    ...(cause !== undefined && depth < MAX_CAUSE_DEPTH && { cause: toErrorInfo(cause, depth + 1) }),
  };
}

function safeString(value: unknown): string {
  try {
    return typeof value === 'object' && value !== null ? JSON.stringify(value) : String(value);
  } catch {
    return Object.prototype.toString.call(value);
  }
}

function hasBrand(value: unknown, kind: string): boolean {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as Record<string, unknown>)[BRAND] === kind
  );
}
