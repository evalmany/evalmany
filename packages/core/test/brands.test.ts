import { describe, expect, it } from 'vitest';
import { BRAND, hidden, misuse, QUIET_BRAND, read } from '../src/brands.js';

describe('hidden', () => {
  it('describes a property that is not enumerable, as the own properties of a native error are', () => {
    expect(hidden(5)).toEqual({ value: 5, enumerable: false, writable: true, configurable: true });
  });
});

describe('read', () => {
  it('gives the property of an object, by a string or a symbol key', () => {
    const key = Symbol('k');
    expect(read({ a: 1 }, 'a')).toBe(1);
    expect(read({ [key]: 2 }, key)).toBe(2);
    expect(read({ a: 1 }, 'missing')).toBeUndefined();
  });

  it.each([
    ['a string', 'abc', 'length'],
    ['a number', 5, 'toFixed'],
    ['a function', () => 1, 'name'],
    ['null', null, 'a'],
    ['undefined', undefined, 'a'],
  ])('reads nothing from %s, also when it has the property', (_, value, key) => {
    expect(read(value, key)).toBeUndefined();
  });

  it('gives undefined when a getter or a Proxy trap throws', () => {
    const boom = (): never => {
      throw new Error('boom');
    };
    const getter = {
      get a(): number {
        return boom();
      },
    };
    expect(read(getter, 'a')).toBeUndefined();
    expect(read(new Proxy({}, { get: boom }), 'a')).toBeUndefined();
  });
});

describe('misuse', () => {
  it('marks the error with a brand that no runner prints, and returns the error', () => {
    const error = new TypeError('x');

    expect(misuse(error)).toBe(error);

    expect(QUIET_BRAND).toBe(Symbol.for(BRAND));
    expect(Object.getOwnPropertyDescriptor(error, QUIET_BRAND)).toEqual(hidden('misuse'));
    expect(Object.keys(error)).toEqual([]);
    expect(JSON.stringify(error)).toBe('{}');
  });

  it('leaves the stack as it is when it gets no frames', () => {
    const error = new TypeError('x');
    const stack = error.stack;

    misuse(error);

    expect(error.stack).toBe(stack);
  });

  it('puts the frames that it gets under the header of the error', () => {
    const error = new TypeError('x');

    misuse(error, '    at the code of the user (test.ts:1:1)');

    expect(error.stack).toBe('TypeError: x\n    at the code of the user (test.ts:1:1)');
  });

  it('leaves no frame for an empty string', () => {
    const error = new RangeError('y');

    misuse(error, '');

    expect(error.stack).toBe('RangeError: y');
  });
});
