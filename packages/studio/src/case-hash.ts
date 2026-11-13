import { createHash } from 'node:crypto';
import { canonicalJson, isPlainObject } from '@trialkit/core/util';
import type { JsonObject } from './protocol.js';

/** Hashes the normalized selected rows with the dataset-hash contract in spec/. */
export function selectedDatasetHash(rows: readonly JsonObject[]): string {
  const cases = rows.map(({ id, input, expected, tags, metadata, skip, xfail }) => ({
    id,
    input,
    expected: expected ?? undefined,
    tags: tags == null || (Array.isArray(tags) && tags.length === 0) ? undefined : tags,
    metadata:
      metadata == null || (isPlainObject(metadata) && Object.keys(metadata).length === 0)
        ? undefined
        : metadata,
    skip: skip ?? undefined,
    xfail: xfail ?? undefined,
  }));
  return `sha256:${createHash('sha256').update(canonicalJson(cases)).digest('hex')}`;
}

/** Hashes a case input with the CaseCompleted input-hash contract. */
export function inputHash(input: unknown): string {
  return `sha256:${createHash('sha256').update(canonicalJson(input)).digest('hex')}`;
}
