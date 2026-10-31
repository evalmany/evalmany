import type { ErrorInfo } from './types.js';

// Brands are plain enumerable properties, not symbols or classes: they survive a second copy of
// this package (ESM and CommonJS builds), JSON, and the error serialization of test-runner workers.
const BRAND = 'trialkit';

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

export function toErrorInfo(value: unknown): ErrorInfo {
  if (value instanceof Error) return { name: value.name, message: value.message };
  if (typeof value === 'object' && value !== null && 'message' in value) {
    const { name, message } = value as { name?: unknown; message: unknown };
    return { name: typeof name === 'string' ? name : 'Error', message: String(message) };
  }
  return { name: 'Error', message: String(value) };
}

function hasBrand(value: unknown, kind: string): boolean {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as Record<string, unknown>)[BRAND] === kind
  );
}
