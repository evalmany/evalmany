import type { Dataset } from './types.js';
import { canonicalJson, sha256Hex } from './util.js';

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
  return `sha256:${await sha256Hex(canonicalJson(content))}`;
}
