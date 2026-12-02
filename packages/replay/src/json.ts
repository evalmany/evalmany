import { isPlainObject, misuseError } from '@trialkit/core/util';

type Container = unknown[] | Record<string, unknown>;

interface CopyFrame {
  source: object;
  target: Container;
  keys: (string | symbol)[];
  cursor: number;
}

interface CopyState {
  who: string;
  path: string[];
  frames: CopyFrame[];
  ancestors: Set<object>;
}

/** Validate and copy data without running getters or hooks. Copy repeated references separately. */
export function copyPlainJson(value: unknown, who: string): unknown {
  const state: CopyState = { who, path: ['cassette'], frames: [], ancestors: new Set() };
  const { frames, ancestors, path } = state;
  const result = copyValue(value, state);
  for (let frame = frames.at(-1); frame !== undefined; frame = frames.at(-1)) {
    if (frame.cursor === frame.keys.length) {
      ancestors.delete(frame.source);
      frames.pop();
      path.pop();
    } else {
      copyMember(frame, state);
      if (frames.at(-1) === frame) path.pop();
    }
  }
  return result;
}

function refusePlainJson(state: CopyState, detail: string): never {
  throw misuseError(
    `${state.who}: ${state.path.join('')} must contain plain JSON data: ${detail}; use parsed JSON values`,
  );
}

function copyValue(item: unknown, state: CopyState): unknown {
  if (item === null || typeof item === 'boolean' || typeof item === 'string') return item;
  if (typeof item === 'number' && Number.isFinite(item)) return item;
  if (typeof item !== 'object')
    return refusePlainJson(state, 'expected an array, object, or finite JSON scalar');
  if (state.ancestors.has(item)) return refusePlainJson(state, 'cycles are not allowed');
  const array = Array.isArray(item);
  if (!plainPrototype(item, array))
    return refusePlainJson(state, 'arrays and objects must not have custom prototypes');
  const keys = Reflect.ownKeys(item);
  if (array && !indexedKeys(item, keys)) {
    return refusePlainJson(state, 'arrays must have consecutive indexed data elements only');
  }
  const target: Container = array ? [] : {};
  state.ancestors.add(item);
  state.frames.push({ source: item, target, keys, cursor: 0 });
  return target;
}

function indexedKeys(array: unknown[], keys: (string | symbol)[]): boolean {
  const length: unknown = Object.getOwnPropertyDescriptor(array, 'length')?.value;
  return typeof length === 'number' && keys.length === length + 1 && keys.pop() === 'length';
}

function copyMember(frame: CopyFrame, state: CopyState): void {
  const position = frame.cursor++;
  const key = frame.keys[position];
  const { target } = frame;
  const array = Array.isArray(target);
  if (typeof key !== 'string' || (array && key !== String(position))) {
    refusePlainJson(state, 'arrays need consecutive elements and objects need string keys');
  }
  state.path.push(array ? `[${position}]` : `.${key}`);
  const descriptor = Object.getOwnPropertyDescriptor(frame.source, key);
  if (!(descriptor?.enumerable && Object.hasOwn(descriptor, 'value'))) {
    refusePlainJson(state, 'members must be enumerable data properties, not getters or hooks');
  }
  const child = copyValue(descriptor.value, state);
  if (array) target.push(child);
  else if (key === '__proto__') {
    Object.defineProperty(target, key, {
      value: child,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  } else target[key] = child;
}

function plainPrototype(value: object, array: boolean): boolean {
  const prototype: object | null = Object.getPrototypeOf(value);
  const builtin = array ? Array : Object;
  if (prototype === builtin.prototype) return true;
  if (prototype === null) return false;
  // Plain containers may come from another realm; only its actual built-in prototype qualifies.
  const prototypeConstructor: unknown = Object.getOwnPropertyDescriptor(
    prototype,
    'constructor',
  )?.value;
  return (
    typeof prototypeConstructor === 'function' &&
    Object.getOwnPropertyDescriptor(prototypeConstructor, 'prototype')?.value === prototype &&
    Function.prototype.toString.call(prototypeConstructor) ===
      Function.prototype.toString.call(builtin)
  );
}

/** Parsed JSON may contain overflow doubles; normalize them without changing the live bytes. */
export function normalizeNumbers(value: unknown): unknown {
  if (typeof value === 'number' && !Number.isFinite(value)) return null;
  if (!jsonContainer(value)) return value;
  const pending = [value];
  for (let item = pending.pop(); item !== undefined; item = pending.pop()) {
    normalizeMembers(item, pending);
  }
  return value;
}

function normalizeMembers(item: Record<string, unknown>, pending: Record<string, unknown>[]): void {
  for (const key in item) {
    if (!Object.hasOwn(item, key)) continue;
    const child = item[key];
    if (typeof child === 'number' && !Number.isFinite(child)) item[key] = null;
    else if (jsonContainer(child)) pending.push(child);
  }
}

function jsonContainer(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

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
    if (typeof item === 'bigint') {
      throw misuseError('cassette serialization cannot write bigint; use parsed JSON values');
    }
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
