import { describe, expect, expectTypeOf, it } from 'vitest';
import { createTestSuite, type SuiteOptions } from '../src/adapter.js';
import {
  casesFromRows,
  defineEval,
  type EvalCase,
  type EvalDefinition,
  type EvalmanyEvent,
  runEval,
  type Score,
  type Scorer,
  type Span,
  type TrialContext,
  type TrialResult,
  toolCallsOf,
} from '../src/index.js';
import { isolatedTests } from './adapter-support.js';

// These tests are checked by tsc (`pnpm --filter @evalmany/core typecheck`): a type error fails them.

/** A scorer factory as the scorer packages write one: the generics default to `unknown`. */
function exact<I = unknown, O = unknown, E = unknown>(): Scorer<I, O, E> {
  return {
    name: 'exact',
    version: '1',
    score: ({ output, evalCase }) => {
      const pass = output === evalCase.expected;
      return { value: pass ? 1 : 0, pass };
    },
  };
}

const dataset = { id: 'capitals', cases: [{ id: 'france', input: 'France', expected: 'FRANCE' }] };

describe('defineEval without generic arguments', () => {
  it('takes the input from the dataset, also with a scorer from a factory', async () => {
    const definition = defineEval({
      name: 'capitals',
      dataset,
      task: async (country) => country.toUpperCase(),
      scorers: [exact()],
    });
    expectTypeOf(definition).toEqualTypeOf<EvalDefinition<string, string, string>>();
    expect((await runEval(definition)).summary.ok).toBe(true);
  });

  it('takes the output type from a task that returns without a promise', async () => {
    const definition = defineEval({
      name: 'capitals',
      dataset,
      task: (country) => country.toUpperCase(),
      scorers: [exact()],
    });
    expectTypeOf(definition).toEqualTypeOf<EvalDefinition<string, string, string>>();
    expect((await runEval(definition)).summary.ok).toBe(true);
  });

  it('takes the types from a dataset that has no id', async () => {
    const definition = defineEval({
      name: 'capitals',
      dataset: { cases: dataset.cases },
      task: async (country) => country.toUpperCase(),
      scorers: [exact()],
    });
    expectTypeOf(definition).toEqualTypeOf<EvalDefinition<string, string, string>>();
    expect((await runEval(definition)).datasetId).toBe('capitals');
  });

  it('types the arguments of an inline scorer', async () => {
    const definition = defineEval({
      name: 'capitals',
      dataset,
      task: async (country) => country.toUpperCase(),
      scorers: [
        {
          name: 'same length',
          version: '1',
          // `output` is a string, and `evalCase.expected` is a string or undefined.
          score: ({ output, evalCase }) => {
            const pass = output.length === evalCase.expected?.length;
            return { value: pass ? 1 : 0, pass };
          },
        },
      ],
    });
    expect((await runEval(definition)).summary.ok).toBe(true);
  });

  it('rejects a scorer for other types', () => {
    const numeric: Scorer<number, number, number> = exact();
    defineEval({
      name: 'capitals',
      dataset,
      task: async (country) => country.toUpperCase(),
      // @ts-expect-error The scorer scores numbers, but the task returns a string.
      scorers: [numeric],
    });
  });

  it('rejects a scorer that cannot take every output of the task', () => {
    const text: Scorer<unknown, string> = exact();
    defineEval({
      name: 'capitals',
      dataset,
      task: async (country) => (country.length > 4 ? country : null),
      // @ts-expect-error The task can return null, which the string scorer cannot take.
      scorers: [text],
    });
  });

  it('keeps the output type of the task when a scorer accepts any output', () => {
    const loose: Scorer<unknown, unknown, unknown> = exact();
    const definition = defineEval({
      name: 'capitals',
      dataset,
      task: async (country, ctx) => (ctx.trial > 0 ? country.length : null),
      scorers: [loose],
    });
    expectTypeOf(definition).toEqualTypeOf<EvalDefinition<string, number | null, string>>();
  });

  it('rejects an inline scorer that misuses its arguments', () => {
    defineEval({
      name: 'capitals',
      dataset,
      task: async (country) => country.toUpperCase(),
      scorers: [
        {
          name: 'double',
          version: '1',
          // @ts-expect-error `output` is a string, so it cannot be multiplied.
          score: ({ output }) => ({ value: output * 2, pass: true }),
        },
      ],
    });
  });
});

describe('casesFromRows preserves known row types', () => {
  it('infers input and expected types without generic arguments', async () => {
    const rows = [{ id: 'a', input: { question: 'a' }, expected: 1 }];
    const cases = casesFromRows(rows, { source: 'typed query' });
    expectTypeOf(cases).toEqualTypeOf<EvalCase<{ question: string }, number>[]>();
    const definition = defineEval({
      name: 'typed rows',
      dataset: { cases },
      task: ({ question }) => question.length,
      scorers: [exact()],
    });
    expectTypeOf(definition).toEqualTypeOf<EvalDefinition<{ question: string }, number, number>>();
    expect((await runEval(definition)).summary.ok).toBe(true);
  });

  it('accepts readonly rows and removes null optional expectations from the result type', () => {
    const rows: readonly { id: string; input: string; expected?: number | null }[] = [
      { id: 'a', input: 'a', expected: 1 },
      { id: 'b', input: 'b', expected: null },
      { id: 'c', input: 'c' },
    ];
    const cases = casesFromRows(rows, { source: 'typed query' });
    expectTypeOf(cases).toEqualTypeOf<EvalCase<string, number>[]>();
    expect(cases[1]).not.toHaveProperty('expected');
    expect(cases[2]).not.toHaveProperty('expected');
  });

  it('keeps unknown external data unknown', () => {
    const rows: unknown = JSON.parse('[{"id":"a","input":"a","expected":"A"}]');
    expectTypeOf(casesFromRows(rows, { source: 'untyped JSON' })).toEqualTypeOf<
      EvalCase<unknown, unknown>[]
    >();
    expectTypeOf(casesFromRows([{ id: 'a', input: 'a' }], { source: 'typed query' })).toEqualTypeOf<
      EvalCase<string, unknown>[]
    >();
  });
});

