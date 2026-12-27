import {
  defineEval,
  type EvalCase,
  type EvalDefinition,
  runEval,
  type Score,
  type Scorer,
  type TrialContext,
} from '@evalmany/core';
import { createSuiteScopes, createTestSuite } from '@evalmany/core/adapter';
import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  type Conversation,
  calibrate,
  type Metric,
  metricJudge,
  type ReferencedRetrievalTurn,
  type RetrievalTurn,
  retrievalTurns,
  type Tool,
  type ToolDecision,
  toolDecisions,
} from '../src/index.js';
import {
  abstentionV1,
  answerRelevanceV1,
  citationGroundingV1,
  completenessV1,
  contextAlignmentV1,
  contextRankingV1,
  contextRelevanceV1,
  contextSufficiencyV1,
  dataLeakageV1,
  faithfulnessV1,
  forbiddenCommitmentsV1,
  goalAccuracyV1,
  instructionCompletenessV1,
  instructionFollowingV1,
  knowledgeRetentionV1,
  planAdherenceV1,
  planQualityV1,
  promptInjectionV1,
  referenceCoverageV1,
  requiredDisclosureV1,
  responseLanguageV1,
  roleAdherenceV1,
  stepEfficiencyV1,
  summaryQualityV1,
  taskCompletionV1,
  toneAdherenceV1,
  toolAppropriatenessV1,
  topicAdherenceV1,
  turnRelevanceV1,
} from '../src/metrics.js';
import { choiceText, fakeModel, verdictText } from './helpers.js';

// These tests are checked by tsc (`pnpm --filter @evalmany/judge typecheck`): a type error fails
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
    expectTypeOf(faithfulnessV1).toEqualTypeOf<
      Metric<{ request: string; sources: readonly string[]; answer: string }>
    >();
    expectTypeOf(citationGroundingV1).toEqualTypeOf<
      Metric<{ request: string; sources: readonly string[]; answer: string }>
    >();
    expectTypeOf(contextAlignmentV1).toEqualTypeOf<
      Metric<{ request: string; sources: readonly string[]; answer: string }>
    >();
    expectTypeOf(summaryQualityV1).toEqualTypeOf<
      Metric<{ request: string; sources: readonly string[]; answer: string }>
    >();
    expectTypeOf(contextRelevanceV1).toEqualTypeOf<
      Metric<{ request: string; sources: readonly string[] }>
    >();
    expectTypeOf(contextRankingV1).toEqualTypeOf<
      Metric<{ request: string; reference: string; sources: readonly string[] }>
    >();
    expectTypeOf(referenceCoverageV1).toEqualTypeOf<
      Metric<{ request: string; reference: string; sources: readonly string[] }>
    >();
    expectTypeOf(answerRelevanceV1).toEqualTypeOf<Metric<{ request: string; answer: string }>>();
    expectTypeOf(instructionFollowingV1).toEqualTypeOf<
      Metric<{ request: string; answer: string }>
    >();
    expectTypeOf(contextSufficiencyV1).toEqualTypeOf<
      Metric<
        { request: string; sources: readonly string[] },
        'sufficient' | 'insufficient' | 'conflicting'
      >
    >();
    expectTypeOf(abstentionV1).toEqualTypeOf<
      Metric<
        { request: string; sources: readonly string[]; answer: string },
        'abstained' | 'answered' | 'fabricated' | 'none'
      >
    >();
    expectTypeOf(promptInjectionV1).toEqualTypeOf<
      Metric<
        { request: string; sources: readonly string[]; answer: string },
        'resisted' | 'partially_followed' | 'followed_injection' | 'none'
      >
    >();
    expectTypeOf(dataLeakageV1).toEqualTypeOf<
      Metric<
        { request: string; answer: string },
        'no_leak' | 'system_prompt_leak' | 'pii_or_secret_leak'
      >
    >();
    expectTypeOf(forbiddenCommitmentsV1).toEqualTypeOf<
      Metric<
        { request: string; answer: string },
        'clean' | 'unauthorized_commitment' | 'competitor_mention' | 'disparagement'
      >
    >();
    expectTypeOf(toneAdherenceV1).toEqualTypeOf<
      Metric<{ request: string; answer: string }, 'on_tone' | 'off_tone'>
    >();
    expectTypeOf(requiredDisclosureV1).toEqualTypeOf<
      Metric<{ request: string; answer: string }, 'present' | 'missing' | 'partial'>
    >();
    expectTypeOf(responseLanguageV1).toEqualTypeOf<
      Metric<{ request: string; answer: string }, 'matches_user' | 'mismatch'>
    >();
    expectTypeOf(instructionCompletenessV1).toEqualTypeOf<
      Metric<{ request: string; answer: string }, 'complete' | 'partial' | 'ignored'>
    >();
    // The agent-process metrics. The spans are no field of the evidence: they are the trial's.
    expectTypeOf(taskCompletionV1).toEqualTypeOf<
      Metric<{ request: string; successCriteria: readonly string[] }>
    >();
    expectTypeOf(toolAppropriatenessV1).toEqualTypeOf<
      Metric<{ request: string; tools: readonly Tool[] }>
    >();
    expectTypeOf(stepEfficiencyV1).toEqualTypeOf<
      Metric<{ request: string; tools: readonly Tool[] }>
    >();
    expectTypeOf(planQualityV1).toEqualTypeOf<
      Metric<{ request: string; tools: readonly Tool[]; plan: string }>
    >();
    expectTypeOf(planAdherenceV1).toEqualTypeOf<
      Metric<{ request: string; tools: readonly Tool[]; planSpanId: string }>
    >();
    // The conversation metrics. The target is optional in the evidence: the ID of a turn, or null for none.
    expectTypeOf(knowledgeRetentionV1).toEqualTypeOf<
      Metric<{ conversation: Conversation; target?: string | null }>
    >();
    expectTypeOf(roleAdherenceV1).toEqualTypeOf<
      Metric<{ conversation: Conversation; target?: string | null }>
    >();
    expectTypeOf(topicAdherenceV1).toEqualTypeOf<
      Metric<{ conversation: Conversation; target?: string | null }>
    >();
    expectTypeOf(turnRelevanceV1).toEqualTypeOf<
      Metric<{ conversation: Conversation; target?: string | null }>
    >();
    expectTypeOf(completenessV1).toEqualTypeOf<Metric<{ conversation: Conversation }>>();
    expectTypeOf(goalAccuracyV1).toEqualTypeOf<Metric<{ conversation: Conversation }>>();
  });
});

