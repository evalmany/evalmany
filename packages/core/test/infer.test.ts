import { describe, expect, expectTypeOf, it } from 'vitest';
import { defineEval, type EvalDefinition, runEval, type Scorer } from '../src/index.js';

// These tests are checked by tsc (`pnpm --filter @trialkit/core typecheck`): a type error fails them.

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
