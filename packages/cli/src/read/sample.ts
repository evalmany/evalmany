import { isPlainObject } from '@evalmany/core/util';
import { safeCount } from '../model/counts.js';
import type { HistoryRun } from './types.js';

/** An invalid plan must not silently leave an older run eligible for comparison. */
export class InvalidSample extends Error {}

export function validateRecordedSample(
  sample: unknown,
  size: unknown,
  runId: string,
): asserts sample is HistoryRun['sample'] {
  if (sample === undefined) return;
  if (isPlainObject(sample)) {
    const { cases, seed, ids, total } = sample;
    if (
      safeCount(cases) &&
      cases > 0 &&
      safeCount(total) &&
      total > 0 &&
      total === size &&
      typeof seed === 'string' &&
      seed.length > 0 &&
      seed.isWellFormed() &&
      validIds(ids, Math.min(cases, total))
    )
      return;
  }
  throw new InvalidSample(`RunStarted: invalid sample in run ${JSON.stringify(runId)}`);
}

function validIds(ids: unknown, size: number): ids is string[] {
  if (!Array.isArray(ids) || ids.length !== size) return false;
  const seen = new Set<string>();
  for (const id of ids) {
    if (typeof id !== 'string' || id.length === 0 || seen.has(id)) return false;
    seen.add(id);
  }
  return true;
}
