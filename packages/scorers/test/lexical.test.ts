import { defineEval, runEval } from '@trialkit/core';
import { describe, expect, it } from 'vitest';
import { bleu, membership, type RougeVariant, rouge } from '../src/index.js';
import { bleuTokens, normalizeMembership, rougeTokens } from '../src/lexical.js';
import { readFixture, scoreOf } from './helpers.js';

interface Row {
  why: string;
  output: string;
  expected: string | string[];
  variant?: RougeVariant;
  stem?: boolean;
  weights?: number[];
  value: number;
  pass: boolean;
}
const fixture = readFixture<{
  tokens: {
    why: string;
    text: string;
    stem: boolean;
    rouge: string[];
    bleu: string[];
    normalized: string;
  }[];
  rouge: Row[];
  bleu: Row[];
  membership: Row[];
  referenceLimits: { why: string; text: string; count: number; error: string }[];
}>('lexical.json');

describe('shared lexical contract', () => {
  it.each(fixture.tokens)('$why', (row) => {
    expect(rougeTokens(row.text, row.stem)).toEqual(row.rouge);
    expect(bleuTokens(row.text)).toEqual(row.bleu);
    expect(normalizeMembership(row.text)).toBe(row.normalized);
  });
  for (const kind of ['rouge', 'bleu', 'membership'] as const) {
    it.each(fixture[kind])(`${kind}: $why`, async (row) => {
      let scorer = membership();
      if (kind === 'rouge') scorer = rouge({ variant: row.variant, stem: row.stem });
      if (kind === 'bleu') scorer = bleu({ weights: row.weights });
      const result = await scoreOf(scorer, row.output, row.expected);
      expect(scorer.version).toBe('2');
      expect(result.value).toBeCloseTo(row.value, 14);
      expect(result.pass).toBe(row.pass);
      expect(result.reason).toContain('expected');
    });
  }

  it.each(fixture.referenceLimits)('$why', async (row) => {
    const result = await runEval(
      defineEval({
        name: 'membership-reference-first',
        dataset: {
          cases: [
            { id: 'bare', input: 'q' },
            { id: 'null', input: 'q', expected: null },
            { id: 'present', input: 'q', expected: 'a' },
          ],
        },
        task: () => row.text.repeat(row.count),
        scorers: [membership()],
      }),
    );
    expect(result.cases.map((item) => item.outcome)).toEqual(['error', 'error', 'fail']);
    for (const item of result.cases.slice(0, 2)) {
      expect(item.reason).toContain(`membership: case ${item.caseId} has no expected value`);
      expect(item.trials[0]?.error?.name).toBe('TypeError');
    }
    expect(result.cases[2]?.reason).toContain(row.error);
  });
});

for (const factory of [rouge, bleu, membership]) {
  describe(`${factory.name} options and limits`, () => {
    it('rejects unknown options and invalid common options at creation', () => {
      for (const options of [
        { typo: true },
        { name: '' },
        { name: null },
        { output: 1 },
        { expected: 1 },
      ]) {
        expect(() => factory(options as never)).toThrow();
      }
    });
    it('validates fixed and case references, including every alternative', async () => {
      const invalid =
        factory === rouge
          ? [[], ['cat'], null]
          : [[], ['cat', 1], null, new Array(101).fill('cat')];
      for (const expected of invalid) {
        expect(() => factory({ expected } as never)).toThrow();
        await expect(scoreOf(factory(), 'cat', expected)).rejects.toThrow();
      }
      await expect(scoreOf(factory(), 'cat')).rejects.toThrow('no expected value');
      await expect(scoreOf(factory({ expected: () => undefined }), 'cat', 'cat')).rejects.toThrow(
        'expected picker returned no value for case case-1',
      );
      await expect(scoreOf(factory(), 1, 'cat')).rejects.toThrow('output must be a string');
    });
    it('enforces token and code-point boundaries on both sides', async () => {
      const limit = Array.from({ length: 1000 }, () => 'x').join(' ');
      expect((await scoreOf(factory(), limit, limit)).pass).toBe(true);
      expect(
        (await scoreOf(factory(), 'x'.repeat(10000), 'x'.repeat(10000))).value,
      ).toBeGreaterThan(0);
      for (const oversized of [`${limit} x`, 'x'.repeat(10001), '😀'.repeat(10001)]) {
        await expect(scoreOf(factory(), oversized, 'x')).rejects.toThrow(/exceeds/);
        await expect(scoreOf(factory(), 'x', oversized)).rejects.toThrow(/exceeds/);
        expect(() => factory({ expected: oversized })).toThrow(/exceeds/);
      }
      if (factory !== rouge) {
        expect(() => factory({ expected: ['x', `${limit} x`] } as never)).toThrow(/exceeds/);
        expect((await scoreOf(factory(), 'x', new Array(100).fill('x'))).value).toBeGreaterThan(0);
      }
    });
    it('uses pickers, names, fixed references and explicit undefined defaults', async () => {
      const scorer = factory({
        name: 'custom',
        output: (value: { text: string }) => value.text,
        expected: (value: { reference: string }) => value.reference,
      });
      expect(scorer.name).toBe('custom');
      expect(
        (await scoreOf(scorer, { text: 'cat sat on mat' }, { reference: 'cat sat on mat' })).pass,
      ).toBe(true);
      expect((await scoreOf(factory({ expected: 'cat sat on mat' }), 'cat sat on mat')).pass).toBe(
        true,
      );
      expect(
        await scoreOf(
          factory({ name: undefined, output: undefined, expected: undefined }),
          'cat sat on mat',
          'cat sat on mat',
        ),
      ).toEqual(await scoreOf(factory(), 'cat sat on mat', 'cat sat on mat'));
    });
    it('classifies bad references as errors and bad output as failure with inferred types', async () => {
      const cases: { id: string; input: string; expected?: string | number }[] = [
        { id: 'pass', input: 'pass', expected: 'cat sat on mat' },
        { id: 'bad-reference', input: 'pass', expected: 1 },
        { id: 'missing', input: 'pass' },
        { id: 'bad-output', input: 'bad', expected: 'cat sat on mat' },
      ];
      const evaluation = defineEval({
        name: 'lexical',
        dataset: { cases },
        task: (input) => ({ text: input === 'bad' ? 1 : 'cat sat on mat' }),
        scorers: [factory({ output: (value: { text: unknown }) => value.text as string })],
      });
      const result = await runEval(evaluation);
      expect(result.cases.map((row) => row.outcome)).toEqual(['pass', 'error', 'error', 'fail']);
    });
  });
}