/** The app's entry, as the test form takes it: `(input, { signal }) => output`. */
async function capital(country: string, { signal }: TrialContext): Promise<string> {
  signal.throwIfAborted();
  return country.toUpperCase();
}

describe('createTestSuite (describeEval) without generic arguments', () => {
  it('accepts explicit undefined adapter options', async () => {
    const suiteOptions: SuiteOptions = { name: undefined, concurrency: undefined };
    expect(suiteOptions.name).toBeUndefined();
    const suite = createTestSuite(
      'capitals',
      { task: capital, name: undefined, checks: undefined },
      (evalIt) => {
        evalIt('france', async ({ run }) => {
          expect(await run('France')).toBe('FRANCE');
        });
      },
    );
    for (const test of isolatedTests(suite))
      expect(await test.run()).toMatchObject({ status: 'pass' });
    await suite.close();
  });

  it('takes the types of run and score from the task', async () => {
    const suite = createTestSuite('capitals', { task: capital, trials: 2 }, (evalIt) => {
      evalIt('france', async ({ run, score }) => {
        const output = await run('France');
        expectTypeOf(output).toEqualTypeOf<string>();
        // A scorer from a factory takes the types of the task, and `expected` its own.
        const recorded = await score(exact(), output, 'FRANCE');
        expectTypeOf(recorded).toEqualTypeOf<Score>();
        // @ts-expect-error The task takes a string.
        void (() => run(5));
        // @ts-expect-error The scorer scores numbers, but the task returns a string.
        void (() => score(numeric, output));
      });
      evalIt.for([{ id: 'spain', input: 'Spain', expected: 'SPAIN' }])(
        '$id',
        async (row, { run }) => {
          expectTypeOf(row.expected).toEqualTypeOf<string>();
          expect(await run(row.input)).toBe(row.expected);
        },
      );
    });
    for (const test of isolatedTests(suite)) {
      expect(await test.run()).toMatchObject({ status: 'pass' });
    }
  });

  it('takes the output type of the scorer, so that a test can score evidence of its own', async () => {
    const lengthOf: Scorer<string, { text: string; length: number }, unknown> = {
      name: 'length',
      version: '1',
      score: ({ output }) => ({ value: 1, pass: output.length === output.text.length }),
    };
    const suite = createTestSuite('evidence', { task: capital }, (evalIt) => {
      evalIt('france', async ({ run, score }) => {
        const output = await run('France');
        const recorded = await score(lengthOf, { text: output, length: output.length });
        expectTypeOf(recorded).toEqualTypeOf<Score>();
        // @ts-expect-error The scorer reads a number as `length`.
        void (() => score(lengthOf, { text: output, length: output }));
        // @ts-expect-error The scorer reads an object, and the task returns a string.
        void (() => score(lengthOf, output));
      });
    });
    for (const test of isolatedTests(suite))
      expect(await test.run()).toMatchObject({ status: 'pass' });
  });

  it('records and projects spans inside the test context without generic arguments', async () => {
    const suite = createTestSuite('agent', { task: capital }, (evalIt) => {
      evalIt('france', async (ctx) => {
        expectTypeOf(ctx.spans).toEqualTypeOf<readonly Span[]>();
        ctx.span({
          name: 'execute_tool capital',
          spanId: 'capital-1',
          attributes: {
            'gen_ai.operation.name': 'execute_tool',
            'gen_ai.tool.name': 'capital',
            'gen_ai.tool.call.arguments': { country: 'France' },
          },
          status: 'ok',
        });
        expect(toolCallsOf(ctx.spans)[0]?.name).toBe('capital');
        expectTypeOf(toolCallsOf(ctx.spans)[0]?.arguments).not.toBeAny();
        const output = await ctx.run('France');
        expectTypeOf(output).toEqualTypeOf<string>();
        await ctx.score(
          {
            name: 'recorded',
            version: '1',
            score: ({ spans, output: scored }) => {
              expectTypeOf(spans).toEqualTypeOf<readonly Span[] | undefined>();
              expectTypeOf(scored).toEqualTypeOf<string>();
              return { value: 1, pass: toolCallsOf(spans ?? []).length === 1 };
            },
          },
          output,
        );
      });
    });
    for (const test of isolatedTests(suite))
      expect(await test.run()).toMatchObject({ status: 'pass' });
    await suite.close();
  });
});

it('types recorded score and trial evidence as readonly', () => {
  expectTypeOf<Score>().toEqualTypeOf<Readonly<Score>>();
  expectTypeOf<TrialResult>().toEqualTypeOf<Readonly<TrialResult>>();
  expectTypeOf<TrialResult['scores']>().toEqualTypeOf<readonly Score[]>();
  expectTypeOf<NonNullable<TrialResult['metrics']>>().toEqualTypeOf<
    Readonly<Record<string, number>>
  >();
  expectTypeOf<NonNullable<TrialResult['usage']>>().toEqualTypeOf<
    Readonly<NonNullable<TrialResult['usage']>>
  >();
  type TrialEvent = Extract<EvalmanyEvent, { type: 'TrialCompleted' }>;
  expectTypeOf<TrialEvent['scores']>().toEqualTypeOf<readonly Score[]>();
});

const numeric: Scorer<number, number, number> = exact();
