import type { Span } from '@trialkit/core';
import { describeValue, misuseError } from '@trialkit/core/util';

export const NO_SNAPSHOT = Symbol('no JSON snapshot');

export class SnapshotProblem extends Error {
  readonly kind: 'data' | 'depth' | 'bytes' | 'encoding';

  constructor(message: string, kind: SnapshotProblem['kind']) {
    super(message);
    this.kind = kind;
  }
}

type Key = string | number | symbol;
type Path = string | ((key?: Key) => string);

function append(path: string, key: Key): string {
  return typeof key === 'string' && /^[a-zA-Z_$][\w$]*$/.test(key)
    ? `${path}.${key}`
    : `${path}[${describeValue(key)}]`;
}

function invalid(path: Path, key?: Key): never {
  let at = path;
  if (typeof at === 'function') at = at(key);
  else if (key !== undefined) at = append(at, key);
  throw new SnapshotProblem(`${at} must be plain JSON data`, 'data');
}

function kindOf(value: unknown, path: Path, key?: Key): 'array' | 'object' {
  if (value === null || typeof value !== 'object') invalid(path, key);
  try {
    const kind = Array.isArray(value) ? 'array' : 'object';
    const builtin = kind === 'array' ? Array : Object;
    const prototype: object | null = Object.getPrototypeOf(value);
    if (prototype === null || prototype === builtin.prototype) return kind;
    // Accept the actual intrinsic from another realm without reading any inherited property.
    const intrinsic: unknown = Object.getOwnPropertyDescriptor(prototype, 'constructor')?.value;
    if (
      typeof intrinsic === 'function' &&
      Object.getOwnPropertyDescriptor(intrinsic, 'prototype')?.value === prototype &&
      Function.prototype.toString.call(intrinsic) === Function.prototype.toString.call(builtin)
    ) {
      return kind;
    }
  } catch {
    // Reflection on a proxy can throw. Do not keep or inspect the thrown value.
  }
  return invalid(path, key);
}

export function requirePlainObject(value: unknown, path: string): asserts value is object {
  if (kindOf(value, path) !== 'object') invalid(path);
}

function ownKeys(source: object, path: Path, key?: Key): (string | symbol)[] {
  try {
    return Reflect.ownKeys(source);
  } catch {
    return invalid(path, key);
  }
}

function descriptor(source: object, key: Key, path: Path): PropertyDescriptor | undefined {
  try {
    return Object.getOwnPropertyDescriptor(source, key);
  } catch {
    return invalid(path, key);
  }
}

/** An optional envelope field must be truly absent or an own data property. */
export function dataProperty(source: object, key: Key, path: Path, absent = false): unknown {
  if (typeof key === 'symbol' || key === 'toJSON') invalid(path, key);
  const field = descriptor(source, key, path);
  if (field === undefined && absent) {
    try {
      if (!Reflect.has(source, key)) return undefined;
    } catch {
      return invalid(path, key);
    }
  }
  if (!(field?.enumerable && Object.hasOwn(field, 'value'))) invalid(path, key);
  return field.value;
}

function arrayLength(source: object, path: Path, key?: Key): number {
  let length: unknown;
  try {
    length = Object.getOwnPropertyDescriptor(source, 'length')?.value;
  } catch {
    invalid(path, key);
  }
  if (typeof length !== 'number' || !Number.isInteger(length) || length < 0 || length > 0xffff_ffff)
    invalid(path, key);
  return length;
}

function checkArrayKeys(source: object, length: number, path: Path): void {
  // Check metadata only after the elements fit the budget.
  const keys = ownKeys(source, path);
  for (const key of keys) {
    if (key === 'length') continue;
    if (typeof key !== 'string' || !/^(0|[1-9][0-9]*)$/.test(key) || Number(key) >= length)
      invalid(path, key);
  }
  if (keys.length !== length + 1) invalid(path);
}

interface Owned {
  value: object;
  levels: number; // Zero until the walk leaves the container.
  bytes?: number;
  spanBytes?: number;
  // This view is valid as a span, but not as arbitrary JSON.
  omitted?: Key;
}

