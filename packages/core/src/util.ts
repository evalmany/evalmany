// Helpers for trialkit packages and for custom scorers, so that no package needs its own copy.
// They use only ECMAScript and web APIs, so they run in every runtime. The package exports this
// file as `@trialkit/core/util`.
import { describeValue } from './describe.js';
import { canonicalText, isPlainObject, NotJson } from './json.js';
import { misuse } from './marks.js';

export { describeValue } from './describe.js';
export { isPlainObject } from './json.js';
export {
  formatLogs,
  isLogEntry,
  LOG_ATTACHMENT,
  type LogEntry,
  MAX_LOG_BYTES,
  MAX_LOGS,
} from './logs.js';
export { validateSpans } from './spans.js';

/** Remove ECMAScript whitespace, including U+FEFF but not U+0085 or U+001C–U+001F. */
export function trimText(value: string): string {
  return value.trim();
}

/**
 * JSON with object keys sorted by UTF-16 code units and ECMAScript number formatting, as in
 * RFC 8785 (JCS). Every implementation must give the same bytes, so dataset hashes compare.
 * Accepts JSON values only: plain objects, arrays, strings, finite numbers, booleans, null, and
 * objects with `toJSON` (such as `Date`). Anything else throws a `TypeError`: a lone surrogate, a
 * number that is not finite, a cycle, a value that is not JSON, and a value that has more than 500
 * levels of arrays and objects. The Python implementation gives the same reasons:
 * `NaN is not valid JSON`, `a string has a lone surrogate`, `a value contains a cycle`,
 * `nested deeper than 500 levels`.
 */
export function canonicalJson(value: unknown): string {
  try {
    return canonicalText(value);
  } catch (error) {
    if (error instanceof NotJson) throw new TypeError(`canonicalJson: ${error.reason}`);
    throw error;
  }
}

/** The SHA-256 of the UTF-8 bytes of the text: 64 lowercase hex digits, with no prefix. */
export async function sha256Hex(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * The levels of arrays and objects in a JSON value: none for a scalar, one for `[]` and two for
 * `[[]]`. It counts with a list of its own, so a value that is deeper than the stack cannot break
 * it. The Python implementation is `json_levels`.
 */
export function jsonLevels(value: unknown): number {
  let deepest = 0;
  const pending: [unknown, number][] = [[value, 1]];
  for (let item = pending.pop(); item !== undefined; item = pending.pop()) {
    const [current, level] = item;
    const members = membersOf(current);
    if (members !== undefined) {
      deepest = Math.max(deepest, level);
      for (const member of members) pending.push([member, level + 1]);
    }
  }
  return deepest;
}

/** The items of an array or the values of a plain object, and nothing for any other value. */
function membersOf(value: unknown): unknown[] | undefined {
  if (Array.isArray(value)) return value;
  return isPlainObject(value) ? Object.values(value) : undefined;
}

/**
 * The message of a thrown value: its `message` when that is a string, else `describeValue(value)`.
 * It reads the value, not its class, so it also works for an error from another realm (a `vm`
 * context, Jest, Vitest `vmThreads`), where `instanceof Error` is `false`. Never throws.
 */
export function errorMessage(value: unknown): string {
  try {
    if (
      typeof value === 'object' &&
      value !== null &&
      'message' in value &&
      typeof value.message === 'string'
    ) {
      return value.message;
    }
  } catch {
    // A getter or a Proxy trap that throws gives no message.
  }
  return describeValue(value);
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
