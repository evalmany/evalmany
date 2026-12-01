import { defineEval, infrastructureError, runEval, type Scorer } from '@trialkit/core';
import { describe, expect, it } from 'vitest';
import { isMisuse } from '../../core/src/errors.js';
import {
  bleu,
  editDistance,
  exact,
  includes,
  membership,
  numeric,
  rouge,
  schema,
  setMatch,
  toolCalls,
} from '../src/index.js';
import { caseOf, readFixture, scoreCase, scoreOf } from './helpers.js';

const nonJsonAtoms = {
  bigint: 2n,
  nestedUndefined: { x: undefined },
  symbol: Symbol('x'),
  nestedFunction: { x: () => 1 },
};

const fixture = readFixture<{
  versions: Record<string, string>;
  fixedExpected: { scorer: string; expected: unknown; output: unknown }[];
  cases: {
    why: string;
    scorer: string;
    options?: Record<string, unknown>;
    output: unknown;
    expected?: unknown;
    error?: string;
    value?: number;
    pass?: boolean;
    reason?: string;
  }[];
  referenceChecks: { scorer: string; output: unknown; expected: unknown }[];
  emptyExpectedPickers: { why: string; value?: unknown }[];
  referenceLengths: {
    why: string;
    text: string;
    count: number;
    options: Record<string, unknown>;
  }[];
  exactAtoms: {
    why: string;
    expected?: unknown;
    output?: unknown;
    tsAtom?: keyof typeof nonJsonAtoms;
    outcome: 'pass' | 'fail' | 'error';
    error?: string;
  }[];
  pickerErrors: { picker: 'expected' | 'output'; kind: string; outcome: string }[];
  reasonChecks: {
    scorer: string;
    label: string;
    options: { threshold: number };
    kind: 'set' | 'text' | 'tokens';
    matching: number;
    missing: number;
    extra: number;
  }[];
  toolCallLimits: {
    why: string;
    options: Record<string, unknown>;
    limit: number;
    message: string;
  }[];
}>('scorers.json');
const factories: Record<
  | 'exact'
  | 'numeric'
  | 'setMatch'
  | 'editDistance'
  | 'includes'
  | 'rouge'
  | 'bleu'
  | 'membership'
  | 'toolCalls',
  (options?: Record<string, unknown>) => Scorer<unknown, unknown, unknown>
> = { exact, numeric, setMatch, editDistance, includes, rouge, bleu, membership, toolCalls };

