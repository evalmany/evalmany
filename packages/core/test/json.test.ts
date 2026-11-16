import { describe, expect, it } from 'vitest';
import {
  ATTACHMENT_LEVELS,
  CHECK_DATA_LEVELS,
  canonicalText,
  eventProblem,
  MAX_JSON_DEPTH,
  NotJson,
  nestsTooDeep,
  SCORER_DATA_LEVELS,
  TOO_DEEP,
} from '../src/json.js';
import { nested } from './helpers.js';

/** The reason that `canonicalText` gives for the value, or `undefined`. */
function reasonOf(value: unknown): string | undefined {
  try {
    canonicalText(value);
  } catch (error) {
    if (error instanceof NotJson) return error.reason;
    throw error;
  }
  return undefined;
}

class Reply {
  readonly text = 'hi';
}

/** `[1, <a hole>, 3]`. */
function withHole(): unknown[] {
  const items = new Array<unknown>(3);
  items[0] = 1;
  items[2] = 3;
  return items;
}

describe('nestsTooDeep', () => {
  it('takes as many levels as the limit, and refuses one more', () => {
    for (const open of ['[', '{"k":']) {
      expect(nestsTooDeep(open.repeat(MAX_JSON_DEPTH))).toBe(false);
      expect(nestsTooDeep(open.repeat(MAX_JSON_DEPTH + 1))).toBe(true);
    }
  });

  it('adds the levels of arrays and of objects', () => {
    expect(nestsTooDeep('{"k":['.repeat(250))).toBe(false);
    expect(nestsTooDeep('{"k":['.repeat(251))).toBe(true);
  });

  it('counts a closed level no more', () => {
    expect(nestsTooDeep('[]'.repeat(MAX_JSON_DEPTH * 2))).toBe(false);
    expect(nestsTooDeep(`${'['.repeat(MAX_JSON_DEPTH)}${']'.repeat(MAX_JSON_DEPTH)}[`)).toBe(false);
  });

  it('does not count a bracket or a brace in a string', () => {
    expect(nestsTooDeep(JSON.stringify('[{'.repeat(MAX_JSON_DEPTH)))).toBe(false);
    // An escaped quote does not end the string.
    expect(nestsTooDeep(`"say \\"${'['.repeat(MAX_JSON_DEPTH + 1)}\\" now"`)).toBe(false);
    // An unfinished string goes to the end of the text.
    expect(nestsTooDeep(`"${'['.repeat(MAX_JSON_DEPTH + 1)}`)).toBe(false);
    // A backslash takes one character: here it takes the other backslash, so the quote ends the string.
    expect(nestsTooDeep(`"\\\\"${'['.repeat(MAX_JSON_DEPTH + 1)}`)).toBe(true);
  });

  it('gives an answer for a text that is not JSON, as Python does', () => {
    expect(nestsTooDeep('['.repeat(20000))).toBe(true);
    expect(nestsTooDeep(`${']'.repeat(10)}${'['.repeat(MAX_JSON_DEPTH)}`)).toBe(false);
    expect(nestsTooDeep('')).toBe(false);
  });
});

describe('the levels of an event around a value', () => {
  it.each([
    ['an attachment', ATTACHMENT_LEVELS, 1],
    ['the data of a scorer', SCORER_DATA_LEVELS, 3],
    ['the data of a set check', CHECK_DATA_LEVELS, 1],
  ])('are what the event is for %s', (_, levels, expected) => {
    expect(levels).toBe(expected);
  });
});