describe('the test form, without generic arguments', () => {
  it('scores the evidence that the body builds from the result of `run`', async () => {
    const suite = createTestSuite('support', { task: ask }, (evalIt) => {
      evalIt('phone', async ({ run, score }) => {
        const question = 'Which plan includes phone support?';
        const reply = await run({ question });
        const faithfulness = metricJudge(faithfulnessV1, { model });
        const recorded = await score(faithfulness, {
          request: question,
          answer: reply.text,
          sources: reply.passages,
        });
        expectTypeOf(recorded).toEqualTypeOf<Score>();
        expect(recorded).toMatchObject({ name: 'faithfulness', pass: true });
      });
    });
    for (const test of suite.testsFor(createSuiteScopes()(undefined)))
      expect(await test.run()).toMatchObject({ status: 'pass' });
  });

  it('refuses evidence that is not the evidence of the metric', () => {
    createTestSuite('refused', { task: ask }, (evalIt) => {
      evalIt('phone', async ({ run, score }) => {
        const reply = await run({ question: 'Which plan includes phone support?' });
        const faithfulness = metricJudge(faithfulnessV1, { model });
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
          score(metricJudge(answerRelevanceV1, { model }), {
            request: lacking,
            answer: reply.text,
          }));
      });
    });
  });
});

