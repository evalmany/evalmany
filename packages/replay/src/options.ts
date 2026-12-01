// Checks the options when `recordingFetch` or `replayFetch` is called, so that a mistake never waits
// for the first request.
import { rejectUnknownKeys } from '@trialkit/core/internal';
import { describeValue, errorMessage, isPlainObject, misuseError } from '@trialkit/core/util';
import { isCredentialName, queryKey } from './credentials.js';

/** A header name, as RFC 9110 writes a token. */
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

/** The options object: `undefined`, or a plain object with no key but `names`. */
export function optionsObject(
  options: unknown,
  who: string,
  names: readonly string[],
): Record<string, unknown> {
  if (options === undefined) return {};
  if (!isPlainObject(options)) {
    throw misuseError(`${who}: options must be an object, got ${describeValue(options)}`);
  }
  try {
    rejectUnknownKeys(who, options, names);
  } catch (cause) {
    throw misuseError(errorMessage(cause), { cause });
  }
  return options;
}

/** Throws when a value that a caller gave, such as `fetch` or `save`, is not a function. */
export function checkFunction(value: unknown, name: string, who: string): void {
  if (typeof value !== 'function') {
    throw misuseError(`${who}: ${name} must be a function, got ${describeValue(value)}`);
  }
}

/** The way that `recordingFetch` handles a request that the cassette already holds. */
export function recordingMode(value: unknown, who: string): 'record' | 'auto' {
  if (value === undefined) return 'record';
  if (value === 'record' || value === 'auto') return value;
  throw misuseError(`${who}: mode must be "record" or "auto", got ${describeValue(value)}`);
}

/**
 * The names of the `matchHeaders` option in lower case, without a repeat. An absent option names
 * none. A header that holds a credential is refused: the cassette keeps the value of each header
 * that the option names.
 */
export function headerNames(value: unknown, who: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    throw misuseError(
      `${who}: matchHeaders must be an array of header names, got ${describeValue(value)}`,
    );
  }
  const names = new Set<string>();
  for (const name of value as unknown[]) {
    if (typeof name !== 'string' || !HEADER_NAME.test(name)) {
      throw misuseError(
        `${who}: matchHeaders must hold header names such as "x-tenant", got ${describeValue(name)}`,
      );
    }
    if (isCredentialName(name)) {
      throw misuseError(
        `${who}: matchHeaders must not name a header that holds a credential, got ${describeValue(name)}. The cassette keeps the value of each header that it names.`,
      );
    }
    names.add(name.toLowerCase());
  }
  return [...names];
}

/**
 * The keys (see `queryKey`) of the query parameters that the `redactQuery` option names. An absent
 * option names none.
 */
export function redactedNames(value: unknown, who: string): ReadonlySet<string> {
  if (value === undefined) return new Set();
  if (!Array.isArray(value)) {
    throw misuseError(
      `${who}: redactQuery must be an array of query parameter names, got ${describeValue(value)}`,
    );
  }
  const keys = new Set<string>();
  for (const name of value as unknown[]) {
    if (typeof name !== 'string' || queryKey(name) === '') {
      throw misuseError(
        `${who}: redactQuery must hold query parameter names such as "key", got ${describeValue(name)}`,
      );
    }
    keys.add(queryKey(name));
  }
  return keys;
}
