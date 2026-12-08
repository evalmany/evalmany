import { defineEval, type EvalDefinition, runEval } from '@trialkit/core';
import { expect, expectTypeOf, it } from 'vitest';
import { listMatch } from '../src/index.js';
import { readFixture, scoreOf } from './helpers.js';

const cases =
  readFixture<
    {
      why: string;
      output: (number | string)[];
      expected: (number | string)[];
      weights?: number[][];
      allowExtra?: boolean;
      exact?: boolean;
      pairs: number[][];
      value: number;
      pass: boolean;
    }[]
  >('list-match.json');

it.each(cases)(
  'scores $why',
  async ({ output, expected, weights, pairs, value, pass, allowExtra, exact }) => {
    const calls: number[][] = [];
    const similarity = (a: unknown, b: unknown) => {
      if (typeof a !== 'number' || typeof b !== 'number') throw new TypeError('expected indices');
      calls.push([a, b]);
      return weights?.[a]?.[b] ?? NaN;
    };
    const result = await scoreOf(
      listMatch({ allowExtra, similarity: weights && similarity }),
      output,
      expected,
    );
    if (exact) expect(result.value).toBe(value);
    else expect(result.value).toBeCloseTo(value, 15);
    expect(result.pass).toBe(pass);
    expect(result.data).toEqual({ pairs });
    if (weights)
      expect(calls).toEqual(output.flatMap((_, i) => expected.map((_item, j) => [i, j])));
    if (pass && value < 0.8) expect(result.reason).toContain('within rounding');
  },
);

it('infers the eval from typed pickers without generic arguments', async () => {
  const definition = defineEval({
    name: 'typed list',
    dataset: { id: 'lists', cases: [{ id: 'a', input: 2, expected: { names: ['2'] } }] },
    task: (input) => ({ ids: [input] }),
    scorers: [
      listMatch({
        output: (output: { ids: number[] }) => output.ids,
        expected: (expected: { names: string[] }) => expected.names,
        similarity: (a, b) => {
          expectTypeOf(a).toEqualTypeOf<unknown>();
          expectTypeOf(b).toEqualTypeOf<unknown>();
          return Number(String(a) === b);
        },
      }),
    ],
  });
  expectTypeOf(definition).toEqualTypeOf<
    EvalDefinition<number, { ids: number[] }, { names: string[] }>
  >();
  expect((await runEval(definition)).summary.ok).toBe(true);
});

it('rejects promises and never reads a thenable', async () => {
  let reads = 0;
  const thenable = Object.defineProperty({}, 'then', {
    enumerable: true,
    get() {
      reads++;
      return (resolve: (value: number) => void) => resolve(1);
    },
  });
  const promise = Promise.resolve(1);
  for (const value of [promise, thenable]) {
    const matching = listMatch({ similarity: () => value as number });
    await expect(scoreOf(matching, ['a'], ['a'])).rejects.toThrow(/similarity.*number/);
  }
  expect(reads).toBe(0);
});

it('caps recorded pairs and unmatched indices', async () => {
  const result = await scoreOf(listMatch(), Array(12).fill('a'), Array(6).fill('a'));
  expect(result.data).toEqual({
    pairs: [
      [0, 0, 1],
      [1, 1, 1],
      [2, 2, 1],
      [3, 3, 1],
      [4, 4, 1],
    ],
  });
  expect(result.reason).toContain('0->0, 1->1, 2->2, 3->3, 4->4 (+1 more)');
  expect(result.reason).toContain(
    'unmatched output 6, 7, 8, 9, 10 (+1 more); unmatched expected none',
  );
});

it('refuses oversize or sparse lists and an excessive default edit budget', async () => {
  const maximum = Array(200).fill('a');
  expect((await scoreOf(listMatch({ expected: [] }), maximum)).value).toBe(0);
  expect(() => listMatch({ expected: Array(201).fill('a') })).toThrow('200');
  await expect(scoreOf(listMatch(), Array(201).fill('a'), [])).rejects.toThrow('200');
  await expect(scoreOf(listMatch(), Array(1), [])).rejects.toThrow('slot');
  await expect(scoreOf(listMatch(), ['😀'.repeat(10001)], [])).rejects.toThrow('10000');
  await expect(scoreOf(listMatch(), ['a'.repeat(1500)], ['b'.repeat(1500)])).rejects.toThrow(
    '2000000',
  );
  await expect(
    scoreOf(listMatch(), Array(101).fill(''), ['a'.repeat(10000), 'b'.repeat(10000)]),
  ).rejects.toThrow('2000000');
});

it('validates options at creation and snapshots a fixed expected list', async () => {
  expect(() => listMatch({ allowExtra: 'yes' } as never)).toThrow(/allowExtra.*"yes"/);
  expect(() => listMatch({ similarity: 'levenshtein' } as never)).toThrow(
    /similarity.*"levenshtein"/,
  );
  expect(() => listMatch({ threshold: NaN })).toThrow(/threshold.*NaN/);
  expect(() => listMatch({ expected: [1] })).toThrow(/expected.*string/);
  const expected = ['a'];
  const scorer = listMatch({ expected });
  expected[0] = 'b';
  expect((await scoreOf(scorer, ['a'])).pass).toBe(true);
});

it.each([true, NaN, Infinity, -0.1, 1.1, '1'])(
  'records invalid similarity %s as misuse',
  async (value) => {
    const result = await runEval(
      defineEval({
        name: 'invalid similarity',
        dataset: { id: 'lists', cases: [{ id: 'a', input: ['a'], expected: ['a'] }] },
        task: (input) => input,
        scorers: [listMatch({ similarity: () => value as number })],
      }),
    );
    expect(result.cases[0]?.trials[0]).toMatchObject({
      outcome: 'error',
      errorClass: 'misuse',
      scores: [],
    });
  },
);

it('includes equality at threshold zero', async () => {
  expect(await scoreOf(listMatch({ threshold: 0 }), ['a'], ['b'])).toMatchObject({
    value: 0,
    pass: true,
  });
});