describe('shared scorer contract', () => {
  it.each(Object.entries(fixture.versions))('%s records version %s', (name, version) => {
    expect(factories[name as keyof typeof factories]().version).toBe(version);
  });

  it.each(fixture.fixedExpected)(
    '$scorer uses fixed expected without a case reference',
    async (row) => {
      const result = await runEval(
        defineEval({
          name: 'fixed-expected',
          dataset: {
            cases: [
              { id: 'bare', input: 'q' },
              { id: 'null', input: 'q', expected: null },
              { id: 'ignored', input: 'q', expected: { ignored: true } },
            ],
          },
          task: () => row.output,
          scorers: [factories[row.scorer as keyof typeof factories]({ expected: row.expected })],
        }),
      );
      expect(result.cases.map((item) => item.outcome)).toEqual(['pass', 'pass', 'pass']);
    },
  );

  for (const row of fixture.cases) {
    it(row.why, async () => {
      const factory = factories[row.scorer as keyof typeof factories];
      const result = scoreCase(factory(row.options), row.output, caseOf(row.expected, 'c'));
      if (row.error !== undefined) {
        await expect(result).rejects.toThrow(row.error);
      } else {
        expect(await result).toEqual({ value: row.value, pass: row.pass, reason: row.reason });
      }
    });
  }

  it.each(fixture.referenceChecks)(
    '$scorer checks the reference before invalid output',
    async (row) => {
      let selections = 0;
      const scorer = factories[row.scorer as keyof typeof factories]({
        output: (output: unknown) => {
          selections++;
          return output;
        },
      });
      const result = await runEval(
        defineEval({
          name: 'reference-first',
          dataset: {
            cases: [
              { id: 'bare', input: 'q' },
              { id: 'null', input: 'q', expected: null },
              { id: 'present', input: 'q', expected: row.expected },
            ],
          },
          task: () => row.output,
          scorers: [scorer],
        }),
      );
      expect(result.cases.map((item) => item.outcome)).toEqual(['error', 'error', 'fail']);
      for (const item of result.cases.slice(0, 2)) {
        expect(item.reason).toContain(`${scorer.name}: case ${item.caseId} has no expected value`);
        expect(item).toMatchObject({ failures: 0, errors: 1 });
      }
      expect(result.cases[2]).toMatchObject({ failures: 1, errors: 0 });
      expect(selections).toBe(1);
    },
  );

  it.each(fixture.exactAtoms)('$why under exact JSON equality', async (row) => {
    const expected = row.tsAtom === undefined ? row.expected : nonJsonAtoms[row.tsAtom];
    const output = row.tsAtom === undefined ? row.output : expected;
    const run = await runEval(
      defineEval({
        name: 'exact-atoms',
        dataset: { cases: [{ id: 'c', input: '' }] },
        task: () => output,
        scorers: [exact({ expected })],
      }),
    );
    expect(run.cases[0]?.outcome).toBe(row.outcome);
    if (row.outcome === 'error') {
      expect(run.cases[0]?.reason).toContain(row.error);
      expect(run.cases[0]?.trials[0]).toMatchObject({ errorClass: 'misuse', scores: [] });
    } else if (row.outcome === 'pass') {
      expect(run.cases[0]?.trials[0]?.scores).toMatchObject([{ value: 1, pass: true }]);
    }
  });

  it.each(fixture.referenceLengths)(
    '$why is a reference error before output selection',
    async (row) => {
      let selections = 0;
      const expected = row.text.repeat(row.count);
      const scorer = editDistance({
        ...row.options,
        output: () => {
          selections++;
          return 'ok';
        },
      });
      const run = await runEval(
        defineEval({
          name: 'reference-length',
          dataset: { cases: [{ id: 'c', input: '', expected }] },
          task: () => 'ok',
          scorers: [scorer],
        }),
      );
      expect(run.cases[0]).toMatchObject({ outcome: 'error', errors: 1, failures: 0 });
      expect(run.cases[0]?.reason).toContain('10000 code points');
      expect(selections).toBe(0);
      expect(() => editDistance({ ...row.options, expected })).toThrow('10000 code points');
    },
  );

  it.each(fixture.reasonChecks)('$scorer reports the raw failing score', async (row) => {
    let output: unknown;
    let expected: unknown;
    if (row.kind === 'set') {
      output = Array.from({ length: row.matching + row.extra }, (_, index) => index);
      expected = [
        ...Array.from({ length: row.matching }, (_, index) => index),
        ...Array.from({ length: row.missing }, (_, index) => -index - 1),
      ];
    } else {
      const separator = row.kind === 'tokens' ? ' ' : '';
      output = `a${separator}`.repeat(row.matching) + `b${separator}`.repeat(row.extra);
      expected = `a${separator}`.repeat(row.matching) + `c${separator}`.repeat(row.missing);
    }
    const scorer = factories[row.scorer as keyof typeof factories](row.options);
    const result = await scoreOf(scorer, output, expected);
    expect(result.pass).toBe(false);
    expect(result.value).toBeLessThan(row.options.threshold);
    expect(result.reason).not.toContain('0.800');
    expect(result.reason).toContain(`${result.value}`);
    const passing = await scoreOf(
      factories[row.scorer as keyof typeof factories]({
        ...row.options,
        threshold: result.value,
      }),
      output,
      expected,
    );
    expect(passing.pass).toBe(true);
    expect(passing.value).toBe(result.value);
    expect(passing.reason).toContain(`${row.label} 0.800`);
  });

  for (const [name, factory] of Object.entries(factories)) {
    it.each(fixture.emptyExpectedPickers)(`${name}: $why`, async (row) => {
      const scorer = factory({ expected: () => row.value });
      const error = await scoreCase(scorer, 'kept', caseOf({ reference: 'kept' }, 'c')).then(
        () => undefined,
        (reason: unknown) => reason,
      );
      expect(isMisuse(error)).toBe(true);
      expect((error as Error).message).toBe(
        `${scorer.name}: expected picker returned no value for case c`,
      );
    });
  }
});

