import type { RunStarted } from './events.js';
import { canonicalJson, canonicalText, isPlainObject, NotJson } from './json.js';
import { errorMessage } from './text.js';
import type { Dataset } from './types.js';

/** The SHA-256 of the UTF-8 bytes of the text: 64 lowercase hex digits, with no prefix. */
export async function sha256Hex(text: string): Promise<string> {
  if (!text.isWellFormed()) throw new TypeError('sha256Hex: text has a lone surrogate');
  return sha256BytesHex(new TextEncoder().encode(text));
}

/** The SHA-256 of the given bytes, without text encoding or a prefix. */
export async function sha256BytesHex(bytes: Uint8Array): Promise<string> {
  // The declared type stays plain `Uint8Array` so TypeScript 5.4 consumers can read it; Web Crypto
  // accepts any Uint8Array at runtime, and newer `lib` types only narrow the buffer kind.
  const digest = new Uint8Array(
    await crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>),
  );
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * What the hash covers for each case: `id`, `input`, `expected`, `tags`, `metadata`, `skip` and
 * `xfail`. A field with no value is left out, so an absent field and an empty one hash alike: an
 * optional field that is `null` (or `undefined`), and `tags` or `metadata` that are `[]` or `{}`.
 * The Python implementation leaves out the same fields, so a dataset has one hash in both
 * languages. `canonicalJson` leaves out a member that is `undefined`.
 */
export function hashedCases(dataset: Dataset<unknown, unknown>) {
  return dataset.cases.map(({ id, input, expected, tags, metadata, skip, xfail }) => ({
    id,
    input,
    expected: expected ?? undefined,
    tags: isEmpty(tags) ? undefined : tags,
    metadata: isEmpty(metadata) ? undefined : metadata,
    skip: skip ?? undefined,
    xfail: xfail ?? undefined,
  }));
}

/**
 * The canonical JSON of `hashedCases`. Throws a `TypeError` that names the first value that is not
 * JSON, for example `dataset.cases[2].input must be a JSON value: a string has a lone surrogate`.
 * That is the first hashed field of the first case that has such a value, in the order above.
 * `firstIndex` is the index of the first case in the dataset that the message names: a reader that
 * checks one row at a time gives the index of the row.
 */
export function canonicalCases(dataset: Dataset<unknown, unknown>, firstIndex = 0): string {
  try {
    return canonicalJson(hashedCases(dataset));
  } catch (error) {
    throw notJson(dataset, firstIndex) ?? error;
  }
}

/** `sha256:<hex>` of the canonical JSON of the cases. The dataset id is not part of the hash. */
export async function datasetHash(dataset: Dataset<unknown, unknown>): Promise<string> {
  return `sha256:${await sha256Hex(canonicalCases(dataset))}`;
}

/**
 * What `RunStarted` records for the `config` option of a run: a JSON copy of the config, with its
 * keys in the order of the caller, so that a later change to the caller's object does not change
 * the record, and `configHash`, `sha256:` and the SHA-256 of the canonical JSON of the copy. The
 * order of the keys does not change the hash. `validateConfig` checked and materialized the text.
 */
export async function recordedConfig(
  text: string,
): Promise<Required<Pick<RunStarted, 'config' | 'configHash'>>> {
  const copy = JSON.parse(text) as Record<string, unknown>;
  return { config: copy, configHash: `sha256:${await sha256Hex(canonicalText(copy))}` };
}

/** The error for the first field that is not JSON, or `undefined` when each field is. */
function notJson(dataset: Dataset<unknown, unknown>, firstIndex: number): TypeError | undefined {
  for (const [offset, hashed] of hashedCases(dataset).entries()) {
    const index = firstIndex + offset;
    for (const [field, value] of Object.entries(hashed)) {
      try {
        // The field is a member of its case, and the case is an item of the list, as in the text
        // of the hash. `canonicalJson` leaves out a member that is `undefined`, and the two levels
        // count for the limit of the depth.
        canonicalText([{ [field]: value }]);
      } catch (error) {
        const reason = error instanceof NotJson ? error.reason : errorMessage(error);
        return new TypeError(`dataset.cases[${index}].${field} must be a JSON value: ${reason}`);
      }
    }
  }
  return undefined;
}

/** True for `null`, `[]` and `{}`: a list or a map that has nothing in it has no value. */
function isEmpty(value: unknown): boolean {
  if (value === null) return true;
  if (Array.isArray(value)) return value.length === 0;
  return isPlainObject(value) && Object.keys(value).length === 0;
}
