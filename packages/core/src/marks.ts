// The marks on errors: the brands and the helpers that set and read them. It imports nothing, so
// `errors.ts` and `util.ts` can both import it without a cycle.

// Brands are plain enumerable properties, not symbols or classes: they survive a second copy of
// this package (ESM and CommonJS builds), JSON, and the error serialization of test-runner workers.
export const BRAND = 'trialkit';
/**
 * The brand of the errors that no runner may print: the test error of an `error` case, and an error
 * that core throws about a mistake in the use of trialkit. A runner prints the own properties of an
 * error, also the ones that are not enumerable (Vitest copies them into its `Serialized Error`
 * block). A symbol from the global registry survives a second copy of the package, and no runner
 * prints it. Nothing on the other side of a runner worker reads it.
 */
export const QUIET_BRAND = Symbol.for(BRAND);

/** A property that is not enumerable, as the own properties of a native error are. */
export function hidden(value: unknown): PropertyDescriptor {
  return { value, enumerable: false, writable: true, configurable: true };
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
