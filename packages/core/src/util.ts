// Helpers for trialkit packages and for custom scorers, so that no package needs its own copy.
// They use only ECMAScript and web APIs, so they run in every runtime. The package exports this
// file as `@trialkit/core/util`.

/**
 * JSON with object keys sorted by UTF-16 code units and ECMAScript number formatting, as in
 * RFC 8785 (JCS). Every implementation must give the same bytes, so dataset hashes compare.
 * Accepts JSON values only: plain objects, arrays, strings, finite numbers, booleans, null, and
 * objects with `toJSON` (such as `Date`). Anything else, a lone surrogate included, throws a TypeError.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'string') return jsonString(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError(`canonicalJson: ${value} is not valid JSON`);
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    // Array.from visits holes too, which `map` would skip.
    return `[${Array.from(value, (item) => (isOmitted(item) ? 'null' : canonicalJson(item))).join(',')}]`;
  }
  if (typeof value === 'object') {
    if ('toJSON' in value && typeof value.toJSON === 'function')
      return canonicalJson(value.toJSON());
    if (isPlainObject(value)) {
      const members = Object.keys(value)
        .filter((key) => !isOmitted(value[key]))
        .sort()
        .map((key) => `${jsonString(key)}:${canonicalJson(value[key])}`);
      return `{${members.join(',')}}`;
    }
  }
  const kind =
    typeof value === 'object' ? Object.prototype.toString.call(value) : `a ${typeof value}`;
  throw new TypeError(`canonicalJson: ${kind} is not a JSON value`);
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
 * True for an object made by `{}`, `Object.create(null)` or `JSON.parse`, also when the object comes
 * from another realm (a `vm` context, Jest, Vitest `vmThreads`), where `Object.prototype` is not the
 * `Object.prototype` of the caller. The check is that the prototype chain ends one step after the
 * object's own prototype, which no `Date`, `Map`, array or class instance does.
 */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === null || Object.getPrototypeOf(prototype) === null;
}

function jsonString(text: string): string {
  if (!text.isWellFormed()) throw new TypeError('canonicalJson: a string has a lone surrogate');
  return JSON.stringify(text);
}

function isOmitted(value: unknown): boolean {
  return value === undefined || typeof value === 'function' || typeof value === 'symbol';
}

function jsonText(value: unknown): string {
  try {
    if (typeof value === 'bigint') return `${value}n`;
    // JSON writes NaN and Infinity as null, which would hide the value that is wrong.
    if (typeof value === 'number') return String(value);
    // JSON.stringify throws on a bigint inside the value; the replacer writes it as text.
    const json = JSON.stringify(value, (_key, member) =>
      typeof member === 'bigint' ? `${member}n` : member,
    );
    return json ?? String(value);
  } catch {
    try {
      return Object.prototype.toString.call(value);
    } catch {
      return '[unprintable value]';
    }
  }
}
