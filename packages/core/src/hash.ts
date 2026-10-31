import type { Dataset } from './types.js';

/**
 * JSON with object keys sorted by UTF-16 code units and ECMAScript number formatting, as in
 * RFC 8785 (JCS). Every implementation must give the same bytes, so dataset hashes compare.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError(`canonicalJson: ${value} is not valid JSON`);
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => (isOmitted(item) ? 'null' : canonicalJson(item))).join(',')}]`;
  }
  if (typeof value === 'object') {
    const object = value as { toJSON?: () => unknown } & Record<string, unknown>;
    if (typeof object.toJSON === 'function') return canonicalJson(object.toJSON());
    const members = Object.keys(object)
      .filter((key) => !isOmitted(object[key]))
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(object[key])}`);
    return `{${members.join(',')}}`;
  }
  throw new TypeError(`canonicalJson: a ${typeof value} is not valid JSON`);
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

function isOmitted(value: unknown): boolean {
  return value === undefined || typeof value === 'function' || typeof value === 'symbol';
}
