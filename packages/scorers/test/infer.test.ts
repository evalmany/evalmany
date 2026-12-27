import { defineEval, type EvalDefinition, runEval } from '@evalmany/core';
import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  editDistance,
  exact,
  includes,
  numeric,
  regex,
  type StandardSchemaV1,
  schema,
  setMatch,
  toolCalls,
} from '../src/index.js';
import { ctx } from './helpers.js';

// These tests are checked by tsc (`pnpm --filter @evalmany/scorers typecheck`): a type error fails
// them. No test writes a generic argument, and no picker has more than one annotated parameter.

interface Triage {
  category: string;
  priority: number;
  tags: string[];
  summary: string;
}

interface Expected {
  category: string;
  priority: number;
  tags: string[];
  keywords: string[];
}

const triage = async (_ticket: string): Promise<Triage> => ({
  category: 'billing',
  priority: 2,
  tags: ['refund', 'invoice'],
  summary: 'Customer asks for a refund request',
});

const tickets = {
  id: 'tickets',
  cases: [
    {
      id: 'double-charge',
      input: 'I was charged twice',
      expected: {
        category: 'billing',
        priority: 2,
        tags: ['invoice', 'refund'],
        keywords: ['refund'],
      },
    },
  ],
};

/** A schema for a number, written by hand: the package does not import a validation library. */
const aNumber: StandardSchemaV1 = {
  '~standard': {
    validate: (value) =>
      typeof value === 'number' ? { value } : { issues: [{ message: 'not a number' }] },
  },
};

const capitals: Record<string, string> = { France: 'Paris' };