it('pins threshold validation, equality boundaries and defaults', async () => {
  for (const factory of [rouge, bleu]) {
    for (const threshold of [NaN, Infinity, -Infinity, -0.1, 1.1, true, '0.5', null]) {
      expect(() => factory({ threshold } as never)).toThrow(/threshold/);
    }
    expect((await scoreOf(factory({ threshold: 0 }), '', '')).pass).toBe(true);
    expect(
      (await scoreOf(factory({ threshold: 1 }), 'cat sat on mat', 'cat sat on mat')).pass,
    ).toBe(true);
    expect(await scoreOf(factory({ threshold: undefined }), 'cat', 'cat')).toEqual(
      await scoreOf(factory(), 'cat', 'cat'),
    );
  }
  expect((await scoreOf(rouge({ threshold: 0.5, stem: false }), 'cat dog', 'cat bird')).pass).toBe(
    true,
  );
  expect(
    (await scoreOf(rouge({ threshold: 0.5001, stem: false }), 'cat dog', 'cat bird')).pass,
  ).toBe(false);
  for (const options of [{ variant: 'rouge3' }, { variant: null }, { stem: 1 }, { stem: null }]) {
    expect(() => rouge(options as never)).toThrow();
  }
  expect((await scoreOf(rouge(), 'relate', 'relational')).value).toBe(1);
});

it('validates and snapshots BLEU weights and reference arrays', async () => {
  for (const weights of [
    [],
    [0],
    [1, 1],
    [1, 0, 0, 0, 0],
    [-1, 2],
    [NaN],
    [Infinity],
    ['1'],
    [true],
    null,
  ]) {
    expect(() => bleu({ weights } as never)).toThrow(/weights/);
  }
  const weights = [1];
  const references = ['cat'];
  const scorer = bleu({ weights, expected: references });
  weights[0] = 0;
  references[0] = 'dog';
  expect((await scoreOf(scorer, 'cat')).value).toBe(1);
  const members = ['cat'];
  const member = membership({ expected: members });
  members[0] = 'dog';
  expect((await scoreOf(member, 'cat')).pass).toBe(true);
  expect((await scoreOf(bleu({ weights: [0, 1] }), 'a b', 'a b')).value).toBe(1);
  expect((await scoreOf(bleu({ weights: [0, 0, 1] }), 'a b c', 'a b c')).value).toBe(1);
  expect((await scoreOf(bleu({ weights: [0, 0, 0, 1] }), 'a b c d', 'a b c d')).value).toBe(1);
});

it('stems a long y sequence without recursion and keeps n-gram boundaries collision-free', async () => {
  const text = 'y'.repeat(10000);
  expect((await scoreOf(rouge(), text, text)).value).toBe(1);
  expect((await scoreOf(bleu({ weights: [0, 1] }), 'a\0b c z', 'a b\0c z')).value).toBeCloseTo(
    0.05,
    14,
  );
});

it('infers all public scorer pickers inside defineEval without generics or casts', async () => {
  const pickers = {
    output: (value: { text: string }) => value.text,
    expected: (value: { reference: string }) => value.reference,
  };
  const evaluation = defineEval({
    name: 'inferred-lexical',
    dataset: {
      cases: [
        {
          id: 'one',
          input: { prompt: 'cat sat on mat' },
          expected: { reference: 'cat sat on mat' },
        },
      ],
    },
    task: (input) => ({ text: input.prompt }),
    scorers: [rouge(pickers), bleu(pickers), membership(pickers)],
  });
  const result = await runEval(evaluation);
  expect(result.cases[0]?.outcome).toBe('pass');
  expect(result.cases[0]?.trials[0]?.scores.map((score) => score.value)).toEqual([1, 1, 1]);
});