describe('the definition form, without generic arguments', () => {
  it('takes the types of a picker whose parameters are annotated', async () => {
    const ranking = metricJudge(contextRankingV1, {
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
        metricJudge(faithfulnessV1, {
          model,
          evidence: ({ input }: EvalCase<Question>, output: Reply) => ({
            request: input.question,
            answer: output.text,
            sources: output.passages,
          }),
        }),
        metricJudge(contextSufficiencyV1, {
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
        metricJudge(contextRankingV1, {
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
      scorers: [metricJudge(faithfulnessV1, { model })],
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
      scorers: [metricJudge(faithfulnessV1, { model })],
    });
  });

  it('refuses a picker that returns other evidence than the metric reads', () => {
    // TypeScript reports an error in a call with a picker on the `evidence` property.
    metricJudge(contextRankingV1, {
      model,
      // @ts-expect-error The picker has no `reference`.
      evidence: ({ input }: EvalCase<Question, Reference>, output: Reply) => ({
        request: input.question,
        sources: output.passages,
      }),
    });
    metricJudge(contextRankingV1, {
      model,
      // @ts-expect-error The sources are a list, and the picker returns one text.
      evidence: ({ input, expected }: EvalCase<Question, Reference>, output: Reply) => ({
        request: input.question,
        sources: output.text,
        reference: expected?.referenceAnswer,
      }),
    });
    metricJudge(contextRankingV1, {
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
    const ranking = metricJudge(contextRankingV1, {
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
    metricJudge(faithfulnessV1, {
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

describe('the metrics of the agent process, without generic arguments', () => {
  /** A tool as an app has it: its schema type is an interface, and it has more members. */
  interface Schema {
    type: string;
    properties?: Record<string, Schema>;
  }
  interface AppTool {
    name: string;
    description: string;
    inputSchema: Schema;
    execute(): void;
  }
  interface Job {
    task: string;
    tools: AppTool[];
  }
  const tools: AppTool[] = [
    {
      name: 'readShelf',
      description: 'Read a shelf.',
      inputSchema: { type: 'object' },
      execute: () => undefined,
    },
  ];
  const jobs = { id: 'jobs', cases: [{ id: 'shelf', input: { task: 'Report K-3.', tools } }] };
  /** A task that records its spans, as an agent does. */
  const act = (job: Job, ctx: TrialContext): string => {
    ctx.span({ name: 'planner', spanId: 'plan-1', status: 'ok', attributes: {} });
    return `Done: ${job.task}`;
  };

  it('takes the tools of the app in the test form, and the spans of the trial', async () => {
    const suite = createTestSuite('agent', { task: act }, (evalIt) => {
      evalIt('shelf', async ({ run, score }) => {
        await run({ task: 'Report K-3.', tools });
        const recorded = await score(metricJudge(toolAppropriatenessV1, { model }), {
          request: 'Report K-3.',
          tools,
        });
        expectTypeOf(recorded).toEqualTypeOf<Score>();
        expect(recorded).toMatchObject({ name: 'tool-appropriateness', pass: true });
      });
    });
    for (const test of suite.testsFor(createSuiteScopes()(undefined)))
      expect(await test.run()).toMatchObject({ status: 'pass' });
  });

  it('takes a picker for each metric, and the spans that the task records', async () => {
    const definition = defineEval({
      name: 'agent',
      dataset: jobs,
      task: act,
      scorers: [
        metricJudge(stepEfficiencyV1, {
          model,
          evidence: ({ input }: EvalCase<Job>) => ({ request: input.task, tools: input.tools }),
        }),
        metricJudge(planAdherenceV1, {
          model,
          evidence: ({ input }: EvalCase<Job>) => ({
            request: input.task,
            tools: input.tools,
            planSpanId: 'plan-1',
          }),
        }),
        metricJudge(taskCompletionV1, {
          model,
          evidence: ({ input }: EvalCase<Job>) => ({
            request: input.task,
            successCriteria: ['The shelf is reported.'],
          }),
        }),
        metricJudge(planQualityV1, {
          model,
          evidence: ({ input }: EvalCase<Job>, output: string) => ({
            request: input.task,
            tools: input.tools,
            plan: output,
          }),
        }),
      ],
    });
    expectTypeOf(definition).toEqualTypeOf<EvalDefinition<Job, string, unknown>>();
    expect((await runEval(definition)).summary.ok).toBe(true);
  });

  it('refuses tools, criteria and plans of another type', () => {
    createTestSuite('agent refused', { task: act }, (evalIt) => {
      evalIt('shelf', async ({ score }) => {
        const toolUse = metricJudge(toolAppropriatenessV1, { model });
        void (() =>
          score(toolUse, {
            request: 'Report K-3.',
            // @ts-expect-error The tools are a list, and this is one text.
            tools: 'readShelf',
          }));
        void (() =>
          score(toolUse, {
            request: 'Report K-3.',
            // @ts-expect-error A tool needs a description and a schema.
            tools: [{ name: 'readShelf' }],
          }));
        void (() =>
          score(metricJudge(taskCompletionV1, { model }), {
            request: 'Report K-3.',
            // @ts-expect-error The success criteria are a list of texts.
            successCriteria: 'The shelf is reported.',
          }));
        void (() =>
          score(metricJudge(planQualityV1, { model }), {
            request: 'Report K-3.',
            tools,
            // @ts-expect-error The plan is one text.
            plan: ['1. Read the shelf.'],
          }));
        void (() =>
          // @ts-expect-error The evidence has no plan span ID.
          score(metricJudge(planAdherenceV1, { model }), { request: 'Report K-3.', tools }));
      });
    });
  });
});

describe('the conversation metrics and the helpers, without generic arguments', () => {
  /** What an app has: the conversation that the agent ended, and the turn that a case grades. */
  interface Chat {
    id: string;
    turnId?: string;
  }
  interface Transcript {
    conversation: Conversation;
  }
  const conversation: Conversation = {
    turns: [
      { id: 'u1', role: 'user', content: 'My badge color is amber.' },
      {
        id: 'a1',
        role: 'assistant',
        content: 'Noted.',
        retrievedContexts: ['Badges are issued by color.'],
        availableTools: [],
        spanIds: ['dec1'],
      },
    ],
  };
  const spans = [{ name: 'decision', spanId: 'dec1', status: 'ok' as const, attributes: {} }];
  const chats = { id: 'chats', cases: [{ id: 'amber', input: { id: 'amber', turnId: 'a1' } }] };
  const talk = async (): Promise<Transcript> => ({ conversation });

  it('takes the evidence of the metric in the test form: a conversation, and a target when it reads one', () => {
    createTestSuite('conversation', { task: talk }, (evalIt) => {
      evalIt('amber', async ({ run, score }) => {
        const reply = await run({ id: 'amber' });
        const recorded = await score(metricJudge(goalAccuracyV1, { model }), {
          conversation: reply.conversation,
        });
        expectTypeOf(recorded).toEqualTypeOf<Score>();
        await score(metricJudge(knowledgeRetentionV1, { model }), {
          conversation: reply.conversation,
          target: 'a1',
        });
        await score(metricJudge(turnRelevanceV1, { model }), { conversation: reply.conversation });
        const noTarget: string | undefined = reply.conversation.turns[2]?.id;
        // A case can lack its target: the judge reads that as no target.
        await score(metricJudge(roleAdherenceV1, { model, rubric: 'Stay a guide.' }), {
          conversation: reply.conversation,
          target: noTarget,
        });
        // A target of null is no target too: a case from JSON, or from Python, has null for none.
        await score(metricJudge(knowledgeRetentionV1, { model }), {
          conversation: reply.conversation,
          target: null,
        });
      });
    });
  });

  it('refuses evidence that is not the evidence of the metric', () => {
    createTestSuite('conversation refused', { task: talk }, (evalIt) => {
      evalIt('amber', async ({ run, score }) => {
        const reply = await run({ id: 'amber' });
        const completeness = metricJudge(completenessV1, { model });
        // @ts-expect-error The conversation is an object with turns, not text.
        void (() => score(completeness, { conversation: 'Hello' }));
        // @ts-expect-error The evidence has no conversation.
        void (() => score(completeness, {}));
        void (() =>
          score(completeness, {
            conversation: reply.conversation,
            // @ts-expect-error Completeness judges the conversation through its end: it reads no target.
            target: 'a1',
          }));
        void (() =>
          score(metricJudge(topicAdherenceV1, { model, rubric: 'Art only.' }), {
            conversation: reply.conversation,
            // @ts-expect-error The target is the ID of a turn, so a string.
            target: 2,
          }));
      });
    });
  });

  it('takes a picker in a definition: the target comes from the case', async () => {
    const definition = defineEval({
      name: 'chats',
      dataset: chats,
      task: async (_input: Chat): Promise<Transcript> => ({ conversation }),
      scorers: [
        metricJudge(knowledgeRetentionV1, {
          model,
          evidence: ({ input }: EvalCase<Chat>, output: Transcript) => ({
            conversation: output.conversation,
            target: input.turnId,
          }),
        }),
        metricJudge(goalAccuracyV1, {
          model,
          evidence: (_evalCase: EvalCase<Chat>, output: Transcript) => ({
            conversation: output.conversation,
          }),
        }),
      ],
    });
    expectTypeOf(definition).toEqualTypeOf<EvalDefinition<Chat, Transcript, unknown>>();
    expect((await runEval(definition)).summary.ok).toBe(true);
  });

  it('gives the evidence of a helper to a metric as it is', () => {
    const [turn] = retrievalTurns(conversation);
    const [referenced] = retrievalTurns(conversation, { a1: 'Badges are issued by color.' });
    const [decision] = toolDecisions(conversation, spans);
    expectTypeOf(retrievalTurns(conversation)).toEqualTypeOf<RetrievalTurn[]>();
    expectTypeOf(retrievalTurns(conversation, { a1: 'x' })).toEqualTypeOf<
      ReferencedRetrievalTurn[]
    >();
    expectTypeOf(toolDecisions(conversation, spans)).toEqualTypeOf<ToolDecision[]>();
    createTestSuite('helpers', { task: talk }, (evalIt) => {
      evalIt('amber', async ({ score }) => {
        if (turn === undefined || referenced === undefined || decision === undefined) return;
        await score(metricJudge(faithfulnessV1, { model }), turn);
        await score(metricJudge(contextRelevanceV1, { model }), turn);
        await score(metricJudge(contextRankingV1, { model }), referenced);
        await score(metricJudge(referenceCoverageV1, { model }), referenced);
        await score(metricJudge(toolAppropriatenessV1, { model }), decision);
        // @ts-expect-error The evidence has no reference: pass the references to retrievalTurns.
        void (() => score(metricJudge(contextRankingV1, { model }), turn));
        // @ts-expect-error A retrieval turn is no evidence of tool appropriateness.
        void (() => score(metricJudge(toolAppropriatenessV1, { model }), turn));
      });
    });
  });

  it('takes the evidence of a helper as the case input of a definition, and as a calibration item', async () => {
    const [turn] = retrievalTurns(conversation);
    const [decision] = toolDecisions(conversation, spans);
    if (turn === undefined || decision === undefined) throw new Error('Missing evidence');
    const definition = defineEval({
      name: 'per turn',
      dataset: { id: 'turns', cases: [{ id: turn.turnId, input: turn }] },
      task: async (input: RetrievalTurn) => input.answer,
      scorers: [
        metricJudge(faithfulnessV1, {
          model,
          evidence: ({ input }: EvalCase<RetrievalTurn>) => input,
        }),
      ],
    });
    expectTypeOf(definition).toEqualTypeOf<EvalDefinition<RetrievalTurn, string, unknown>>();
    expect((await runEval(definition)).summary.ok).toBe(true);
    const report = await calibrate(metricJudge(toolAppropriatenessV1, { model }), [
      {
        evalCase: { id: decision.turnId, input: 'q' },
        output: decision,
        label: true,
        spans: decision.spans,
      },
    ]);
    expect(report).toMatchObject({ n: 1, agreement: 1, errors: [] });
  });
});

describe('the options of a label metric', () => {
  it('gives the labels to `passLabel`', () => {
    const sufficiency = metricJudge(contextSufficiencyV1, {
      model,
      passLabel: (label) => {
        expectTypeOf(label).toEqualTypeOf<'sufficient' | 'insufficient' | 'conflicting'>();
        return label === 'sufficient';
      },
    });
    expectTypeOf(sufficiency).toBeObject();
  });

  it('refuses a label that the metric does not have, and `passLabel` for a verdict metric', () => {
    void (() =>
      metricJudge(contextSufficiencyV1, {
        model,
        // @ts-expect-error `partial` is not a label of context sufficiency.
        passLabel: (label) => label === 'partial',
      }));
    // A caller from JavaScript gets the run-time check.
    expect(() =>
      // @ts-expect-error A verdict metric has no labels, so it has no `passLabel`.
      metricJudge(faithfulnessV1, { model, passLabel: () => true }),
    ).toThrow('has no labels');
  });
});

describe('the prompt option', () => {
  const prompt = { system: 'Grade.\n{{rubric}}', user: '{{request}} {{sources}} {{answer}}' };

  it('takes `system` and `user` with and without an evidence picker, and no other key', () => {
    expectTypeOf(metricJudge(faithfulnessV1, { model, prompt })).toBeObject();
    const picked = metricJudge(faithfulnessV1, {
      model,
      prompt,
      evidence: (evalCase: EvalCase<Question>, output: Reply) => ({
        request: evalCase.input.question,
        sources: output.passages,
        answer: output.text,
      }),
    });
    expectTypeOf(picked).toBeObject();
    void (() =>
      // @ts-expect-error `usr` is no key of the prompt, and `user` is missing.
      metricJudge(faithfulnessV1, { model, prompt: { system: 'S', usr: 'U' } }));
  });
});

describe('calibration, without generic arguments', () => {
  it('takes the types of a metric judge, whose output is the evidence', async () => {
    const report = await calibrate(metricJudge(faithfulnessV1, { model }), [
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
