import { describeValue, isPlainObject } from '@trialkit/core/util';
import type { StudioRunOptions } from './index.js';

/** Validates the app's options and adds Studio's finite defaults and label. */
export function resolveRunOptions(value: unknown, test = false): StudioRunOptions {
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
  if (test && Object.hasOwn(value, 'concurrency')) {
    throw new TypeError('runOptions.concurrency is not available with test');
  }
  const { labels } = value;
  if (labels !== undefined) {
    if (!isPlainObject(labels)) {
      throw new TypeError(`labels must be an object of strings, got ${describeValue(labels)}`);
    }
    for (const [key, label] of Object.entries(labels)) {
      if (typeof label !== 'string') {
        throw new TypeError(`labels.${key} must be a string, got ${describeValue(label)}`);
      }
    }
  }
  const options = value as StudioRunOptions;
  return {
    ...options,
    maxErrors: options.maxErrors === undefined ? 10 : options.maxErrors,
    runTimeoutMs: options.runTimeoutMs === undefined ? 600_000 : options.runTimeoutMs,
    labels: { ...options.labels, studio: 'true' },
  };
}
