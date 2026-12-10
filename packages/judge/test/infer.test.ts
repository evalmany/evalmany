import {
  defineEval,
  type EvalCase,
  type EvalDefinition,
  type Interval,
  runEval,
} from '@trialkit/core';
import type { LanguageModelUsage as Usage7 } from 'ai';
import type { LanguageModelUsage as Usage6 } from 'ai6';
import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  calibrate,
  classifierJudge,
  type JudgeIdentity,
  pairwiseJudge,
  rubricJudge,
  trajectoryJudge,
} from '../src/index.js';
import { choiceText, fakeContext, fakeModel, verdictText } from './helpers.js';

// These tests are checked by tsc (`pnpm --filter @trialkit/judge typecheck`): a type error fails
// them. No test writes a generic argument, and no picker has more than one annotated parameter.

interface Ticket {
  text: string;
  customer: string;
}

interface Triage {
  category: string;
  summary: string;
}

interface Expected {
  category: string;
}

const triage = async (_ticket: Ticket): Promise<Triage> => ({
  category: 'billing',
  summary: 'Charged twice',
});

const tickets = {
  id: 'tickets',
  cases: [
    {
      id: 'double-charge',
      input: { text: 'I was charged twice', customer: 'Ada' },
      expected: { category: 'billing' },
    },
  ],
};

/** A model that answers a rubric judge with a pass and a classifier with the label `good`. */
const model = fakeModel((request) =>
  request.jsonSchema?.name?.startsWith('classifier') ? choiceText('good') : verdictText(true),
);
const RUBRIC = 'The summary is faithful.';
const CHOICES = { good: 1, bad: 0 };

