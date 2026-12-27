import { defineEval, runEval } from '@evalmany/core';
import { describe, expect, it, vi } from 'vitest';
import { ECMA_WHITESPACE } from '../src/common.js';
import { bleu, membership, type RougeVariant, rouge } from '../src/index.js';
import { normalizeMembership, rougeTokens } from '../src/lexical.js';
import { bleuTokens } from '../src/lexical-tokens.js';
import { readFixture, scoreOf } from './helpers.js';

vi.mock('../src/lexical-tokens.js', { spy: true });

interface Row {
  why: string;
  output: string;
  expected: string | string[];
  variant?: RougeVariant;
  stem?: boolean;
  weights?: number[];
  threshold?: number;
  reason?: string;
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
  membershipReferenceLimit: { text: string; count: number; suffix: string };
  membershipRawPrecedence: { text: string; count: number };
  weightSums: { weights: number[]; accepted: boolean }[];
  referenceSnapshots: {
    why: string;
    count: number;
    matchAt: number;
    oversizedAt?: number;
    declaredCount?: number;
    rejectedCount: string | null;
  }[];
  referenceLimits: { why: string; text: string; count: number; error: string }[];
}>('lexical.json');
const { versions } = readFixture<{ versions: Record<string, string> }>('scorers.json');

function lexicalScorer(kind: 'rouge' | 'bleu' | 'membership', row: Row) {
  if (kind === 'rouge') return rouge({ variant: row.variant, stem: row.stem });
  if (kind === 'bleu') return bleu({ weights: row.weights, threshold: row.threshold });
  return membership();
}

