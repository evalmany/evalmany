import { createHash } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { caseRowTooDeep, jsonLevels, MAX_CASE_FILE_DEPTH } from '../src/json.js';
import { defineEval, runEval } from '../src/run.js';
import { wilson } from '../src/stats.js';
import { percent, plural } from '../src/text.js';
import * as util from '../src/util.js';
import {
  canonicalJson,
  describeValue,
  errorMessage,
  isPlainObject,
  misuseError,
  scoreInterval,
  sha256Hex,
  trimText,
} from '../src/util.js';
import { MAX_TIMER_MS, requireText, snapshotLabels } from '../src/validate.js';
import { readSpec } from './helpers.js';

/**
 * A value made in a new vm context. Jest and Vitest `vmThreads` hand such values to a test: their
 * prototypes are not the ones of the test, so `instanceof` and prototype identity fail for them.
 */
const foreign = (code: string): unknown => runInNewContext(code);

describe('@trialkit/core/util', () => {
  it('exports the documented helpers and nothing else', () => {
    expect(Object.keys(util).sort()).toEqual([
      'canonicalJson',
      'describeValue',
      'errorMessage',
      'isPlainObject',
      'misuseError',
      'scoreInterval',
      'sha256Hex',
      'trimText',
    ]);
  });
});

describe('scoreInterval', () => {
  it.each(
    readSpec<{
      rows: { rate: number; n: number; low: number; high: number }[];
    }>('fixtures/score-interval-boundaries.json').rows,
  )('keeps finite probability bounds for rate=$rate n=$n', ({ rate, n, low, high }) => {
    const interval = scoreInterval(rate, n);
    expect(Number.isFinite(interval.low) && Number.isFinite(interval.high)).toBe(true);
    expect(interval.low).toBeGreaterThanOrEqual(0);
    expect(interval.high).toBeLessThanOrEqual(1);
    expect(interval.low).toBeLessThanOrEqual(interval.high);
    expect(interval.low).toBeCloseTo(low, 12);
    expect(interval.high).toBeCloseTo(high, 12);
  });

  it('uses Wilson for integer counts and widens for an effective sample size', () => {
    expect(scoreInterval(0.5, 10)).toEqual(wilson(5, 10));
    expect(scoreInterval(0.5, 2.5).low).toBeLessThan(scoreInterval(0.5, 10).low);
    expect(scoreInterval(0, 2).low).toBe(0);
    expect(scoreInterval(1, 2).high).toBe(1);
  });

  it('refuses invalid rates and sample sizes', () => {
    for (const [value, n] of [
      [-1, 1],
      [1.1, 1],
      [NaN, 1],
      [0.5, 0],
      [0.5, Infinity],
    ] as const) {
      expect(() => scoreInterval(value, n)).toThrow(RangeError);
    }
  });
});

describe('trimText', () => {
  it.each([
    ['\ufeff \tanswer\r\n\ufeff', 'answer'],
    ['\u0085answer\u0085', '\u0085answer\u0085'],
    ['\u001fanswer\u001f', '\u001fanswer\u001f'],
  ])('uses ECMAScript whitespace for %j', (value, expected) => {
    expect(trimText(value)).toBe(expected);
  });
});

describe('percent and plural', () => {
  it.each([
    [0, '0.0%'],
    [0.855, '85.5%'],
    [1, '100.0%'],
  ])('writes the fraction %j as %j', (fraction, expected) => {
    expect(percent(fraction)).toBe(expected);
  });

  it.each([
    [0, '0 cases'],
    [1, '1 case'],
    [2, '2 cases'],
  ])('writes the count %j as %j', (count, expected) => {
    expect(plural(count, 'case')).toBe(expected);
  });
});

describe('requireText and snapshotLabels', () => {
  it('name the option and show the value of a text that is not valid', () => {
    expect(() => requireText('generateCases: name', '')).toThrow(
      new TypeError('generateCases: name must be a non-empty string, got ""'),
    );
    expect(() => requireText('name', 5)).toThrow(
      new TypeError('name must be a non-empty string, got 5'),
    );
    expect(() => requireText('name', 'x')).not.toThrow();
  });

  it('accept no labels, and an object of strings, and refuse the rest', () => {
    expect(snapshotLabels(undefined)).toBeUndefined();
    expect(snapshotLabels({ a: 'b' })).toEqual({ a: 'b' });
    expect(() => snapshotLabels([])).toThrow(
      new TypeError('labels must be an object of strings, got []'),
    );
    expect(() => snapshotLabels({ a: 1 })).toThrow(
      new TypeError('labels.a must be a string, got 1'),
    );
  });

  it('give the longest delay that a timer takes', () => {
    expect(MAX_TIMER_MS).toBe(2_147_483_647);
  });
});