it('accepts AI SDK v6 and v7 totalUsage directly in an inferred task', async () => {
  const sdk6: Usage6 = {
    inputTokens: undefined,
    outputTokens: 2,
    totalTokens: undefined,
    inputTokenDetails: {
      noCacheTokens: undefined,
      cacheReadTokens: 3,
      cacheWriteTokens: undefined,
    },
    outputTokenDetails: { textTokens: undefined, reasoningTokens: 4 },
  };
  const sdk7: Usage7 = {
    inputTokens: 5,
    outputTokens: undefined,
    totalTokens: undefined,
    inputTokenDetails: {
      noCacheTokens: undefined,
      cacheReadTokens: 1,
      cacheWriteTokens: undefined,
    },
    outputTokenDetails: { textTokens: undefined, reasoningTokens: 2 },
  };
  const definition = defineEval({
    name: 'sdk usage',
    dataset: tickets,
    task: (ticket, ctx) => {
      ctx.addUsage(sdk6);
      ctx.addUsage(sdk7);
      return ticket.text;
    },
    scorers: [{ name: 'pass', version: '1', score: () => ({ value: 1, pass: true }) }],
  });
  expect((await runEval(definition)).summary.usage).toMatchObject({
    inputTokens: 5,
    outputTokens: 2,
    cachedInputTokens: 4,
    reasoningTokens: 6,
  });
});
describe('judges in defineEval, without generic arguments', () => {
  it('take the types from the task and the dataset when they have no pickers', async () => {
    const definition = defineEval({
      name: 'triage',
      dataset: tickets,
      task: async (ticket) => triage(ticket),
      scorers: [
        rubricJudge({ model, rubric: RUBRIC }),
        classifierJudge({ model, rubric: RUBRIC, choices: CHOICES }),
      ],
    });
    expectTypeOf(definition).toEqualTypeOf<EvalDefinition<Ticket, Triage, Expected>>();
    expect((await runEval(definition)).summary.ok).toBe(true);
  });

  it('take the types of the pickers, each annotated once', async () => {
    const definition = defineEval({
      name: 'triage',
      dataset: tickets,
      task: async (ticket) => triage(ticket),
      scorers: [
        rubricJudge({
          name: 'summary',
          model,
          rubric: RUBRIC,
          input: (input: Ticket) => input.text,
          output: (output: Triage) => output.summary,
          expected: (expected: Expected) => expected.category,
        }),
        classifierJudge({
          name: 'tone',
          model,
          rubric: RUBRIC,
          choices: CHOICES,
          output: (output: Triage) => output.summary,
        }),
      ],
    });
    expectTypeOf(definition).toEqualTypeOf<EvalDefinition<Ticket, Triage, Expected>>();
    expect((await runEval(definition)).summary.ok).toBe(true);
  });

  it('need no annotation on a picker when the definition has its types', async () => {
    const definition: EvalDefinition<Ticket, Triage, Expected> = {
      name: 'triage',
      dataset: tickets,
      task: async (ticket) => triage(ticket),
      scorers: [
        rubricJudge({
          model,
          rubric: RUBRIC,
          input: (input) => input.text,
          output: (output) => output.summary,
          expected: (expected) => expected.category,
        }),
      ],
    };
    expect((await runEval(definition)).summary.ok).toBe(true);
  });

  it('take the types of a context picker, with the case and the output annotated', async () => {
    const definition = defineEval({
      name: 'triage',
      dataset: tickets,
      task: async (ticket) => triage(ticket),
      scorers: [
        rubricJudge({
          model,
          rubric: RUBRIC,
          output: (output: Triage) => output.summary,
          context: (evalCase: EvalCase<Ticket, Expected>, output: Triage) =>
            `${evalCase.input.text} (${output.category})`,
        }),
        classifierJudge({
          model,
          rubric: RUBRIC,
          choices: CHOICES,
          context: (evalCase: EvalCase<Ticket, Expected>) => evalCase.input.text,
        }),
      ],
    });
    expectTypeOf(definition).toEqualTypeOf<EvalDefinition<Ticket, Triage, Expected>>();
    expect((await runEval(definition)).summary.ok).toBe(true);
  });

  it('need no annotation on a context picker when the definition has its types', async () => {
    const definition: EvalDefinition<Ticket, Triage, Expected> = {
      name: 'triage',
      dataset: tickets,
      task: async (ticket) => triage(ticket),
      scorers: [
        rubricJudge({
          model,
          rubric: RUBRIC,
          context: (evalCase, output) => `${evalCase.input.text} (${output.category})`,
        }),
      ],
    };
    expect((await runEval(definition)).summary.ok).toBe(true);
  });

  it('infers the trajectory input picker without generic arguments', async () => {
    const definition = defineEval({
      name: 'process',
      dataset: tickets,
      task: async (ticket, ctx) => {
        ctx.span({ name: 'chat', spanId: 'model', status: 'ok', attributes: {} });
        return triage(ticket);
      },
      scorers: [trajectoryJudge({ model, rubric: RUBRIC, input: (ticket: Ticket) => ticket.text })],
    });
    expectTypeOf(definition).toEqualTypeOf<EvalDefinition<Ticket, Triage, Expected>>();
    expect((await runEval(definition)).summary.ok).toBe(true);
  });

  it('reject a judge whose input picker takes another input type', () => {
    defineEval({
      name: 'triage',
      dataset: tickets,
      task: async (ticket) => triage(ticket),
      // @ts-expect-error The picker takes a number, but the cases have a Ticket as input.
      scorers: [rubricJudge({ model, rubric: RUBRIC, input: (input: number) => String(input) })],
    });
  });

  it('reject a judge whose output picker takes another output type', () => {
    defineEval({
      name: 'triage',
      dataset: tickets,
      task: async (ticket) => triage(ticket),
      // @ts-expect-error The picker takes a number, but the task returns a Triage.
      scorers: [rubricJudge({ model, rubric: RUBRIC, output: (output: number) => `${output}` })],
    });
  });

  it('reject a judge whose picker returns something other than a string', () => {
    // @ts-expect-error The judge shows text, and the picker returns a number.
    rubricJudge({ model, rubric: RUBRIC, output: (output: Triage) => output.summary.length });
  });
});

