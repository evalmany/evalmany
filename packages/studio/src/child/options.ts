import { MAX_TIMER_MS, validateLabels } from '@trialkit/core/internal';
import { describeValue, isPlainObject } from '@trialkit/core/util';
import type { StudioRunOptions } from '../index.js';
import { DEFAULT_RUN_TIMEOUT_MS } from '../process.js';

const LIMIT_FIELDS = ['tokenBudget', 'maxErrors', 'runTimeoutMs'] as const;

/** Validates the app's options and adds Studio's finite defaults and label. */
export function resolveRunOptions(value: unknown, { test = false }: { test?: boolean } = {}) {
  if (!isPlainObject(value)) {
    throw new TypeError(`runOptions result must be an object, got ${describeValue(value)}`);
  }
  const fields = ['labels', 'tokenBudget', 'maxErrors', 'runTimeoutMs', 'concurrency'];
  const unknown = Reflect.ownKeys(value).find(
    (key) => typeof key !== 'string' || !fields.includes(key),
  );
  if (unknown !== undefined) {
    throw new TypeError(`runOptions: unknown field ${describeValue(unknown)}`);
  }
  const { labels, concurrency: requestedConcurrency } = value;
  if (test && requestedConcurrency != null) {
    throw new TypeError('runOptions.concurrency is not available with test');
  }
  validateLabels(labels);
  validateLimits(value);
  const { tokenBudget, concurrency, ...options } = value as StudioRunOptions;
  return {
    ...options,
    maxErrors: options.maxErrors ?? 10,
    runTimeoutMs: options.runTimeoutMs ?? DEFAULT_RUN_TIMEOUT_MS,
    labels: { ...options.labels, studio: 'true' },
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
