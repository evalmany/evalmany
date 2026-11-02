// Helpers for trialkit packages and for custom scorers, so that no package needs its own copy.
// They use only ECMAScript and web APIs, so they run in every runtime. The package exports this
// file as `@trialkit/core/util`.
import { canonicalText, NotJson } from './json.js';
import { misuse } from './marks.js';

export { isPlainObject } from './json.js';

/**
 * JSON with object keys sorted by UTF-16 code units and ECMAScript number formatting, as in
 * RFC 8785 (JCS). Every implementation must give the same bytes, so dataset hashes compare.
 * Accepts JSON values only: plain objects, arrays, strings, finite numbers, booleans, null, and
 * objects with `toJSON` (such as `Date`). Anything else throws a `TypeError`: a lone surrogate, a
 * number that is not finite, a value that is not JSON, and a value that has more than 500 levels of
 * arrays and objects. The Python implementation gives the same reasons: `NaN is not valid JSON`,
 * `a string has a lone surrogate`, `nested deeper than 500 levels`.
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

const MAX_DESCRIBED = 200;

/**
 * Describes any value for an error message or a reason: its JSON text, clipped to 200 characters.
 * Never throws, whatever the value is: a `bigint`, a cycle, a getter or a Proxy that throws.
 */
export function describeValue(value: unknown): string {
  const text = jsonText(value);
  const chars = Array.from(text);
  return chars.length > MAX_DESCRIBED ? `${chars.slice(0, MAX_DESCRIBED).join('')}…` : text;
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

/** A number that is not finite, as the replacer of `jsonText` marks it in the text of JSON. */
const MARKED_NON_FINITE = /"\\u0000(NaN|-?Infinity)"/g;

function jsonText(value: unknown): string {
  try {
    if (typeof value === 'bigint') return `${value}n`;
    // JSON writes NaN and Infinity as null, which would hide the value that is wrong.
    if (typeof value === 'number') return String(value);
    // JSON.stringify throws on a bigint inside the value, and writes a number that is not finite as
    // null. The replacer writes a bigint as text, and marks such a number with a NUL character,
    // which the last step removes with the quotes.
    const json = JSON.stringify(value, (_key, member) => {
      if (typeof member === 'bigint') return `${member}n`;
      if (typeof member === 'number' && !Number.isFinite(member)) return `\u0000${member}`;
      return member;
    });
    return json?.replace(MARKED_NON_FINITE, '$1') ?? String(value);
  } catch {
    try {
      return Object.prototype.toString.call(value);
    } catch {
      return '[unprintable value]';
    }
  }
}
