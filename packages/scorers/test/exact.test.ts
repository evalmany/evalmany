import { describeValue } from '@trialkit/core/util';
import { describe, expect, it } from 'vitest';
import { exact } from '../src/index.js';
import { readFixture, scoreOf } from './helpers.js';

describe('exact', () => {
  const trimCases =
    readFixture<{ why: string; output: string; expected: string; pass: boolean }[]>(
      'scorer-strings.json',
    );
  it.each(trimCases)('$why', async (row) => {
    expect((await scoreOf(exact({ trim: true }), row.output, row.expected)).pass).toBe(row.pass);
  });

  it('passes equal JSON values and fails different ones', async () => {
    const scorer = exact();
    expect(await scoreOf(scorer, { a: [1, 'x', null] }, { a: [1, 'x', null] })).toMatchObject({
      value: 1,
      pass: true,
    });
    expect(await scoreOf(scorer, [1, 2], [2, 1])).toMatchObject({ value: 0, pass: false });
    expect(await scoreOf(scorer, true, false)).toMatchObject({ value: 0, pass: false });
    expect(await scoreOf(scorer, { a: 1 }, { a: 1, b: 2 })).toMatchObject({ pass: false });
  });

  // One difference at a time: a default of `true` for one option alone must change an answer.
  it('compares strings exactly by default and folds case and trim when asked', async () => {
    expect((await scoreOf(exact(), 'Billing', 'billing')).pass).toBe(false);
    expect((await scoreOf(exact(), ' billing', 'billing')).pass).toBe(false);
    expect((await scoreOf(exact({ ignoreCase: true }), ' billing', 'billing')).pass).toBe(false);
    expect((await scoreOf(exact({ trim: true }), 'Billing', 'billing')).pass).toBe(false);
    expect((await scoreOf(exact({ ignoreCase: true }), 'HI', 'hi')).pass).toBe(true);
    expect((await scoreOf(exact({ trim: true }), '  hi\n', 'hi')).pass).toBe(true);
    expect((await scoreOf(exact({ trim: true, ignoreCase: true }), ' HI ', 'hi')).pass).toBe(true);
  });

  it('compares arrays by their length and by every item', async () => {
    expect((await scoreOf(exact(), [1, 2], [1, 2])).pass).toBe(true);
    expect((await scoreOf(exact(), [], [])).pass).toBe(true);
    for (const [output, expected] of [
      [[1], [1, 2]],
      [[1, 2], [1]],
      [
        [1, 2],
        [1, 3],
      ],
      [
        [1, 2],
        [3, 2],
      ],
      [[], [undefined]],
    ] as const) {
      expect((await scoreOf(exact(), output, expected)).pass).toBe(false);
    }
  });

  it('compares objects by their keys and by every value, in any key order', async () => {
    expect((await scoreOf(exact(), { a: 1, b: 2 }, { b: 2, a: 1 })).pass).toBe(true);
    expect((await scoreOf(exact(), {}, {})).pass).toBe(true);
    for (const [output, expected] of [
      [{ a: 1 }, { a: 1, b: 2 }],
      [{ a: 1, b: 2 }, { a: 1 }],
      [
        { a: 1, b: 2 },
        { a: 1, b: 3 },
      ],
      [
        { a: 1, b: 2 },
        { a: 0, b: 2 },
      ],
      [{ a: 1 }, { b: 1 }],
      [{ a: undefined }, { b: undefined }],
    ] as const) {
      expect((await scoreOf(exact(), output, expected)).pass).toBe(false);
    }
  });

  // Values of different kinds are different, also when they look alike (the same length, no keys).
  it('does not equate values of different kinds', async () => {
    for (const [output, expected] of [
      [1, '1'],
      ['a', ['a']],
      [[], ''],
      [{}, []],
      [[], {}],
      [5, {}],
      [{}, 5],
      [null, {}],
      [{}, null],
      [null, 0],
      [true, 1],
    ] as const) {
      expect((await scoreOf(exact({ expected }), output)).pass).toBe(false);
    }
    // The folding options change strings only.
    const folding = exact({ trim: true, ignoreCase: true });
    expect((await scoreOf(folding, 5, 5)).pass).toBe(true);
    expect((await scoreOf(folding, 5, ' 5 ')).pass).toBe(false);
    expect((await scoreOf(folding, 'a', 1)).pass).toBe(false);
    expect((await scoreOf(folding, 1, 'a')).pass).toBe(false);
  });

  it('applies string folding inside nested values', async () => {
    const scorer = exact({ ignoreCase: true, trim: true });
    expect((await scoreOf(scorer, { name: [' Ada '] }, { name: ['ada'] })).pass).toBe(true);
  });

  it('reads the field to score and the expected value from picker functions', async () => {
    const scorer = exact({
      output: (output: { answer: { text: string } }) => output.answer.text,
      expected: (expected: { text: string }) => expected.text,
    });
    const result = await scoreOf(scorer, { answer: { text: 'yes' } }, { text: 'yes' });
    expect(result).toMatchObject({ value: 1, pass: true });
  });

  it('takes the expected value as a literal, and then needs none in the case', async () => {
    const scorer = exact({ expected: 'OK', ignoreCase: true });
    expect(await scoreOf(scorer, 'ok')).toMatchObject({ value: 1, pass: true });
    expect(await scoreOf(scorer, 'no', 'ok')).toMatchObject({ value: 0, pass: false });
    expect((await scoreOf(exact({ expected: null }), null)).pass).toBe(true);
  });

  it('fails when the output picker gives nothing, because the output has no such field', async () => {
    const scorer = exact({ output: (output: { name?: string }) => output.name });
    expect(await scoreOf(scorer, {}, 'Ada')).toMatchObject({
      pass: false,
      reason: 'expected "Ada", got undefined',
    });
  });

  it('throws when the case has no expected value', async () => {
    await expect(scoreOf(exact({ name: 'mine' }), 'x')).rejects.toThrow(
      'mine: case case-1 has no expected value',
    );
  });

  it('does not call the expected function for a case without expected, and throws', async () => {
    let calls = 0;
    const scorer = exact({
      name: 'mine',
      expected: (expected: { text: string }) => {
        calls += 1;
        return expected.text;
      },
    });
    await expect(scoreOf(scorer, 'x')).rejects.toThrow('mine: case case-1 has no expected value');
    expect(calls).toBe(0);
  });

  it('throws when the expected function returns nothing', async () => {
    const scorer = exact({ expected: (expected: { text?: string }) => expected.text });
    await expect(scoreOf(scorer, 'x', {})).rejects.toThrow(
      'expected picker returned no value for case case-1',
    );
  });

  it('throws a TypeError for an object that is not plain JSON, on either side and nested', async () => {
    const thrown = async (name: string, output: unknown, expected: unknown) => {
      const error = await scoreOf(exact({ name }), output, expected).then(
        () => undefined,
        (caught: unknown) => caught,
      );
      expect(error).toBeInstanceOf(TypeError);
      return (error as TypeError).message;
    };
    expect(await thrown('mine', new Map(), 'x')).toBe(
      'mine: exact compares plain JSON values, got [object Map]',
    );
    expect(await thrown('mine', 'x', new Date(0))).toBe(
      'mine: exact compares plain JSON values, got [object Date]',
    );
    expect(await thrown('exact', new Date(0), new Date(0))).toBe(
      'exact: exact compares plain JSON values, got [object Date]',
    );
    expect(await thrown('exact', { a: [new Set()] }, { a: [1] })).toBe(
      'exact: exact compares plain JSON values, got [object Set]',
    );
    // An instance of a class is not plain either, also when both sides are of the same class.
    class Point {}
    expect(await thrown('exact', new Point(), new Point())).toBe(
      'exact: exact compares plain JSON values, got [object Object]',
    );
  });

  // The first problem in the order of the text decides; Python reports the same member.
  it('reports the first member that is not plain JSON and stops at an earlier difference', async () => {
    const messageOf = async (output: unknown, expected: unknown) => {
      const error = await scoreOf(exact(), output, expected).catch((caught: unknown) => caught);
      return (error as TypeError).message;
    };
    expect(await messageOf({ a: new Set(), b: new Date(0) }, { a: 1, b: 1 })).toBe(
      'exact: exact compares plain JSON values, got [object Set]',
    );
    expect(await messageOf([new Date(0), new Map()], [1, 1])).toBe(
      'exact: exact compares plain JSON values, got [object Date]',
    );
    for (const [output, expected] of [
      [
        [1, 2n],
        [2, 2n],
      ],
      [
        [1, new Set()],
        [2, new Set()],
      ],
      [
        { a: 1, b: new Set() },
        { a: 2, b: new Set() },
      ],
    ] as const) {
      expect(await scoreOf(exact(), output, expected)).toMatchObject({ pass: false });
    }
  });

  it('describes a value that JSON cannot write, instead of throwing while it describes it', async () => {
    const result = await scoreOf(exact(), { n: 2n }, { n: 3 });
    expect(result).toMatchObject({ pass: false });
    expect(result.reason).toContain('2n');
  });

  it('reads the reached members once and never reads later getters for the reason', async () => {
    const reads: string[] = [];
    const value = (side: string, a: number) => ({
      get b() {
        throw new Error(`${side}.b should not be read`);
      },
      get a() {
        reads.push(`${side}.a`);
        return a;
      },
    });
    expect(await scoreOf(exact({ expected: value('reference', 2) }), value('output', 1))).toEqual({
      value: 0,
      pass: false,
      reason: 'at ["a"]: expected 2, got 1',
    });
    expect(reads).toEqual(['reference.a', 'output.a']);
  });

  it('bounds the path before formatting a reason for a long key', async () => {
    const key = 'a."'.repeat(400);
    const result = await scoreOf(exact(), { [key]: 1 }, { [key]: 2 });
    expect(result.reason).toBe(`at ${describeValue([key])}: expected 2, got 1`);
    expect(result.reason?.length).toBeLessThan(240);
  });

  it('has the name and version', () => {
    expect(exact()).toMatchObject({ name: 'exact', version: '6' });
  });
});