describe('scorer misuse and bounded work', () => {
  for (const threshold of [null, '', '0.5', true, [], [0.5], {}]) {
    it(`refuses a non-number threshold ${JSON.stringify(threshold)}`, () => {
      expect(() => editDistance({ threshold } as never)).toThrow(/threshold must be from 0 to 1/);
      expect(() => setMatch({ threshold } as never)).toThrow(/threshold must be from 0 to 1/);
    });
  }

  for (const result of [
    false,
    0,
    '',
    null,
    [],
    [{ message: 'bad' }],
    {},
    { issues: 'bad' },
    { issues: [null] },
    { issues: [{ message: 1 }] },
    { issues: [{ message: 'bad', path: [null] }] },
    { issues: [{ message: 'bad', path: [{ key: {} }] }] },
  ]) {
    it(`classifies a malformed validator result as misuse: ${JSON.stringify(result)}`, async () => {
      const scorer = schema({ schema: { '~standard': { validate: () => result } } } as never);
      try {
        await scoreOf(scorer, 1);
        expect.fail('malformed schema result passed');
      } catch (error) {
        expect(isMisuse(error)).toBe(true);
        expect((error as Error).message).toContain('schema: validator returned');
      }
    });
  }

  it('does not call the expected picker for a null case reference', async () => {
    let calls = 0;
    const scorer = exact({ expected: () => ++calls });
    await expect(scoreOf(scorer, null, null)).rejects.toThrow('has no expected value');
    expect(calls).toBe(0);
  });

  it('folds case at every depth of a nested value', async () => {
    let a: unknown = 'VALUE';
    let b: unknown = 'value';
    for (let index = 0; index < 200; index++) {
      a = { child: [a] };
      b = { child: [b] };
    }
    expect((await scoreOf(exact({ ignoreCase: true }), a, b)).pass).toBe(true);
  });

  it('accepts exact values at the shared 500-level bound, and refuses one level deeper', async () => {
    const nested = (levels: number, leaf: unknown = null): unknown => {
      let value = leaf;
      for (let index = 0; index < levels; index++) value = [value];
      return value;
    };

    expect(await scoreOf(exact(), nested(500), nested(500))).toMatchObject({ pass: true });
    expect(await scoreOf(exact(), nested(500), nested(500, 1))).toMatchObject({ pass: false });
    await expect(scoreOf(exact(), nested(501), nested(501))).rejects.toThrow('at most 500 levels');
  });

  // `exact` and `inOrder` compare each pair of calls once. With `any`, the scorer searches for the
  // best assignment of the calls of the output to the expected calls, and the work grows with the
  // cube of the lists. The shared fixture pins both limits and the messages.
  it.each(fixture.toolCallLimits)('refuses one call more than the limit: $why', async (row) => {
    const options = row.options as never;
    const call = { name: 'tool', args: {}, result: {} };
    const over = Array.from({ length: row.limit + 1 }, () => call);
    const expectedMessage = row.message.replace('output', 'expected');
    expect(() => toolCalls({ ...row.options, expected: over } as never)).toThrow(expectedMessage);
    await expect(scoreOf(toolCalls(options), over, [call])).rejects.toThrow(row.message);
    await expect(scoreOf(toolCalls(options), [call], over)).rejects.toThrow(expectedMessage);
    // The limit itself is accepted. One expected call keeps the work of the cheap orders small.
    const result = await scoreOf(toolCalls(options), over.slice(1), [call]);
    expect(result.value).toBeGreaterThan(0);
  });

  it.each([
    { order: 'exact', resultsMatch: 'equal' },
    { order: 'inOrder', resultsMatch: 'equal' },
    { order: 'exact', argsMatch: 'subset', resultsMatch: 'subset' },
    { order: 'inOrder', argsMatch: 'subset', resultsMatch: 'subset' },
  ] as const)('scores 300 calls with the cheap order %j', async (options) => {
    const calls = Array.from({ length: 300 }, (_, index) => ({
      name: 'tool',
      args: { index },
      result: { index },
    }));
    expect(await scoreOf(toolCalls(options), calls, calls)).toEqual({
      value: 1,
      pass: true,
      reason: 'matched 300 of 300 calls',
    });
  });

  it('compares two lists of 2000 calls each once, as the limit allows', async () => {
    // Every pair of calls is compared: 4 million pairs, about 0.5 s. The test has no time bound.
    const calls = Array.from({ length: 2000 }, (_, index) => ({ name: 'tool', args: { index } }));
    expect(await scoreOf(toolCalls(), calls, calls)).toEqual({
      value: 1,
      pass: true,
      reason: 'matched 2000 of 2000 calls',
    });
  });

  it('assigns overlapping subsets without recursion or greedy mismatches', async () => {
    const wanted = [
      { name: 'tool', args: {} },
      { name: 'tool', args: { x: 1 } },
    ];
    const actual = [
      { name: 'tool', args: { x: 1 } },
      { name: 'tool', args: { y: 2 } },
    ];
    expect(
      (await scoreOf(toolCalls({ order: 'any', argsMatch: 'subset' }), actual, wanted)).pass,
    ).toBe(true);
    const repeated = Array.from({ length: 256 }, () => ({ name: 'tool', args: {} }));
    expect(
      (await scoreOf(toolCalls({ order: 'any', argsMatch: 'subset' }), repeated, repeated)).pass,
    ).toBe(true);
  });

  it('treats omitted and null schema issues as a successful object result', async () => {
    for (const result of [{ value: 1 }, { issues: null }]) {
      const scorer = schema({ schema: { '~standard': { validate: () => result } } } as never);
      expect((await scorer.score({ evalCase: caseOf(), output: 1, ctx: {} as never })).pass).toBe(
        true,
      );
    }
  });
});

it.each(fixture.pickerErrors)('$picker picker preserves $kind classification', async (row) => {
  let error: Error = new Error('selection failed');
  if (row.kind === 'infrastructure') error = infrastructureError('reference service failed');
  else if (row.kind === 'abort') error = new DOMException('selection aborted', 'AbortError');
  const run = await runEval(
    defineEval({
      name: 'picker-errors',
      dataset: { cases: [{ id: 'c', input: '', expected: 'reference' }] },
      task: () => 'reference',
      scorers: [
        exact({
          [row.picker]: () => {
            throw error;
          },
        }),
      ],
    }),
  );
  expect(run.cases[0]?.outcome).toBe(row.outcome);
  if (row.picker === 'expected' && row.kind === 'ordinary') {
    expect(run.cases[0]?.reason).toContain('exact: expected picker failed for case c');
    expect(run.cases[0]?.trials[0]?.scores).toEqual([]);
  }
});