interface Visit {
  source: object;
  owned: Owned;
  key: Key | undefined;
  keys: (string | symbol)[] | number;
  offset: number;
  levels: number;
  next: number;
  members: number;
}

interface Limits {
  depth: number;
  budget?: Budget;
  objectRoot?: boolean;
  owned?: boolean;
}

export class Budget {
  used = 0;
  readonly limit: number;
  readonly spans: boolean;
  readonly #encoder = new TextEncoder();

  constructor(limit: number, spans = false) {
    this.limit = limit;
    this.spans = spans;
  }

  take(bytes: number): void {
    this.used += bytes;
    this.check(this.used);
  }

  scalar(value: string | number | boolean | null): void {
    if (typeof value === 'string') {
      this.check(this.used + value.length + 2);
      if (!(this.spans || value.isWellFormed()))
        throw new SnapshotProblem('a string has a lone surrogate', 'encoding');
      this.take(this.#encoder.encode(JSON.stringify(value)).byteLength);
    } else if (typeof value === 'number' && !Number.isFinite(value)) {
      if (!this.spans) throw new SnapshotProblem('a number is not finite', 'encoding');
      this.take(4); // Core checks this field on the owned record.
    } else {
      this.take(String(value).length);
    }
  }

  check(bytes: number): void {
    if (bytes > this.limit) {
      const subject = this.spans ? 'spans must not exceed' : 'mcp must be at most';
      throw new SnapshotProblem(`${subject} ${this.limit} UTF-8 bytes`, 'bytes');
    }
  }
}

/** A read session reuses owned JSON containers; every occurrence still counts. */
export class JsonSnapshot {
  readonly #copies = new WeakMap<object, Owned>();

  *spanRecords(value: object): Generator<unknown> {
    const source = this.#copies.get(value)?.value ?? value;
    if (kindOf(source, 'spans') !== 'array')
      throw new SnapshotProblem('spans must be an array', 'data');
    const length = arrayLength(source, 'spans');
    if (length > 1_000)
      throw new SnapshotProblem(`spans length must be at most 1000, got ${length}`, 'data');
    const budget = new Budget(1_048_576, true);
    const limits = { depth: 498, budget }; // The event and span array use two levels.
    budget.take(2);
    for (let index = 0; index < length; index++) {
      budget.take(Number(index > 0));
      budget.check(budget.used + 1);
      yield this.read(dataProperty(source, index, 'spans'), 'spans', limits, index);
    }
    checkArrayKeys(source, length, 'spans');
  }

