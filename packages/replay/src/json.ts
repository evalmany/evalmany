import { isPlainObject } from '@trialkit/core/util';

type Container = unknown[] | Record<string, unknown>;

/** Capture enumerable JSON data before any serialization hook can change the source. */
export function jsonSnapshot(value: unknown): unknown {
  const copies = new Map<object, Container>();
  const pending: { source: Container; target: Container }[] = [];
  const copyOf = (item: unknown): unknown => {
    if (!(Array.isArray(item) || isPlainObject(item))) return item;
    const prior = copies.get(item);
    if (prior !== undefined) return prior;
    const target: Container = Array.isArray(item)
      ? new Array<unknown>(item.length)
      : (Object.create(null) as Record<string, unknown>);
    copies.set(item, target);
    pending.push({ source: item, target });
    return target;
  };
  const result = copyOf(value);
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    const { source, target } = next;
    if (Array.isArray(source)) {
      const array = target as unknown[];
      for (let index = 0; index < source.length; index++) array[index] = copyOf(source[index]);
    } else {
      const object = target as Record<string, unknown>;
      for (const key of Object.keys(source)) object[key] = copyOf(source[key]);
    }
  }
  return result;
}

/** Compare parsed output with the snapshot, allowing JSON's documented number normalization. */
export function sameJson(value: unknown, parsed: unknown): boolean {
  const pending: unknown[] = [value, parsed];
  while (pending.length > 0) {
    const actual = pending.pop();
    const expected = pending.pop();
    if (expected === actual || (Number.isNaN(expected) && Number.isNaN(actual))) continue;
    if (typeof expected === 'number' && !Number.isFinite(expected) && actual === null) continue;
    if (!queueJsonChildren(expected, actual, pending)) return false;
  }
  return true;
}

function queueJsonChildren(expected: unknown, actual: unknown, pending: unknown[]): boolean {
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual) || expected.length !== actual.length) return false;
    for (let index = 0; index < expected.length; index++) {
      pending.push(expected[index], actual[index]);
    }
    return true;
  }
  if (!(isPlainObject(expected) && isPlainObject(actual))) return false;
  const keys = Object.keys(expected);
  if (keys.length !== Object.keys(actual).length) return false;
  for (const key of keys) {
    if (!Object.hasOwn(actual, key)) return false;
    pending.push(expected[key], actual[key]);
  }
  return true;
}
