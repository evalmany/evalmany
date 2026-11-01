import type { Dataset } from './types.js';
import { canonicalJson, isPlainObject, sha256Hex } from './util.js';

/**
 * What the hash covers for each case: `id`, `input`, `expected`, `tags`, `metadata`, `skip` and
 * `xfail`. A field with no value is left out, so an absent field and an empty one hash alike: an
 * `expected` that is `null`, and `tags` or `metadata` that are `[]` or `{}`. The Python
 * implementation leaves out the same fields, so a dataset has one hash in both languages.
 * `canonicalJson` leaves out a member that is `undefined`.
 */
export function hashedCases(dataset: Dataset<unknown, unknown>) {
  return dataset.cases.map(({ id, input, expected, tags, metadata, skip, xfail }) => ({
    id,
    input,
    expected: expected ?? undefined,
    tags: isEmpty(tags) ? undefined : tags,
    metadata: isEmpty(metadata) ? undefined : metadata,
    skip,
    xfail,
  }));
}

/** `sha256:<hex>` of the canonical JSON of the cases. The dataset id is not part of the hash. */
export async function datasetHash(dataset: Dataset<unknown, unknown>): Promise<string> {
  return `sha256:${await sha256Hex(canonicalJson(hashedCases(dataset)))}`;
}

/** True for `[]` and `{}`. */
function isEmpty(value: unknown): boolean {
  if (Array.isArray(value)) return value.length === 0;
  return isPlainObject(value) && Object.keys(value).length === 0;
}