describe('caseRowTooDeep', () => {
  it('accepts the limit and rejects one level more', () => {
    expect(MAX_CASE_FILE_DEPTH).toBe(64);
    let row: unknown = {};
    for (let level = 1; level < MAX_CASE_FILE_DEPTH - 2; level++) row = [row];
    expect(caseRowTooDeep(row)).toBe(false);
    expect(caseRowTooDeep([row])).toBe(true);
  });
});

describe('jsonLevels', () => {
  it.each([
    ['a string', 'text', 0],
    ['a number', 5, 0],
    ['null', null, 0],
    ['an empty array', [], 1],
    ['an empty object', {}, 1],
    ['an array in an array', [[]], 2],
    ['an object in an array in an object', { a: [{}] }, 3],
    ['the deepest of two members', [[1], [[[]]]], 4],
    ['a scalar inside a deep array', [[[[1]]]], 4],
  ])('counts %s', (_name, value, levels) => {
    expect(jsonLevels(value)).toBe(levels);
  });

  it('does not recurse, so a value of 100000 levels is counted', () => {
    let value: unknown = [];
    for (let level = 1; level < 100_000; level++) value = [value];
    expect(jsonLevels(value)).toBe(100_000);
  });

  it('counts a class instance and a Map as scalars', () => {
    expect(jsonLevels([new Map([[1, [2]]])])).toBe(1);
  });
});

describe('canonicalJson reads', () => {
  it('reads no value of a key that it refuses', () => {
    const value = {
      get '\ud800'(): unknown {
        throw new Error('read the value of a refused key');
      },
    };
    expect(() => canonicalJson(value)).toThrow('canonicalJson: a string has a lone surrogate');
  });

  it('reads no value that comes after the first problem', () => {
    const value = {
      a: Number.NaN,
      get z(): unknown {
        throw new Error('read after the first problem');
      },
    };
    expect(() => canonicalJson(value)).toThrow('canonicalJson: NaN is not valid JSON');
  });

  it('reads the toJSON of a value once, and calls it on the value', () => {
    let reads = 0;
    const value = {
      get toJSON() {
        reads++;
        return function (this: unknown) {
          return { self: this === value };
        };
      },
    };
    expect(canonicalJson(value)).toBe('{"self":true}');
    expect(reads).toBe(1);
  });
});

