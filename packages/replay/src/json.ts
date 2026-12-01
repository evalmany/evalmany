import { isPlainObject, misuseError } from '@trialkit/core/util';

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

type JsonPart =
  | { value: unknown; key: string; depth: number }
  | { text: string }
  | { leave: object };

interface JsonWriter {
  out: string[];
  pending: JsonPart[];
  ancestors: Set<object>;
  pretty: boolean;
}

/** Serialize accepted JSON at any response depth, with standard scalar and toJSON semantics. */
export function stringifyJson(value: unknown, pretty = false): string {
  const writer: JsonWriter = {
    out: [],
    pending: [{ value, key: '', depth: 0 }],
    ancestors: new Set(),
    pretty,
  };
  while (writer.pending.length > 0) {
    const part = writer.pending.pop();
    if (part === undefined) break;
    if ('text' in part) {
      writer.out.push(part.text);
      continue;
    }
    if ('leave' in part) {
      writer.ancestors.delete(part.leave);
      continue;
    }
    appendJsonValue(part, writer);
  }
  return writer.out.join('');
}

function appendJsonValue(
  part: { value: unknown; key: string; depth: number },
  writer: JsonWriter,
): void {
  let item = part.value;
  if (typeof item === 'object' && item !== null && 'toJSON' in item) {
    const hook = item.toJSON;
    if (typeof hook === 'function') item = hook.call(item, part.key);
  }
  if (typeof item !== 'object' || item === null) {
    const scalar = JSON.stringify(item);
    if (scalar === undefined) {
      throw misuseError(
        'cassette serialization omitted data; remove serialization hooks and use parsed JSON values',
      );
    }
    writer.out.push(scalar);
    return;
  }
  if (writer.ancestors.has(item)) {
    throw misuseError('cassette serialization contains a cycle; use parsed JSON values');
  }
  writer.ancestors.add(item);
  queueJsonContainer(item, part.depth, writer);
}

function queueJsonContainer(item: object, depth: number, writer: JsonWriter): void {
  const { out, pending, pretty } = writer;
  const array = Array.isArray(item);
  const keys = Array.isArray(item)
    ? Array.from({ length: item.length }, (_, index) => String(index))
    : Object.keys(item);
  out.push(array ? '[' : '{');
  pending.push({ leave: item });
  const ending = pretty && keys.length > 0 ? `\n${'  '.repeat(depth)}` : '';
  pending.push({ text: ending + (array ? ']' : '}') });
  for (let index = keys.length - 1; index >= 0; index--) {
    const key = keys[index];
    if (key === undefined) continue;
    pending.push({ value: Reflect.get(item, key), key, depth: depth + 1 });
    pending.push({ text: jsonMemberPrefix(array ? undefined : key, index, depth, pretty) });
  }
}

function jsonMemberPrefix(
  key: string | undefined,
  index: number,
  depth: number,
  pretty: boolean,
): string {
  const prefix = `${index > 0 ? ',' : ''}${pretty ? `\n${'  '.repeat(depth + 1)}` : ''}`;
  return key === undefined ? prefix : `${prefix}${JSON.stringify(key)}:${pretty ? ' ' : ''}`;
}
