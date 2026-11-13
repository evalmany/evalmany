import {
  defineEval,
  type EvalCase,
  type EvalDefinition,
  runEval,
  type Score,
  type Scorer,
} from '@trialkit/core';
import { createTestSuite } from '@trialkit/core/adapter';
import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  answerRelevanceV2,
  calibrate,
  citationGroundingV2,
  contextAlignmentV2,
  contextRankingV2,
  contextRelevanceV2,
  contextSufficiencyV2,
  faithfulnessV2,
  instructionFollowingV2,
  type Metric,
  metricJudge,
  referenceCoverageV2,
  summaryQualityV2,
} from '../src/index.js';
import { choiceText, fakeModel, verdictText } from './helpers.js';

// These tests are checked by tsc (`pnpm --filter @trialkit/judge typecheck`): a type error fails
// them. No test writes a generic argument. A picker has its parameters annotated, or the definition
// that holds it has its types: inside `defineEval`, a picker with no annotation gets `unknown`.

interface Question {
  question: string;
}
interface Reference {
  referenceAnswer: string;
}
/** What the app under test returns. */
interface Reply {
  text: string;
  passages: string[];
}

const dataset = {
  id: 'support',
  cases: [
    {
      id: 'phone',
      input: { question: 'Which plan includes phone support?' },
      expected: { referenceAnswer: 'The Pro plan includes phone support.' },
    },
  ],
};
const ask = async ({ question }: Question): Promise<Reply> => ({
  text: `The Pro plan includes phone support [1]. (${question})`,
  passages: ['Pro includes phone support.'],
});

/** A model that answers a verdict metric with a pass and a label metric with `sufficient`. */
const model = fakeModel((request) =>
  request.jsonSchema?.name === 'context-sufficiency' ? choiceText('sufficient') : verdictText(true),
);

describe('the metrics carry the type of their evidence', () => {
  it('is the evidence that the template of each declares', () => {
    expectTypeOf(faithfulnessV2).toEqualTypeOf<
      Metric<{ request: string; sources: readonly string[]; answer: string }>
    >();
    expectTypeOf(citationGroundingV2).toEqualTypeOf<
      Metric<{ request: string; sources: readonly string[]; answer: string }>
    >();
    expectTypeOf(contextAlignmentV2).toEqualTypeOf<
      Metric<{ request: string; sources: readonly string[]; answer: string }>
    >();
    expectTypeOf(summaryQualityV2).toEqualTypeOf<
      Metric<{ request: string; sources: readonly string[]; answer: string }>
    >();
    expectTypeOf(contextRelevanceV2).toEqualTypeOf<
      Metric<{ request: string; sources: readonly string[] }>
    >();
    expectTypeOf(contextRankingV2).toEqualTypeOf<
      Metric<{ request: string; reference: string; sources: readonly string[] }>
    >();
    expectTypeOf(referenceCoverageV2).toEqualTypeOf<
      Metric<{ request: string; reference: string; sources: readonly string[] }>
    >();
    expectTypeOf(answerRelevanceV2).toEqualTypeOf<Metric<{ request: string; answer: string }>>();
    expectTypeOf(instructionFollowingV2).toEqualTypeOf<
      Metric<{ request: string; answer: string }>
    >();
    expectTypeOf(contextSufficiencyV2).toEqualTypeOf<
      Metric<
        { request: string; sources: readonly string[] },
        'sufficient' | 'insufficient' | 'conflicting'
      >
    >();
  });
});

