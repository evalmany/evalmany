import {
  defineEval,
  infrastructureError,
  runEval,
  type Scorer,
  type TrialContext,
} from '@evalmany/core';
import { describeValue } from '@evalmany/core/util';
import { describe, expect, it } from 'vitest';
import { isMisuse } from '../../core/src/errors.js';
import {
  abruptCutoff,
  agentResponsiveness,
  audioClipping,
  audioDropout,
  audioGlitch,
  audioIntegrity,
  audioLoop,
  deadStream,
  heldTone,
  responseLatency,
  voiceReliability,
} from '../src/audio.js';
import {
  bleu,
  editDistance,
  exact,
  includes,
  jsonSimilarity,
  listMatch,
  loopCheck,
  membership,
  numeric,
  regex,
  rouge,
  schema,
  setMatch,
  toolCalls,
  toolPolicy,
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
  lowercase: {
    why: string;
    output: string;
    expected: string;
    ignoreCase: boolean;
    pass: boolean;
  }[];
  lowercaseLimit: { text: string; count: number; other: string; points: number };
  exactAtoms: {
    why: string;
    expected?: unknown;
    output?: unknown;
    tsAtom?: keyof typeof nonJsonAtoms;
    outcome: 'pass' | 'fail' | 'error';
    error?: string;
  }[];
  exactAccess: {
    why: string;
    mode: 'missing' | 'root' | 'child' | 'output';
    outcome: 'error' | 'fail';
    reads: number;
    reason: string;
  }[];
  pickerErrors: { picker: 'expected' | 'output'; kind: string; outcome: string; reason?: string }[];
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

  it.each(fixture.lowercase)('pins Unicode lowercase: $why', async (row) => {
    const { ignoreCase } = row;
    for (const scorer of [
      exact({ ignoreCase }),
      includes({ ignoreCase }),
      editDistance({ ignoreCase, threshold: 1 }),
    ]) {
      expect((await scoreOf(scorer, row.output, row.expected)).pass, scorer.name).toBe(row.pass);
    }
  });

  it('accepts the transformed edit-distance boundary on either side', async () => {
    const { text, count, other, points } = fixture.lowercaseLimit;
    const scorer = editDistance({ ignoreCase: true });
    for (const [output, reference] of [
      [text.repeat(count), other],
      [other, text.repeat(count)],
    ] as const) {
      expect((await scoreOf(scorer, output, reference)).value).toBe(1 - (points - 1) / points);
    }
  });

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

  it('rejects a reached over-depth reference before reading its counterpart', async () => {
    const wrap = (levels: number, leaf: unknown): unknown => {
      let value = leaf;
      for (let index = 0; index < levels; index++) value = [value];
      return value;
    };
    let reads = 0;
    const hostile = Object.defineProperty([null], '0', {
      get() {
        reads++;
        throw new Error('output read first');
      },
    });
    const expected = wrap(500, []);
    const actual = wrap(499, hostile);
    const run = await runEval(
      defineEval({
        name: 'exact-reference-depth',
        dataset: { cases: [{ id: 'c', input: '' }] },
        task: () => 'raw',
        scorers: [exact({ expected, output: () => actual })],
      }),
    );
    expect(run.cases[0]?.trials[0]).toMatchObject({
      outcome: 'error',
      errorClass: 'misuse',
      scores: [],
    });
    expect(run.cases[0]?.reason).toContain('at most 500 levels');
    await expect(scoreOf(exact({ expected }), wrap(500, 0))).rejects.toThrow('at most 500 levels');
    expect(await scoreOf(exact({ expected: [0, expected] }), [1, actual])).toMatchObject({
      pass: false,
    });
    expect(reads).toBe(0);
  });

  // The shared fixture pins both limits and the messages.
  // A long ordered mismatch can compare every pair; any-order assignment can take more work.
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

  it('accepts two passing lists of 2000 calls, as the limit allows', async () => {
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
  let context: TrialContext;
  let error: Error = new Error('selection failed');
  if (row.kind === 'infrastructure') error = infrastructureError('reference service failed');
  else if (row.kind === 'abort') error = new DOMException('selection aborted', 'AbortError');
  const run = await runEval(
    defineEval({
      name: 'picker-errors',
      dataset: { cases: [{ id: 'c', input: '', expected: 'reference' }] },
      task: (_, ctx) => {
        context = ctx;
        return 'reference';
      },
      scorers: [
        exact({
          [row.picker]: () => {
            if (row.kind === 'skip' && row.reason !== undefined) context.skip(row.reason);
            throw error;
          },
        }),
      ],
    }),
  );
  expect(run.cases[0]?.outcome).toBe(row.outcome);
  if (row.reason !== undefined) expect(run.cases[0]?.reason).toBe(row.reason);
  if (row.picker === 'expected' && row.kind === 'ordinary') {
    expect(run.cases[0]?.reason).toContain('exact: expected picker failed for case c');
    expect(run.cases[0]?.trials[0]?.scores).toEqual([]);
  }
});

it.each(fixture.exactAccess)('exact reference access: $why', async (row) => {
  let reads = 0;
  const rejectOutput = (): never => {
    reads++;
    throw new Error('the output path was read too soon');
  };
  const fixed = {
    missing: undefined,
    root: new Date(0),
    child: { a: new Date(0) },
    output: { a: 1 },
  };
  const scorer = exact({
    expected: fixed[row.mode],
    output:
      row.mode === 'missing' || row.mode === 'root'
        ? rejectOutput
        : () => ({
            get a() {
              if (row.mode !== 'output') return rejectOutput();
              reads++;
              return new Date(0);
            },
          }),
  });
  const run = await runEval(
    defineEval({
      name: 'exact-reference-access',
      dataset: { cases: [{ id: 'c', input: '' }] },
      task: () => 'raw',
      scorers: [scorer],
    }),
  );
  const item = run.cases[0];
  expect(item?.outcome).toBe(row.outcome);
  expect(item?.reason).toContain(row.reason);
  expect(item?.trials[0]?.errorClass).toBe(row.outcome === 'error' ? 'misuse' : undefined);
  if (row.outcome === 'error') expect(item?.trials[0]?.scores).toEqual([]);
  else expect(item?.trials[0]?.scores).toMatchObject([{ value: 0, pass: false }]);
  expect(reads).toBe(row.reads);
});

describe.each(['expected', 'output'] as const)('exact with invalid %s array lengths', (side) => {
  it.each([
    { length: [], why: 'list of keys' },
    { length: -1, why: 'negative' },
    { length: 1.5, why: 'fractional' },
    { length: 2 ** 32, why: 'above the array length limit' },
    { length: Number.NaN, why: 'NaN' },
  ])('rejects a length that is $why', async ({ length }) => {
    const invalid = new Proxy([1], {
      get(target, key, receiver) {
        return key === 'length' ? length : Reflect.get(target, key, receiver);
      },
    });
    let outputReads = 0;
    const run = await runEval(
      defineEval({
        name: 'exact-array-length',
        dataset: { cases: [{ id: 'c', input: '' }] },
        task: () => 'raw',
        scorers: [
          exact({
            expected: side === 'expected' ? invalid : {},
            output: () => {
              outputReads++;
              return side === 'output' ? invalid : {};
            },
          }),
        ],
      }),
    );
    const item = run.cases[0];
    expect(item?.trials[0]).toMatchObject(
      side === 'expected'
        ? { outcome: 'error', errorClass: 'misuse', scores: [] }
        : { outcome: 'fail', scores: [{ value: 0, pass: false }] },
    );
    expect(item?.reason).toContain(`exact: ${side} array length`);
    expect(outputReads).toBe(side === 'expected' ? 0 : 1);
  });
});

const named: [string, (name: unknown) => unknown][] = [
  ['exact', (name) => exact({ name } as never)],
  ['includes', (name) => includes({ name } as never)],
  ['regex', (name) => regex({ name, pattern: /x/ } as never)],
  ['numeric', (name) => numeric({ name } as never)],
  ['setMatch', (name) => setMatch({ name } as never)],
  ['editDistance', (name) => editDistance({ name } as never)],
  ['schema', (name) => schema({ name } as never)],
  ['toolCalls', (name) => toolCalls({ name } as never)],
  ['toolPolicy', (name) => toolPolicy({ name, maxCalls: 1 } as never)],
  ['loopCheck', (name) => loopCheck({ name, maxStagnant: 1 } as never)],
  ['listMatch', (name) => listMatch({ name } as never)],
  ['jsonSimilarity', (name) => jsonSimilarity({ name } as never)],
  ['rouge', (name) => rouge({ name } as never)],
  ['bleu', (name) => bleu({ name } as never)],
  ['membership', (name) => membership({ name } as never)],
  ['audioClipping', (name) => audioClipping({ name } as never)],
  ['responseLatency', (name) => responseLatency({ name } as never)],
  ['deadStream', (name) => deadStream({ name } as never)],
  ['audioDropout', (name) => audioDropout({ name } as never)],
  ['heldTone', (name) => heldTone({ name } as never)],
  ['abruptCutoff', (name) => abruptCutoff({ name } as never)],
  ['audioLoop', (name) => audioLoop({ name } as never)],
  ['audioGlitch', (name) => audioGlitch({ name } as never)],
  ['audioIntegrity', (name) => audioIntegrity({ name } as never)],
  ['agentResponsiveness', (name) => agentResponsiveness({ name } as never)],
  ['voiceReliability', (name) => voiceReliability({ name } as never)],
];

describe.each(named)('%s name', (who, create) => {
  it.each([
    ['an empty string', ''],
    ['only whitespace', ' \u00a0\t'],
    ['null', null],
    ['a number', 5],
  ])('is refused at creation when it is %s', (_, name) => {
    expect(() => create(name)).toThrow(
      new TypeError(`${who}: name must be a nonblank string, got ${describeValue(name)}`),
    );
  });
});