describe('sha256Hex', () => {
  it('gives 64 lowercase hex digits, without a prefix', async () => {
    expect(await sha256Hex('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
  });

  it.each(['', 'héllo 😀'])('hashes the UTF-8 bytes of %j like node:crypto', async (text) => {
    expect(await sha256Hex(text)).toBe(createHash('sha256').update(text, 'utf8').digest('hex'));
  });

  it.each(['\ud800', '\udfff', 'a\ud800b'])('rejects a lone surrogate in %j', async (text) => {
    await expect(sha256Hex(text)).rejects.toThrow(TypeError);
  });
});

describe('describeValue', () => {
  it('gives the JSON text of a value', () => {
    expect(describeValue({ a: [1, 'b', null] })).toBe('{"a":[1,"b",null]}');
    expect(describeValue('text')).toBe('"text"');
    expect(describeValue(undefined)).toBe('undefined');
    expect(describeValue(null)).toBe('null');
  });

  it('shows the numbers that JSON cannot write', () => {
    expect(describeValue(Number.NaN)).toBe('NaN');
    expect(describeValue(Number.NEGATIVE_INFINITY)).toBe('-Infinity');
  });

  it('writes a bigint, also inside an object', () => {
    expect(describeValue(12n)).toBe('12n');
    expect(describeValue({ n: 2n })).toBe('{"n":"2n"}');
  });

  it('shows a number that is not finite inside a value, as it shows one alone', () => {
    // JSON.stringify writes them as null, which would hide the value that is wrong.
    expect(describeValue([Number.NaN, 1, Number.POSITIVE_INFINITY])).toBe('[NaN,1,Infinity]');
    expect(describeValue({ a: Number.NEGATIVE_INFINITY, b: { c: Number.NaN } })).toBe(
      '{"a":-Infinity,"b":{"c":NaN}}',
    );
    // A string that looks like the marker is a string.
    expect(describeValue('NaN')).toBe('"NaN"');
    expect(describeValue(['NaN', '-Infinity'])).toBe('["NaN","-Infinity"]');
  });

  it.each([
    [-0, '0'],
    [1e21, '1e+21'],
    [1.5, '1.5'],
    [Number.POSITIVE_INFINITY, 'Infinity'],
  ])('writes the number %s as ECMAScript does, alone and in an array', (value, text) => {
    expect(describeValue(value)).toBe(text);
    expect(describeValue([value])).toBe(`[${text}]`);
  });

  it('does not read a string or a key that starts with NUL as the mark of a number', () => {
    // The replacer marks a number that is not finite with a NUL character in front of its text.
    expect(describeValue('\u0000NaN')).toBe('"\\u0000NaN"');
    expect(describeValue(['\u0000-Infinity'])).toBe('["\\u0000-Infinity"]');
    expect(describeValue({ '\u0000Infinity': 1 })).toBe('{"\\u0000Infinity":1}');
    expect(describeValue('\u0000')).toBe('"\\u0000"');
    // A String object is a string for JSON, but the replacer sees an object.
    expect(describeValue([new String('\u0000NaN'), Number.NaN])).toBe('["\\u0000NaN",NaN]');
  });

  it('tells the mark of a number from a string or a key that looks like it, in one value', () => {
    const value = {
      '\u0000NaN': Number.NaN,
      a: '\u0000NaN',
      // The quote in the first string is escaped: it does not start a string of its own.
      b: ['x"\u0000Infinity', Number.NEGATIVE_INFINITY, '\u0000\u0000x'],
    };
    expect(describeValue(value)).toBe(
      '{"\\u0000NaN":NaN,"a":"\\u0000NaN","b":["x\\"\\u0000Infinity",-Infinity,"\\u0000\\u0000x"]}',
    );
  });

  it('never throws, whatever the value is', () => {
    const boom = (): never => {
      throw new Error('boom');
    };
    const cycle: { self?: unknown } = {};
    cycle.self = cycle;
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    const values: unknown[] = [
      cycle,
      {
        get value() {
          return boom();
        },
      },
      { toJSON: boom },
      { [Symbol.toStringTag]: boom, toJSON: boom },
      new Proxy({}, { get: boom }),
      revoked.proxy,
      Object.create(null),
      Symbol('s'),
      () => 1,
    ];
    for (const value of values) expect(typeof describeValue(value)).toBe('string');
  });

  it('falls back to the tag of the value, and then to a fixed text', () => {
    const boom = (): never => {
      throw new Error('boom');
    };
    const cycle: { self?: unknown } = {};
    cycle.self = cycle;
    expect(describeValue(cycle)).toBe('[object Object]');
    expect(describeValue(new Proxy({}, { get: boom }))).toBe('[unprintable value]');
  });

  it('clips long text to 200 characters, and never splits a surrogate pair', () => {
    expect(describeValue('x'.repeat(198))).toBe(`"${'x'.repeat(198)}"`);
    expect(describeValue('x'.repeat(199))).toBe(`"${'x'.repeat(199)}…`);
    const clipped = describeValue('😀'.repeat(300));
    expect(clipped.isWellFormed()).toBe(true);
    expect(Array.from(clipped)).toHaveLength(201);
    expect(clipped.endsWith('…')).toBe(true);
  });
});

describe('isPlainObject', () => {
  class Point {}

  it.each([{}, { a: 1 }, Object.create(null), JSON.parse('{"a":{"b":1}}')])(
    'accepts the object %j',
    (value) => {
      expect(isPlainObject(value)).toBe(true);
    },
  );

  it.each([
    [[]],
    [null],
    [undefined],
    [new Date()],
    [new Map()],
    [new Point()],
    [Object.create({})],
    [() => ({})],
    ['text'],
    [1],
  ])('rejects %j', (value) => {
    expect(isPlainObject(value)).toBe(false);
  });

  it('accepts an object from another realm, where Object.prototype is not ours', () => {
    const value = foreign('({ a: 1 })');
    expect(value instanceof Object).toBe(false);
    expect(isPlainObject(value)).toBe(true);
    expect(isPlainObject(foreign('Object.create(null)'))).toBe(true);
    expect(isPlainObject(foreign('JSON.parse(\'{"a":{"b":1}}\')'))).toBe(true);
  });

  it.each(['[]', 'new Date()', 'new Map()', 'new (class Point {})()', 'Object.create({})'])(
    'rejects %s from another realm',
    (code) => {
      expect(isPlainObject(foreign(code))).toBe(false);
    },
  );
});

describe('canonicalJson', () => {
  it('writes an object from another realm like an object of the caller', () => {
    expect(canonicalJson(foreign('({ b: 2, a: [1, { d: 4, c: 3 }] })'))).toBe(
      '{"a":[1,{"c":3,"d":4}],"b":2}',
    );
  });

  it('still refuses a Map from another realm', () => {
    expect(() => canonicalJson(foreign('new Map()'))).toThrow(TypeError);
  });

  it('lets an error of the caller pass: a getter that throws is not a value that is not JSON', () => {
    const value = {
      get a(): number {
        throw new RangeError('boom');
      },
    };
    expect(() => canonicalJson(value)).toThrow(new RangeError('boom'));
  });
});

describe('errorMessage', () => {
  it('gives the message of an error, also one from another realm', () => {
    expect(errorMessage(new TypeError('fetch failed'))).toBe('fetch failed');
    const error = foreign('new TypeError("fetch failed")');
    expect(error instanceof Error).toBe(false);
    expect(errorMessage(error)).toBe('fetch failed');
  });

  it('reads any object that has a string message', () => {
    expect(errorMessage({ message: 'plain object' })).toBe('plain object');
  });

  it('describes a value that has no string message', () => {
    expect(errorMessage({ message: 5 })).toBe('{"message":5}');
    expect(errorMessage('boom')).toBe('"boom"');
    expect(errorMessage(42)).toBe('42');
    expect(errorMessage(undefined)).toBe('undefined');
    expect(errorMessage(null)).toBe('null');
    expect(errorMessage(Object.create(null))).toBe('{}');
  });

  it('never throws, whatever the value is', () => {
    const boom = (): never => {
      throw new Error('boom');
    };
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    const values: unknown[] = [
      {
        get message() {
          return boom();
        },
      },
      new Proxy({}, { get: boom, has: boom }),
      revoked.proxy,
      { toJSON: boom },
    ];
    for (const value of values) expect(typeof errorMessage(value)).toBe('string');
  });
});

describe('misuseError', () => {
  it('is a TypeError with the message, and with the cause when one is given', () => {
    const error = misuseError('exact: case a has no expected value');
    expect(error).toBeInstanceOf(TypeError);
    expect(error.message).toBe('exact: case a has no expected value');
    expect('cause' in error).toBe(false);
    const cause = new Error('the first error');
    expect(misuseError('wrapped', { cause }).cause).toBe(cause);
  });

  it('starts its stack at the caller, not inside the factory', () => {
    const [first] = (misuseError('where am I').stack ?? '').split('\n').slice(1);
    expect(first).not.toContain('misuseError');
  });

  it('leaves no property that JSON or a runner would write', () => {
    const error = misuseError('quiet', { cause: new Error('inner') });
    expect(Object.keys(error)).toEqual([]);
    expect(JSON.stringify(error)).toBe('{}');
  });

  /** A one-case eval whose scorer throws what the test gives. */
  async function scoredWith(thrown: unknown) {
    const scorer = {
      name: 'needs-expected',
      version: '1',
      score: (): never => {
        throw thrown;
      },
    };
    const result = await runEval(
      defineEval({
        name: 'misuse',
        dataset: { id: 'misuse', cases: [{ id: 'a', input: 'x' }] },
        task: (input: string) => input,
        scorers: [scorer],
      }),
    );
    return result.cases[0];
  }

  it('ends the trial in error, with the class TypeError, not in fail', async () => {
    const message = 'needs-expected: case a has no expected value';
    const result = await scoredWith(misuseError(message));
    expect(result).toMatchObject({ outcome: 'error', failures: 0, errors: 1 });
    expect(result?.trials[0]?.error).toMatchObject({ name: 'TypeError', message });
    expect(result?.reason).toContain(message);
  });

  it('differs from a plain TypeError, which is a fail with the message as its reason', async () => {
    const result = await scoredWith(new TypeError('output must be a string'));
    expect(result).toMatchObject({ outcome: 'fail', failures: 1, errors: 0 });
    expect(result?.trials[0]?.scores[0]).toMatchObject({
      pass: false,
      reason: 'output must be a string',
    });
  });
});