describe('the test form, without generic arguments', () => {
  it('scores the evidence that the body builds from the result of `run`', async () => {
    const suite = createTestSuite('support', { task: ask }, (evalIt) => {
      evalIt('phone', async ({ run, score }) => {
        const question = 'Which plan includes phone support?';
        const reply = await run({ question });
        const faithfulness = metricJudge(faithfulnessV2, { model });
        const recorded = await score(faithfulness, {
          request: question,
          answer: reply.text,
          sources: reply.passages,
        });
        expectTypeOf(recorded).toEqualTypeOf<Score>();
        expect(recorded).toMatchObject({ name: 'faithfulness', pass: true });
      });
    });
    for (const test of suite.tests) expect(await test.run()).toMatchObject({ status: 'pass' });
  });

  it('refuses evidence that is not the evidence of the metric', () => {
    createTestSuite('refused', { task: ask }, (evalIt) => {
      evalIt('phone', async ({ run, score }) => {
        const reply = await run({ question: 'Which plan includes phone support?' });
        const faithfulness = metricJudge(faithfulnessV2, { model });
        void (() =>
          score(faithfulness, {
            request: 'Which plan includes phone support?',
            // @ts-expect-error The answer is text, and the reply has a list of passages.
            answer: reply.passages,
            sources: reply.passages,
          }));
        void (() =>
          score(faithfulness, {
            request: 'Which plan includes phone support?',
            answer: reply.text,
            // @ts-expect-error The sources are a list, and the reply has one text.
            sources: reply.text,
          }));
        // @ts-expect-error The evidence has no `sources`.
        void (() => score(faithfulness, { request: 'Which plan?', answer: reply.text }));
        // @ts-expect-error The reply is not evidence.
        void (() => score(faithfulness, reply));
      });
    });
  });

  it('takes an evidence value that a case can lack, as `undefined`', () => {
    createTestSuite('undefined', { task: ask }, (evalIt) => {
      evalIt('phone', async ({ run, score }) => {
        const reply = await run({ question: 'Which plan includes phone support?' });
        const lacking: string | undefined = reply.passages[1];
        // The judge refuses the case at run time, with the name of the field.
        void (() =>
          score(metricJudge(answerRelevanceV2, { model }), {
            request: lacking,
            answer: reply.text,
          }));
      });
    });
  });
});

