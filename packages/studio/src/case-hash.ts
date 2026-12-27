import { createHash } from 'node:crypto';
import type { EvalCase } from '@evalmany/core';
import { canonicalCases } from '@evalmany/core/internal';
import { canonicalJson } from '@evalmany/core/util';
import type { JsonObject } from './protocol.js';

/** Hashes the normalized selected rows with the dataset-hash contract in spec/. */
export function selectedDatasetHash(rows: readonly JsonObject[]): string {
  const cases = rows as unknown as readonly EvalCase<unknown, unknown>[];
  return `sha256:${createHash('sha256').update(canonicalCases({ cases })).digest('hex')}`;
}

/** Hashes a case input with the CaseCompleted input-hash contract. */
export function inputHash(input: unknown): string {
  return `sha256:${createHash('sha256').update(canonicalJson(input)).digest('hex')}`;
}