describe('eventProblem', () => {
  it.each([
    ['a string', 'text'],
    ['a lone surrogate, which a reporter writes as an escape', 'cut \ud83d'],
    ['a lone surrogate in a key', { '\ud83d': 1 }],
    ['a number', 1.5],
    ['true', true],
    ['null', null],
    ['an object without a prototype', Object.assign(Object.create(null), { a: 1 })],
    ['a member that is undefined, which JSON leaves out', { a: undefined, b: 1 }],
    ['a member that is a function', { a: () => 1 }],
    ['a hole in an array, which JSON writes as null', withHole()],
    ['a Date, through toJSON', new Date(0)],
    ['an object that toJSON gives', { toJSON: () => ({ a: [1, 2] }) }],
    ['a member that is a symbol, which JSON leaves out', { a: Symbol('s'), b: 1 }],
    ['a toJSON that is not a function, which is a member', { toJSON: 5 }],
  ])('takes %s', (_, value) => {
    expect(eventProblem(value, 0)).toBeUndefined();
  });

  it.each([
    ['NaN', Number.NaN, 'NaN is not valid JSON'],
    ['Infinity', Number.POSITIVE_INFINITY, 'Infinity is not valid JSON'],
    ['-Infinity', Number.NEGATIVE_INFINITY, '-Infinity is not valid JSON'],
    ['a NaN in an array', [1, [Number.NaN]], 'NaN is not valid JSON'],
    ['a bigint', 1n, 'a bigint is not a JSON value'],
    ['a bigint in an object', { a: 1n }, 'a bigint is not a JSON value'],
    ['a function', () => 1, 'a function is not a JSON value'],
    ['a symbol', Symbol('s'), 'a symbol is not a JSON value'],
    ['undefined', undefined, 'an undefined is not a JSON value'],
    ['a Map', new Map(), 'a Map is not a JSON value'],
    ['a Set', new Set([1]), 'a Set is not a JSON value'],
    ['a Uint8Array', new Uint8Array(2), 'a Uint8Array is not a JSON value'],
    ['an Error', new Error('x'), 'an Error is not a JSON value'],
    ['an instance of a class', new Reply(), 'a Reply is not a JSON value'],
    [
      'an object that is made from another object',
      Object.create({}),
      'an object is not a JSON value',
    ],
    ['an instance of an anonymous class', new (class {})(), 'an object is not a JSON value'],
    [
      'an object whose constructor has a name that is not text',
      Object.create({ constructor: { name: 5 } }),
      'an object is not a JSON value',
    ],
    [
      'two problems: the first is in the order of the sorted keys, not of the text',
      { '\u0000': Number.POSITIVE_INFINITY, '': { '': Number.NaN } },
      'NaN is not valid JSON',
    ],
  ])('refuses %s', (_, value, reason) => {
    expect(eventProblem(value, 0)).toBe(reason);
  });

  it('names an object whose constructor cannot be read', () => {
    const proxy = new Proxy(new Map(), {
      get(target, key) {
        if (key === 'constructor') throw new Error('no constructor');
        return Reflect.get(target, key);
      },
    });
    expect(eventProblem(proxy, 0)).toBe('an object is not a JSON value');
  });

  it('counts the levels that hold the value', () => {
    for (const of of ['arrays', 'objects'] as const) {
      for (const levels of [ATTACHMENT_LEVELS, CHECK_DATA_LEVELS, SCORER_DATA_LEVELS]) {
        const deepest = MAX_JSON_DEPTH - levels;
        expect(eventProblem(nested(deepest, of), levels)).toBeUndefined();
        expect(eventProblem(nested(deepest + 1, of), levels)).toBe(TOO_DEEP);
      }
    }
  });

  it('names a cycle instead of reporting a depth error', () => {
    const array: unknown[] = [];
    array.push(array);
    const object: { self?: unknown } = {};
    object.self = object;
    expect(eventProblem(array, 0)).toBe('a value contains a cycle');
    expect(eventProblem(object, ATTACHMENT_LEVELS)).toBe('a value contains a cycle');
  });

  it('does not run out of stack for a value that is far too deep', () => {
    expect(eventProblem(nested(100_000, 'arrays'), 0)).toBe(TOO_DEEP);
    expect(eventProblem(nested(100_000, 'objects'), 0)).toBe(TOO_DEEP);
  });

  it('lets an error of the caller pass: a getter that throws is not a value that is not JSON', () => {
    const value = {
      get a(): number {
        throw new RangeError('boom');
      },
    };
    expect(() => eventProblem(value, 0)).toThrow(new RangeError('boom'));
  });
});

describe('canonicalText', () => {
  it('refuses a lone surrogate, which eventProblem takes', () => {
    expect(reasonOf('\ud83d')).toBe('a string has a lone surrogate');
    expect(reasonOf({ '\ud83d': 1 })).toBe('a string has a lone surrogate');
    expect(eventProblem('\ud83d', 0)).toBeUndefined();
  });

  it('counts the levels of the text around a value', () => {
    // As in the text of the dataset hash: a list of cases, and a case that holds the field.
    expect(canonicalText([{ input: nested(MAX_JSON_DEPTH - 2, 'arrays') }])).toContain('[[[');
    expect(() => canonicalText([{ input: nested(MAX_JSON_DEPTH - 1, 'arrays') }])).toThrow(NotJson);
  });

  it('throws a TypeError that has the reason', () => {
    expect(() => canonicalText(Number.NaN)).toThrow(TypeError);
    expect(reasonOf(nested(MAX_JSON_DEPTH + 1, 'arrays'))).toBe(TOO_DEEP);
  });

  it('writes a member that is a symbol as JSON.stringify does: left out of an object, null in an array', () => {
    expect(canonicalText({ a: Symbol('s'), b: 1 })).toBe('{"b":1}');
    expect(canonicalText([Symbol('s')])).toBe('[null]');
  });

  it('takes a toJSON that is not a function for a member', () => {
    expect(canonicalText({ toJSON: 5, a: 1 })).toBe('{"a":1,"toJSON":5}');
  });

  it('gives the first problem in the order of the text: sorted keys, a key before its value', () => {
    // The same rows are in spec/fixtures/canonical-json.json, which the Python tests run too.
    expect(reasonOf({ '\udc00': [], '': Number.NaN })).toBe('NaN is not valid JSON');
    expect(reasonOf({ '😀': Number.NaN, '\ud800': 1 })).toBe('a string has a lone surrogate');
    expect(reasonOf({ b: Number.NaN, a: ['\ud800'] })).toBe('a string has a lone surrogate');
  });
});