describe('the definition form, without generic arguments', () => {
  it('takes the types of a picker whose parameters are annotated', async () => {
    const ranking = metricJudge(contextRankingV2, {
      model,
      evidence: ({ input, expected }: EvalCase<Question, Reference>, output: Reply) => ({
        request: input.question,
        sources: output.passages,
        reference: expected?.referenceAnswer,
      }),
    });
    expectTypeOf(ranking).toEqualTypeOf<Scorer<Question, Reply, Reference>>();
    const definition = defineEval({ name: 'ranking', dataset, task: ask, scorers: [ranking] });
    expectTypeOf(definition).toEqualTypeOf<EvalDefinition<Question, Reply, Reference>>();
    expect((await runEval(definition)).summary.ok).toBe(true);
  });

  it('takes the same picker inline in `defineEval`', async () => {
    const definition = defineEval({
      name: 'inline',
      dataset,
      task: ask,
      scorers: [
        metricJudge(faithfulnessV2, {
          model,
          evidence: ({ input }: EvalCase<Question>, output: Reply) => ({
            request: input.question,
            answer: output.text,
            sources: output.passages,
          }),
        }),
        metricJudge(contextSufficiencyV2, {
          model,
          evidence: ({ input }: EvalCase<Question>, output: Reply) => ({
            request: input.question,
            sources: output.passages,
          }),
        }),
      ],
    });
    expectTypeOf(definition).toEqualTypeOf<EvalDefinition<Question, Reply, Reference>>();
    expect((await runEval(definition)).summary.ok).toBe(true);
  });

  it('needs no annotation on a picker when the definition has its types', async () => {
    const definition: EvalDefinition<Question, Reply, Reference> = {
      name: 'typed',
      dataset,
      task: ask,
      scorers: [
        metricJudge(contextRankingV2, {
          model,
          evidence: ({ input, expected }, output) => ({
            request: input.question,
            sources: output.passages,
            reference: expected?.referenceAnswer,
          }),
        }),
      ],
    };
    expect((await runEval(definition)).summary.ok).toBe(true);
  });

  it('reads the output of the task as the evidence when it has no picker', async () => {
    const definition = defineEval({
      name: 'evidence output',
      dataset,
      task: async ({ question }: Question) => ({
        request: question,
        answer: 'The Pro plan includes phone support [1].',
        sources: ['Pro includes phone support.'],
      }),
      scorers: [metricJudge(faithfulnessV2, { model })],
    });
    expectTypeOf(definition).toEqualTypeOf<
      EvalDefinition<Question, { request: string; answer: string; sources: string[] }, Reference>
    >();
    expect((await runEval(definition)).summary.ok).toBe(true);
  });

  it('refuses a task whose output is not the evidence when it has no picker', () => {
    defineEval({
      name: 'not evidence',
      dataset,
      task: ask,
      // @ts-expect-error The task returns a Reply, not a request, an answer and sources.
      scorers: [metricJudge(faithfulnessV2, { model })],
    });
  });

  it('refuses a picker that returns other evidence than the metric reads', () => {
    // TypeScript reports an error in a call with a picker on the `evidence` property.
    metricJudge(contextRankingV2, {
      model,
      // @ts-expect-error The picker has no `reference`.
      evidence: ({ input }: EvalCase<Question, Reference>, output: Reply) => ({
        request: input.question,
        sources: output.passages,
      }),
    });
    metricJudge(contextRankingV2, {
      model,
      // @ts-expect-error The sources are a list, and the picker returns one text.
      evidence: ({ input, expected }: EvalCase<Question, Reference>, output: Reply) => ({
        request: input.question,
        sources: output.text,
        reference: expected?.referenceAnswer,
      }),
    });
    metricJudge(contextRankingV2, {
      model,
      // @ts-expect-error The field is `reference`, not `referance`.
      evidence: ({ input }: EvalCase<Question, Reference>, output: Reply) => ({
        request: input.question,
        sources: output.passages,
        referance: 'The Pro plan.',
      }),
    });
  });

  it('refuses a picker for a case type that the definition does not have', () => {
    const ranking = metricJudge(contextRankingV2, {
      model,
      evidence: ({ input }: EvalCase<number, Reference>, output: Reply) => ({
        request: String(input),
        sources: output.passages,
        reference: 'The Pro plan.',
      }),
    });
    defineEval({
      name: 'wrong input',
      dataset,
      task: ask,
      // @ts-expect-error The picker reads a number, and the cases have a Question as input.
      scorers: [ranking],
    });
  });

  it('takes a picker that returns more keys than the metric reads', () => {
    metricJudge(faithfulnessV2, {
      model,
      evidence: ({ input }: EvalCase<Question>, output: Reply) => ({
        request: input.question,
        answer: output.text,
        sources: output.passages,
        latencyMs: 12,
      }),
    });
  });
});

describe('the options of a label metric', () => {
  it('gives the labels to `pass`', () => {
    const sufficiency = metricJudge(contextSufficiencyV2, {
      model,
      pass: (label) => {
        expectTypeOf(label).toEqualTypeOf<'sufficient' | 'insufficient' | 'conflicting'>();
        return label === 'sufficient';
      },
    });
    expectTypeOf(sufficiency).toBeObject();
  });

  it('refuses a label that the metric does not have, and `pass` for a verdict metric', () => {
    void (() =>
      metricJudge(contextSufficiencyV2, {
        model,
        // @ts-expect-error `partial` is not a label of context sufficiency.
        pass: (label) => label === 'partial',
      }));
    // A caller from JavaScript gets the run-time check.
    expect(() =>
      // @ts-expect-error A verdict metric has no labels, so it has no `pass`.
      metricJudge(faithfulnessV2, { model, pass: () => true }),
    ).toThrow('has no labels');
  });
});

describe('calibration, without generic arguments', () => {
  it('takes the types of a metric judge, whose output is the evidence', async () => {
    const report = await calibrate(metricJudge(faithfulnessV2, { model }), [
      {
        evalCase: { id: 'phone', input: 'q' },
        output: {
          request: 'Which plan includes phone support?',
          answer: 'The Pro plan includes phone support [1].',
          sources: ['Pro includes phone support.'],
        },
        label: true,
      },
    ]);
    expectTypeOf(report.agreement).toEqualTypeOf<number>();
    expect(report).toMatchObject({ n: 1, agreement: 1, errors: [] });
  });
});
