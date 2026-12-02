import { MAX_TIMER_MS, snapshotLabels } from '@trialkit/core/internal';
import { describeValue, isPlainObject } from '@trialkit/core/util';
import type { StudioRunOptions } from '../index.js';
import { DEFAULT_RUN_TIMEOUT_MS } from '../process.js';

const LIMIT_FIELDS = ['tokenBudget', 'maxErrors', 'runTimeoutMs'] as const;
const OPTION_FIELDS: readonly string[] = ['labels', 'concurrency', ...LIMIT_FIELDS];

/** Validates the app's options and adds Studio's finite defaults and label. */
export function resolveRunOptions(value: unknown, { test = false }: { test?: boolean } = {}) {
  if (!isPlainObject(value)) {
    throw new TypeError(`runOptions result must be an object, got ${describeValue(value)}`);
  }
  const unknown = Reflect.ownKeys(value).find(
    (key) => typeof key !== 'string' || !OPTION_FIELDS.includes(key),
  );
  if (unknown !== undefined) {
    throw new TypeError(`runOptions: unknown field ${describeValue(unknown)}`);
  }
  const options: Record<string, unknown> = Object.create(null);
  for (const field of OPTION_FIELDS) {
    if (Object.hasOwn(value, field)) options[field] = value[field];
  }
  const { labels, concurrency, tokenBudget, maxErrors, runTimeoutMs } = options as StudioRunOptions;
  if (test && concurrency != null) {
    throw new TypeError('runOptions.concurrency is not available with test');
  }
  const checkedLabels = snapshotLabels(labels) ?? {};
  checkedLabels['studio'] = 'true';
  validateLimits(options);
  return {
    maxErrors: maxErrors ?? 10,
    runTimeoutMs: runTimeoutMs ?? DEFAULT_RUN_TIMEOUT_MS,
    labels: checkedLabels,
    ...(tokenBudget != null && { tokenBudget }),
    ...(concurrency != null && { concurrency }),
  };
}

function validateLimits(value: Record<string, unknown>): void {
  for (const field of LIMIT_FIELDS) {
    const limit = value[field];
    if (limit == null) continue;
    const maximum = field === 'runTimeoutMs' ? MAX_TIMER_MS : Infinity;
    if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > maximum) {
      const bound = field === 'runTimeoutMs' ? ` at most ${MAX_TIMER_MS}` : '';
      throw new TypeError(
        `runOptions.${field} must be a positive integer${bound}, got ${describeValue(limit)}`,
      );
    }
  }
}