  read(value: unknown, subject: string, limits: Limits, root?: number): unknown {
    const memo = this.#copies;
    const { budget } = limits;
    const recording = budget?.spans === true;
    const size = recording ? 'spanBytes' : 'bytes';
    const stack: Visit[] = [];

    function path(key?: Key): string {
      let result = subject;
      for (const visit of stack) {
        if (visit.key !== undefined) result = append(result, visit.key);
      }
      return key === undefined ? result : append(result, key);
    }

    function child(levels: number): void {
      const parent = stack.at(-1);
      if (parent !== undefined) parent.levels = Math.max(parent.levels, levels + 1);
    }

    function own(item: unknown, key?: Key): unknown {
      if (
        item === null ||
        typeof item === 'string' ||
        typeof item === 'boolean' ||
        typeof item === 'number'
      ) {
        budget?.scalar(item);
        return item;
      }
      if (typeof item !== 'object') invalid(path, key);
      return container(item, key);
    }

    function container(item: object, key: Key | undefined): object {
      const prior = memo.get(item);
      const levels = prior?.levels ?? 1;
      checkContainer(prior, key, levels);
      // A span record omits optional nulls. The same object used as JSON does not.
      const bytes =
        recording && stack.length === 0
          ? undefined
          : (prior?.[size] ?? (recording ? prior?.bytes : undefined));
      if (prior !== undefined && (budget === undefined || bytes !== undefined)) {
        if (bytes !== undefined) budget?.take(bytes);
        child(levels);
        return prior.value;
      }
      const visit = open(item, key, prior);
      memo.set(item, visit.owned);
      memo.set(visit.owned.value, visit.owned);
      stack.push(visit);
      return visit.owned.value;
    }

    function checkContainer(prior: Owned | undefined, key: Key | undefined, levels: number): void {
      if (levels === 0) throw new SnapshotProblem(`${path(key)} contains a cycle`, 'data');
      if (prior?.omitted !== undefined && !(budget?.spans && stack.length === 0))
        invalid(append(path(key), prior.omitted));
      if (stack.length + levels > limits.depth)
        throw new SnapshotProblem(`nested deeper than ${limits.depth} levels`, 'depth');
      checkRoot(Array.isArray(prior?.value));
    }

    function checkRoot(array: boolean): void {
      if (limits.objectRoot && stack.length === 0 && array)
        throw new SnapshotProblem(`${subject} must be an object`, 'data');
    }

    function open(item: object, key: Key | undefined, prior: Owned | undefined): Visit {
      const source = prior?.value ?? item;
      const array = kindOf(source, path, key) === 'array';
      checkRoot(array);
      const offset = budget?.used ?? 0;
      budget?.take(2);
      const keys = array ? arrayLength(source, path, key) : ownKeys(source, path, key);
      if (typeof keys === 'number') budget?.check(budget.used + Math.max(0, keys * 2 - 1));
      const owned = prior ?? newOwned(source, array, limits.owned);
      return { source, owned, key, keys, offset, levels: 1, next: 0, members: 0 };
    }

    function copy(visit: Visit, key: Key): void {
      const array = typeof key === 'number';
      const optional = recording && stack.length === 1 && optionalSpanField(key);
      if (!optional) charge(visit, key, array, budget);
      const member = dataProperty(visit.source, key, path);
      if (optional && member === undefined) {
        visit.owned.omitted = key;
        return;
      }
      const omittedNull = optional && member === null;
      if (optional && !omittedNull) charge(visit, key, array, budget);
      const copied = omittedNull ? null : own(member, key);
      if (visit.source !== visit.owned.value) {
        Object.defineProperty(visit.owned.value, key, {
          value: copied,
          enumerable: true,
          configurable: true,
          writable: true,
        });
      }
    }

    const result = own(value, root);
    for (let visit = stack.at(-1); visit !== undefined; visit = stack.at(-1)) {
      const key = nextKey(visit);
      if (key !== undefined) {
        copy(visit, key);
        continue;
      }
      if (typeof visit.keys === 'number') checkArrayKeys(visit.source, visit.keys, path);
      visit.owned.levels = visit.levels;
      if (budget !== undefined && !(recording && stack.length === 1))
        visit.owned[size] = budget.used - visit.offset;
      stack.pop();
      child(visit.levels);
    }
    return result;
  }
}

/** Own app-supplied spans before sending them to core or rendering them. */
export function snapshotSpans(value: readonly Span[], label: string): Span[] {
  try {
    return Array.from(new JsonSnapshot().spanRecords(value)) as Span[];
  } catch (error) {
    if (!(error instanceof SnapshotProblem)) throw error;
    throw misuseError(`${label}: ${error.message}`);
  }
}

function newOwned(source: object, array: boolean, owned: boolean | undefined): Owned {
  if (owned) return { value: source, levels: 0 };
  return { value: array ? [] : {}, levels: 0 };
}

function nextKey(visit: Visit): Key | undefined {
  const { keys } = visit;
  const index = visit.next++;
  if (typeof keys !== 'number') return keys[index];
  return index < keys ? index : undefined;
}

function optionalSpanField(key: Key): boolean {
  return key === 'parentSpanId' || key === 'start' || key === 'end';
}

function charge(visit: Visit, key: Key, array: boolean, budget: Budget | undefined): void {
  if (budget === undefined) return;
  budget.take(Number(visit.members++ > 0) + Number(!array));
  if (typeof key === 'string') budget.scalar(key);
  budget.check(budget.used + 1); // Every member needs at least one byte for its value.
}
