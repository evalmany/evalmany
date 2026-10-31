import type { Dataset } from './types.js';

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

/** `sha256:<hex>` of the canonical JSON of the cases. The dataset id is not part of the hash. */
export async function datasetHash(dataset: Dataset<unknown, unknown>): Promise<string> {
  const content = dataset.cases.map(({ id, input, expected, tags, metadata, skip, xfail }) => ({
    id,
    input,
    expected,
    tags,
    metadata,
    skip,
    xfail,
  }));
  const bytes = new TextEncoder().encode(canonicalJson(content));
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return `sha256:${Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
}

function jsonString(text: string): string {
  if (!text.isWellFormed()) throw new TypeError('canonicalJson: a string has a lone surrogate');
  return JSON.stringify(text);
}

function isPlainObject(value: object): value is Record<string, unknown> {
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isOmitted(value: unknown): boolean {
  return value === undefined || typeof value === 'function' || typeof value === 'symbol';
}
