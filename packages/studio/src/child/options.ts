import { describeValue, isPlainObject } from '@trialkit/core/util';
import type { StudioRunOptions } from '../index.js';
import { DEFAULT_RUN_TIMEOUT_MS } from '../process.js';

/** Validates the app's options and adds Studio's finite defaults and label. */
export function resolveRunOptions(
  value: unknown,
  { test = false }: { test?: boolean } = {},
): StudioRunOptions {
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

function validateLabels(labels: unknown): void {
  if (labels == null) return;
  if (!isPlainObject(labels)) {
    throw new TypeError(`labels must be an object of strings, got ${describeValue(labels)}`);
  }
  for (const [key, label] of Object.entries(labels)) {
    if (typeof label !== 'string') {
      throw new TypeError(`labels.${key} must be a string, got ${describeValue(label)}`);
    }
  }
}