describe('the pairwise judge, without generic arguments', () => {
  interface Replies {
    baseline: string;
    candidate: string;
  }
  /** A judge that sees a tie in both orders. */
  const even = fakeModel(() => choiceText('tie'));

  it('takes the types of its evidence picker, with the case and the output annotated', async () => {
    const definition = defineEval({
      name: 'reply-preference',
      dataset: tickets,
      task: async (ticket): Promise<Replies> => ({ baseline: ticket.text, candidate: ticket.text }),
      scorers: [
        pairwiseJudge({
          model: even,
          rubric: RUBRIC,
          evidence: ({ input }: EvalCase<Ticket, Expected>, output: Replies) => ({
            request: input.text,
            ...output,
          }),
        }),
      ],
    });
    expectTypeOf(definition).toEqualTypeOf<EvalDefinition<Ticket, Replies, Expected>>();
    expect((await runEval(definition)).summary.ok).toBe(true);
  });

  it('scores evidence directly, where a saved baseline may be missing', async () => {
    const judge = pairwiseJudge({
      model: even,
      rubric: RUBRIC,
      passLabel: (label) => label === 'tie',
    });
    const saved: Record<string, string> = { 'double-charge': 'We refund you in 5 days.' };
    const result = await judge.score({
      evalCase: { id: 'double-charge', input: 'I was charged twice' },
      output: {
        request: 'I was charged twice',
        baseline: saved['double-charge'],
        candidate: 'OK.',
      },
      ctx: fakeContext(),
    });
    expect(result.pass).toBe(true);
  });

  it('rejects a picker that leaves out a side', () => {
    const picker = (evalCase: EvalCase<Ticket, Expected>) => ({ request: evalCase.input.text });
    // @ts-expect-error The evidence needs a baseline and a candidate.
    pairwiseJudge({ model: even, rubric: RUBRIC, evidence: picker });
  });

  it('rejects a pass rule about a label that the judge does not have', () => {
    // @ts-expect-error A pairwise label is candidate, baseline or tie.
    pairwiseJudge({ model: even, rubric: RUBRIC, passLabel: (label) => label === 'win' });
  });
});

describe('calibrate, without generic arguments', () => {
  const judge = classifierJudge({
    model,
    rubric: RUBRIC,
    choices: CHOICES,
    output: (output: Triage) => output.summary,
  });

  it('takes the types from the judge and the labeled outputs', async () => {
    const labeled = tickets.cases.map((evalCase) => ({
      evalCase,
      output: { category: 'billing', summary: 'Charged twice' },
      label: 'good',
    }));
    const report = await calibrate(judge, labeled);
    expectTypeOf(report.agreement).toEqualTypeOf<number>();
    expectTypeOf(report.agreementInterval).toEqualTypeOf<Interval>();
    expectTypeOf(report.judge).toEqualTypeOf<JudgeIdentity | null>();
    expect(report).toMatchObject({ n: 1, agreement: 1, errors: [] });
  });

  it('rejects labeled outputs of another output type than the judge reads', () => {
    const labeled = tickets.cases.map((evalCase) => ({
      evalCase,
      output: { other: 1 },
      label: 'good',
    }));
    // @ts-expect-error The judge reads a Triage, and the outputs are { other: number }.
    const run = () => calibrate(judge, labeled);
    expect(run).toBeTypeOf('function');
  });
});

describe('a judge from a factory', () => {
  it('accepts explicit undefined optional judge properties', () => {
    const judge = rubricJudge({
      model,
      rubric: RUBRIC,
      name: undefined,
      template: undefined,
      input: undefined,
      output: undefined,
      context: undefined,
      expected: undefined,
      temperature: undefined,
    });
    const pair = pairwiseJudge({
      model,
      rubric: RUBRIC,
      evidence: undefined,
      passLabel: undefined,
    });
    expect([judge.name, pair.name]).toEqual(['rubric', 'preference']);
  });

  it('scores a case and an output of any type when it has no picker types', async () => {
    // The judge takes the case as it is: no generic argument is needed to call it.
    const result = await rubricJudge({ model, rubric: RUBRIC }).score({
      evalCase: { id: 'a', input: { any: 'input' }, expected: 3 },
      output: ['any', 'output'],
      ctx: fakeContext(),
    });
    expect(result.pass).toBe(true);
  });
});
