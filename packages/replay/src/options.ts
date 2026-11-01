// Checks the options when `recordingFetch` or `replayFetch` is called, so that a mistake never waits
// for the first request.
import { describeValue, isPlainObject } from '@trialkit/core/util';

/** A header name, as RFC 9110 writes a token. */
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

/** The options object: `undefined`, or a plain object. */
export function optionsObject(options: unknown, who: string): Record<string, unknown> {
  if (options === undefined) return {};
  if (!isPlainObject(options)) {
    throw new TypeError(`${who}: options must be an object, got ${describeValue(options)}`);
  }
  return options;
}

/** Throws when a value that a caller gave, such as `fetch` or `save`, is not a function. */
export function checkFunction(value: unknown, name: string, who: string): void {
  if (typeof value !== 'function') {
    throw new TypeError(`${who}: ${name} must be a function, got ${describeValue(value)}`);
  }
}

/** The names of the `matchHeaders` option in lower case, without a repeat. An absent option names none. */
export function headerNames(value: unknown, who: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    throw new TypeError(
      `${who}: matchHeaders must be an array of header names, got ${describeValue(value)}`,
    );
  }
  const names = new Set<string>();
  for (const name of value as unknown[]) {
    if (typeof name !== 'string' || !HEADER_NAME.test(name)) {
      throw new TypeError(
        `${who}: matchHeaders must hold header names such as "x-tenant", got ${describeValue(name)}`,
      );
    }
    names.add(name.toLowerCase());
  }
  return [...names];
}