describe('shared lexical contract', () => {
  it.each(fixture.tokens)('$why', (row) => {
    expect(rougeTokens(row.text, row.stem)).toEqual(row.rouge);
    expect(bleuTokens(row.text)).toEqual(row.bleu);
    expect(normalizeMembership(row.text)).toBe(row.normalized);
  });
  for (const kind of ['rouge', 'bleu', 'membership'] as const) {
    it.each(fixture[kind])(`${kind}: $why`, async (row) => {
      const scorer = lexicalScorer(kind, row);
      const result = await scoreOf(scorer, row.output, row.expected);
      expect(scorer.version).toBe(versions[kind]);
      expect(result.value).toBeCloseTo(row.value, 14);
      expect(result.pass).toBe(row.pass);
      expect(result.reason).toContain('expected');
      if (row.reason !== undefined) {
        expect(result.value).toBe(row.value);
        expect(result.reason).toBe(row.reason);
        const run = await runEval(
          defineEval({
            name: 'bleu-boundary',
            dataset: { cases: [{ id: 'boundary', input: '', expected: row.expected }] },
            task: () => row.output,
            scorers: [scorer],
          }),
        );
        expect(run.cases[0]?.outcome).toBe(row.pass ? 'pass' : 'fail');
        expect(run.cases[0]?.trials[0]?.scores[0]?.value).toBe(row.value);
      }
    });
  }

  it.each(fixture.weightSums)(
    'bleu weights $weights: accepted $accepted',
    ({ weights, accepted }) => {
      if (accepted) expect(() => bleu({ weights })).not.toThrow();
      else expect(() => bleu({ weights })).toThrow('weights must sum to 1');
    },
  );

  it('keeps a subnormal brevity penalty instead of rounding it to zero', async () => {
    const reference = ['x', ...Array.from({ length: 721 }, () => 'y')].join(' ');
    const { value } = await scoreOf(bleu({ weights: [1] }), 'x', reference);
    expect(value).toBeGreaterThan(0);
    expect(value).toBeLessThan(1e-300);
  });

  for (const factory of [bleu, membership]) {
    it.each(fixture.referenceSnapshots)(`${factory.name}: $why`, async (row) => {
      const output = 'match';
      const declaredCount = row.declaredCount ?? 1;
      const references = new Proxy(['seed'], {
        get(target, key, receiver) {
          return key === 'length' ? declaredCount : Reflect.get(target, key, receiver);
        },
      });
      const values = new Map([[row.matchAt, output]]);
      if (row.oversizedAt !== undefined) values.set(row.oversizedAt, 'x'.repeat(10_001));
      let reads = 0;
      Object.defineProperty(references, Symbol.iterator, {
        value: function* () {
          for (let index = 0; index < row.count; index++) {
            reads++;
            yield values.get(index) ?? 'other';
          }
        },
      });
      const create = () =>
        factory === bleu
          ? bleu({ expected: references, weights: [1] })
          : membership({ expected: references });
      if (row.rejectedCount === null) {
        const result = await scoreOf(create(), output);
        expect(result).toMatchObject({ pass: true, value: 1 });
      } else {
        expect(create).toThrow(
          expect.objectContaining({
            name: 'TypeError',
            message: `${factory.name}: expected must be a string or an array of 1 to 100 strings, got ${row.rejectedCount} entries`,
          }),
        );
      }
      const validCount =
        Number.isInteger(declaredCount) && declaredCount >= 1 && declaredCount <= 100;
      expect(reads).toBe(validCount ? Math.min(row.count, 101) : 0);
    });
  }

  it('checks all raw membership references before normalization, all before output', async () => {
    const row = fixture.membershipReferenceLimit;
    const oversized = row.text.repeat(row.count) + row.suffix;
    const raw = fixture.membershipRawPrecedence;
    for (const [references, error] of [
      [['cat', oversized], '1000 tokens'],
      [[oversized, 'cat'], '1000 tokens'],
      [[oversized, raw.text.repeat(raw.count)], '10000 code points'],
    ] as const) {
      let calls = 0;
      const scorer = membership({
        output: () => {
          calls++;
          return 'cat';
        },
      });
      const run = await runEval(
        defineEval({
          name: 'normalized-references',
          dataset: { cases: [{ id: 'c', input: '', expected: references }] },
          task: () => 'cat',
          scorers: [scorer],
        }),
      );
      expect(run.cases[0]).toMatchObject({ outcome: 'error', errors: 1, failures: 0 });
      expect(run.cases[0]?.reason).toContain(error);
      expect(calls).toBe(0);
      expect(() => membership({ expected: references })).toThrow(error);
    }
  });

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
      for (const options of [{ typo: true }, { output: 1 }, { expected: 1 }]) {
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

it('reads only the declared indexed BLEU weights', async () => {
  const weights = [1];
  weights[Symbol.iterator] = () => [0, 0, 0, 0, 1].values();
  expect(await scoreOf(bleu({ weights }), 'cat', 'cat')).toMatchObject({
    value: 1,
    pass: true,
  });
});

it.each([true, false])('tokenizes references once per selection (fixed: %s)', async (fixed) => {
  const tokenization = vi.mocked(bleuTokens);
  tokenization.mockClear();
  const references = ['cat', 'dog'];
  const scorer = bleu({
    weights: [1],
    expected: fixed ? references : (selected: string[]) => selected,
  });
  expect(tokenization.mock.calls.flat()).toEqual(fixed ? references : []);
  for (let trial = 0; trial < 2; trial++) {
    expect(await scoreOf(scorer, 'cat hat', references)).toMatchObject({ value: 0.5, pass: true });
  }
  expect(tokenization.mock.calls.flat()).toEqual(
    fixed
      ? [...references, 'cat hat', 'cat hat']
      : [...references, 'cat hat', ...references, 'cat hat'],
  );
});

it.each([bleu, membership])(
  'keeps the first raw limit error before a later invalid type',
  (factory) => {
    expect(() => factory({ expected: ['x'.repeat(10001), 1] as never })).toThrow(
      '10000 code points',
    );
  },
);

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

it('splits on the characters that String.prototype.trim removes and no others', () => {
  const different: string[] = [];
  for (let code = 0; code <= 0xffff; code++) {
    const character = String.fromCharCode(code);
    if (ECMA_WHITESPACE.includes(character) !== (character.trim() === '')) {
      different.push(`U+${code.toString(16).padStart(4, '0')}`);
    }
  }
  expect(different).toEqual([]);
});