describe('scorer factories in defineEval, without generic arguments', () => {
  it('take the types from the task and the dataset when they have no pickers', async () => {
    const definition = defineEval({
      name: 'capitals',
      dataset: { id: 'capitals', cases: [{ id: 'france', input: 'France', expected: 'Paris' }] },
      task: async (country) => capitals[country] ?? '',
      scorers: [exact(), includes(), regex({ pattern: /^Par/ }), editDistance()],
    });
    expectTypeOf(definition).toEqualTypeOf<EvalDefinition<string, string, string>>();
    expect((await runEval(definition)).summary.ok).toBe(true);
  });

  it('take a number or a set from the task without pickers', async () => {
    const lengths = defineEval({
      name: 'lengths',
      dataset: { id: 'lengths', cases: [{ id: 'abc', input: 'abc', expected: 3 }] },
      task: async (text) => text.length,
      scorers: [numeric(), schema({ schema: aNumber })],
    });
    expectTypeOf(lengths).toEqualTypeOf<EvalDefinition<string, number, number>>();
    expect((await runEval(lengths)).summary.ok).toBe(true);

    const words = defineEval({
      name: 'words',
      dataset: { id: 'words', cases: [{ id: 'two', input: 'a b', expected: ['b', 'a'] }] },
      task: async (text) => text.split(' '),
      scorers: [setMatch()],
    });
    expectTypeOf(words).toEqualTypeOf<EvalDefinition<string, string[], string[]>>();
    expect((await runEval(words)).summary.ok).toBe(true);
  });

  it('take the types of the pickers, each annotated once', async () => {
    const definition = defineEval({
      name: 'triage',
      dataset: tickets,
      task: async (ticket) => triage(ticket),
      scorers: [
        exact({
          name: 'category',
          output: (output: Triage) => output.category,
          expected: (expected: Expected) => expected.category,
        }),
        numeric({
          name: 'priority',
          output: (output: Triage) => output.priority,
          expected: (expected: Expected) => expected.priority,
        }),
        includes({
          name: 'keywords',
          output: (output: Triage) => output.summary,
          expected: (expected: Expected) => expected.keywords,
        }),
        setMatch({
          name: 'tags',
          output: (output: Triage) => output.tags,
          expected: (expected: Expected) => expected.tags,
        }),
        regex({ name: 'words', pattern: /\w+/, output: (output: Triage) => output.summary }),
        editDistance({
          name: 'summary',
          output: (output: Triage) => output.summary,
          expected: 'Customer asks for a refund request',
        }),
        schema({
          name: 'priority-is-a-number',
          schema: aNumber,
          output: (output: Triage) => output.priority,
        }),
      ],
    });
    expectTypeOf(definition).toEqualTypeOf<EvalDefinition<string, Triage, Expected>>();
    expect((await runEval(definition)).summary.ok).toBe(true);
  });

  it('take a literal for the expected value, which the case does not have to give', async () => {
    const definition = defineEval({
      name: 'triage',
      dataset: { id: 'tickets', cases: [{ id: 'double-charge', input: 'I was charged twice' }] },
      task: async (ticket) => triage(ticket),
      scorers: [
        exact({ output: (output: Triage) => output.category, expected: 'billing' }),
        numeric({ output: (output: Triage) => output.priority, expected: 2 }),
        includes({ output: (output: Triage) => output.summary, expected: ['refund'] }),
      ],
    });
    expectTypeOf(definition).toEqualTypeOf<EvalDefinition<string, Triage, unknown>>();
    expect((await runEval(definition)).summary.ok).toBe(true);
  });

  it('take the calls of an agent from a picker, with the expected calls from the case', async () => {
    interface Run {
      reply: string;
      calls: { name: string; args: { orderId: string } }[];
    }
    const definition = defineEval({
      name: 'agent',
      dataset: {
        id: 'agent',
        cases: [
          {
            id: 'refund',
            input: 'refund order 7',
            expected: [{ name: 'refund', args: { orderId: '7' } }],
          },
        ],
      },
      task: async (_message): Promise<Run> => ({
        reply: 'done',
        calls: [{ name: 'refund', args: { orderId: '7' } }],
      }),
      scorers: [toolCalls({ output: (output: Run) => output.calls })],
    });
    expectTypeOf(definition).toEqualTypeOf<
      EvalDefinition<string, Run, { name: string; args: { orderId: string } }[]>
    >();
    expect((await runEval(definition)).summary.ok).toBe(true);
  });

  it('need no annotation on a picker when the definition has its types', async () => {
    const definition: EvalDefinition<string, Triage, Expected> = {
      name: 'triage',
      dataset: tickets,
      task: async (ticket) => triage(ticket),
      scorers: [
        exact({ output: (output) => output.category, expected: (expected) => expected.category }),
        includes({ output: (output) => output.summary, expected: (expected) => expected.keywords }),
      ],
    };
    expect((await runEval(definition)).summary.ok).toBe(true);
  });

  it('reject a scorer whose picker takes another output type', () => {
    defineEval({
      name: 'triage',
      dataset: tickets,
      task: async (ticket) => triage(ticket),
      // @ts-expect-error The picker takes a number, but the task returns a Triage.
      scorers: [exact({ output: (output: number) => output })],
    });
  });

  it('reject a scorer whose picker takes another expected type', () => {
    defineEval({
      name: 'triage',
      dataset: tickets,
      task: async (ticket) => triage(ticket),
      // @ts-expect-error The picker takes { other: number }, but the cases have an Expected.
      scorers: [exact({ expected: (expected: { other: number }) => expected.other })],
    });
  });

  it('reject a picker that returns another kind of value', () => {
    // @ts-expect-error `numeric` needs a number, and the picker returns a string.
    numeric({ output: (output: Triage) => output.category });
    // @ts-expect-error `includes` needs strings, and the picker returns a number.
    includes({ expected: (expected: Expected) => expected.priority });
  });
});

describe('a scorer from a factory', () => {
  it('scores a case and an output of any type when it has no picker types', async () => {
    // The scorer ignores the input and the types of the case: no generic argument is needed.
    const result = await includes({ expected: 'refund' }).score({
      evalCase: { id: 'a', input: { any: 'input' }, expected: 3 },
      output: 'a refund',
      ctx,
    });
    expect(result.pass).toBe(true);
  });
});
