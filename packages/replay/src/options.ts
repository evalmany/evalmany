// Checks the options when `recordingFetch` or `replayFetch` is called, so that a mistake never waits
// for the first request.
import { rejectUnknownKeys } from '@trialkit/core/internal';
import { describeValue, errorMessage, isPlainObject, misuseError } from '@trialkit/core/util';
import { isCredentialName, queryKey } from './credentials.js';
import { isHeaderToken } from './headers.js';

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
    const message = errorMessage(cause);
    throw misuseError(message.endsWith('?') ? message : `${message}. Remove the unknown option.`, {
      cause,
    });
  }
  return options;
}

/** Throws when a value that a caller gave, such as `fetch` or `save`, is not a function. */
export function checkFunction(value: unknown, name: string, who: string): void {
  if (typeof value !== 'function') {
    throw misuseError(`${who}: ${name} must be a function, got ${describeValue(value)}`);
  }
}

/** Optional non-empty recording instructions for replay errors. */
export function checkHint(hint: unknown, who: string): string | undefined {
  if (hint === undefined) return undefined;
  if (typeof hint !== 'string' || hint.trim() === '') {
    throw misuseError(`${who}: hint must be a non-empty string, got ${describeValue(hint)}`);
  }
  return hint;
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
    if (typeof name !== 'string' || !isHeaderToken(name)) {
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
 * The paths of the `redactBody` option, each split into its keys and indexes. An absent option
 * names none.
 */
export function redactedPaths(value: unknown, who: string): readonly (readonly string[])[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    throw misuseError(
      `${who}: redactBody must be an array of JSON paths, got ${describeValue(value)}`,
    );
  }
  const paths: string[][] = [];
  for (let index = 0; index < value.length; index++) {
    const path: unknown = value[index];
    const segments = typeof path === 'string' ? path.split('.') : [];
    if (segments.length === 0 || segments.includes('')) {
      throw misuseError(
        `${who}: redactBody must hold JSON paths such as "metadata.request_id", got ${describeValue(path)} at index ${index}`,
      );
    }
    paths.push(segments);
  }
  return paths;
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
