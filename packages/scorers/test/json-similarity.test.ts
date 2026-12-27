import { runInNewContext } from 'node:vm';
import { defineEval, type EvalDefinition, infrastructureError, runEval } from '@evalmany/core';
import { expect, expectTypeOf, it } from 'vitest';
import { jsonSimilarity } from '../src/index.js';
import { readFixture, scoreOf } from './helpers.js';

const cases =
  readFixture<
    {
      why: string;
      output: unknown;
      expected: unknown;
      value: number;
      exact?: boolean;
      paths: string[];
      pass?: boolean;
    }[]
  >('json-similarity.json');

it.each(cases)('scores $why', async ({ output, expected, value, paths, pass, exact }) => {
  const result = await scoreOf(jsonSimilarity(), output, expected);
  if (exact) expect(result.value).toBe(value);
  else expect(result.value).toBeCloseTo(value, 15);
  expect(result.pass).toBe(pass ?? value >= 0.8);
  if (pass && value < 0.8) expect(result.reason).toContain('within rounding');
  expect([...(result.reason?.matchAll(/"([^"]*)" =/g) ?? [])].map((match) => match[1])).toEqual(
    paths,
  );
});

it('infers types with pickers and handles fixed null', async () => {
  const definition = defineEval({
    name: 'typed JSON',
    dataset: { id: 'json', cases: [{ id: 'a', input: 2, expected: { fields: { n: 2 } } }] },
    task: (n) => ({ answer: { n } }),
    scorers: [
      jsonSimilarity({
        output: (output: { answer: { n: number } }) => output.answer,
        expected: (expected: { fields: { n: number } }) => expected.fields,
      }),
    ],
  });
  expectTypeOf(definition).toEqualTypeOf<
    EvalDefinition<number, { answer: { n: number } }, { fields: { n: number } }>
  >();
  expect((await runEval(definition)).summary.ok).toBe(true);
  expect(await scoreOf(jsonSimilarity({ expected: null }), null)).toMatchObject({
    value: 1,
    pass: true,
  });
  expect(await scoreOf(jsonSimilarity({ expected: null, threshold: 0 }), false)).toMatchObject({
    value: 0,
    pass: true,
  });
  await expect(scoreOf(jsonSimilarity(), null)).rejects.toThrow('no expected value');
});

it('rejects non-JSON data on either side, even in an unmatched branch', async () => {
  const cycle: unknown[] = [];
  cycle[0] = cycle;
  let reads = 0;
  const accessor = {
    get x() {
      reads++;
      return 1;
    },
  };
  const hidden = Object.defineProperty({}, 'x', { value: 1 });
  for (const invalid of [
    NaN,
    Infinity,
    undefined,
    1n,
    '\ud800',
    new Date(),
    Array(1),
    cycle,
    accessor,
    hidden,
    Symbol('x'),
    () => 1,
    { ['\ud800']: 1 },
  ]) {
    expect(() => jsonSimilarity({ expected: { invalid } })).toThrow();
    await expect(scoreOf(jsonSimilarity(), { invalid }, {})).rejects.toThrow();
  }
  expect(reads).toBe(0);
  const run = await runEval(
    defineEval({
      name: 'bad JSON output',
      dataset: { id: 'json', cases: [{ id: 'a', input: 1, expected: {} }] },
      task: () => ({ unmatched: NaN }),
      scorers: [jsonSimilarity()],
    }),
  );
  expect(run.cases[0]?.trials[0]).toMatchObject({
    outcome: 'error',
    errorClass: 'misuse',
    scores: [],
  });
});

it('rejects non-plain objects without running JSON or description hooks', async () => {
  let calls = 0;
  class NonJson {
    toJSON() {
      calls++;
      return 'converted';
    }
  }
  class ArraySubclass extends Array {}
  const invalid = new NonJson();
  const malformedLength = new Proxy([], {
    getOwnPropertyDescriptor(target, key) {
      const property = Reflect.getOwnPropertyDescriptor(target, key);
      return key === 'length' ? { ...property, value: invalid } : property;
    },
  });
  for (const input of [invalid, malformedLength, new ArraySubclass()]) {
    expect(() => jsonSimilarity({ expected: input })).toThrow(/plain JSON|invalid length/);
    await expect(scoreOf(jsonSimilarity(), input, [])).rejects.toThrow(/plain JSON|invalid length/);
  }
  expect(calls).toBe(0);
});

it.each([new Error('ordinary trap failure'), infrastructureError('upstream trap failure')])(
  'propagates reflection errors unchanged from selected output or reference',
  async (error) => {
    const proxy = new Proxy(
      {},
      {
        getPrototypeOf() {
          throw error;
        },
      },
    );
    await expect(scoreOf(jsonSimilarity({ output: () => proxy }), {}, {})).rejects.toBe(error);
    await expect(scoreOf(jsonSimilarity({ expected: () => proxy }), {}, {})).rejects.toBe(error);
  },
);

it('uses the metric evidence prototype rule without reading constructor hooks', async () => {
  const foreign: unknown = runInNewContext('({ items: [1, { key: true }] })');
  const nullArray = Object.setPrototypeOf([1, { key: true }], null);
  expect(await scoreOf(jsonSimilarity(), { items: nullArray }, foreign)).toMatchObject({
    value: 1,
  });

  let reads = 0;
  const nestedPrototype: unknown[] = [];
  const customPrototype = Object.create(null);
  for (const prototype of [nestedPrototype, customPrototype]) {
    Object.defineProperty(prototype, 'constructor', {
      get() {
        reads++;
      },
    });
  }
  for (const invalid of [
    Object.setPrototypeOf([1], nestedPrototype),
    Object.create(customPrototype),
    { toJSON: 1 },
  ]) {
    expect(() => jsonSimilarity({ expected: invalid })).toThrow(TypeError);
    await expect(scoreOf(jsonSimilarity(), invalid, {})).rejects.toThrow(TypeError);
  }
  expect(reads).toBe(0);
});

it('enforces depth, node, text and edit-work limits', async () => {
  let deep: unknown = 0;
  for (let i = 0; i < 64; i++) deep = [deep];
  expect(await scoreOf(jsonSimilarity(), deep, deep)).toMatchObject({ value: 1 });
  expect(() => jsonSimilarity({ expected: [deep] })).toThrow('64 container levels');
  expect(() => jsonSimilarity({ expected: Array(9999).fill(null) })).not.toThrow();
  expect(() => jsonSimilarity({ expected: Array(10000).fill(null) })).toThrow('10000 nodes');
  const text = '😀'.repeat(10000);
  expect(() => jsonSimilarity({ expected: Array(5).fill(text) })).not.toThrow();
  expect(() => jsonSimilarity({ expected: [...Array(5).fill(text), 'a'] })).toThrow('100000');
  expect(() => jsonSimilarity({ expected: `${text}x` })).toThrow('10000 code points');
  expect(() => jsonSimilarity({ expected: { ['a'.repeat(10001)]: 1 } })).toThrow('key');
  expect(await scoreOf(jsonSimilarity(), text, text)).toMatchObject({ value: 1 });
  await expect(scoreOf(jsonSimilarity(), 'a'.repeat(1500), 'b'.repeat(1500))).rejects.toThrow(
    '2000000',
  );
});

it('bounds pointer text and validates options and fixed references at creation', async () => {
  expect(() => jsonSimilarity({ threshold: Infinity })).toThrow(/threshold.*Infinity/);
  expect(() => jsonSimilarity({ output: 'field' } as never)).toThrow(/output.*"field"/);
  const expected = { x: 1 };
  const scorer = jsonSimilarity({ expected });
  expected.x = 2;
  expect(await scoreOf(scorer, { x: 1 })).toMatchObject({ value: 1 });
  const result = await scoreOf(jsonSimilarity(), { ['x'.repeat(1000)]: null }, {});
  expect(result.reason).toContain(`"$/${'x'.repeat(78)}…" = 0`);
  expect(result.reason).not.toContain('x'.repeat(79));
});
