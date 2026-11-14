// A turn recipe grades the decision that its target names, as a child case of its own. The judge
// package makes the evidence of every decision (`retrievalTurns`, `toolDecisions`), and its tests
// pin that evidence with spec/fixtures/conversation-projection.json. These tests cover what the
// recipes add: the choice of the decision, the child case and the evidence that the judge sends.
import type { Span } from '@trialkit/core';
import { createTestSuite } from '@trialkit/core/adapter';
import { type Conversation, calibrate } from '@trialkit/judge';
import { describe, expect, it } from 'vitest';
import {
  projectedCase,
  type RecipeCase,
  type RecipeFixture,
  recipeJudge,
  recipeOf,
} from '../recipes.ts';
import { fakeModel, readSpec } from './support.ts';

/** The base input of the shared fixture, and the evidence that the judge package makes of it. */
const base = readSpec<{
  conversation: Conversation;
  spans: Span[];
  references: Record<string, string>;
  referencedRetrievalTurns: {
    turnId: string;
    request: string;
    answer: string;
    sources: string[];
    reference: string;
  }[];
  toolDecisions: { turnId: string; request: string; tools: unknown[]; spans: Span[] }[];
}>('conversation-projection.json');

const RETRIEVAL = [
  'conversation-turn-faithfulness',
  'conversation-turn-context-ranking',
  'conversation-turn-reference-coverage',
  'conversation-turn-context-relevance',
];
const REFERENCED = ['conversation-turn-context-ranking', 'conversation-turn-reference-coverage'];
const TOOLS = 'conversation-tool-use';

/** A case of the base conversation that grades the decision `targetTurnId`. */
function aimed(targetTurnId: string): RecipeCase {
  return {
    evalCase: {
      id: 'projection',
      input: { conversation: { turns: base.conversation.turns.slice(0, 1) }, targetTurnId },
      expected: {
        turns: Object.fromEntries(
          Object.entries(base.references).map(([turnId, referenceAnswer]) => [
            turnId,
            { referenceAnswer },
          ]),
        ),
      },
    },
    output: { conversation: base.conversation },
    label: true,
    rationale: 'The base conversation of the shared projection fixture.',
    split: 'development',
    spans: base.spans,
  };
}

const fixtureOf = (id: string) =>
  ({ id, rubric: 'Assess the evidence.', cases: [] }) as RecipeFixture;

describe('a retrieval turn recipe', () => {
  it.each(RETRIEVAL)(
    '%s makes the child case of the target turn from the evidence of the package',
    (id) => {
      const second = base.referencedRetrievalTurns[1];
      if (second === undefined) throw new Error('Missing turn');
      const child = projectedCase(recipeOf(id), aimed('a2'));
      expect(child.evalCase.id).toBe('projection::a2');
      expect(child.evalCase.input).toEqual({ question: second.request });
      expect(child.output).toEqual({ answer: second.answer, retrievedContexts: second.sources });
      expect(child.evalCase.expected).toEqual(
        REFERENCED.includes(id) ? { referenceAnswer: second.reference } : undefined,
      );
      expect(child.spans).toEqual([]);
    },
  );

  it.each(RETRIEVAL)('%s refuses a target that is no retrieval turn', (id) => {
    for (const target of ['a3', 'u1', 'missing']) {
      expect(() => projectedCase(recipeOf(id), aimed(target))).toThrow(
        'no matching conversation targets',
      );
    }
  });

  it.each(REFERENCED)(
    '%s refuses a blank reference, also of a retrieval turn that is not the target',
    (id) => {
      const blank = aimed('a2');
      blank.evalCase.expected = {
        turns: { a1: { referenceAnswer: ' ' }, a2: { referenceAnswer: 'Second reference.' } },
      };
      expect(() => projectedCase(recipeOf(id), blank)).toThrow(
        'references["a1"] must be a nonblank string',
      );
    },
  );

  it.each([
    'conversation-turn-context-ranking',
    'conversation-turn-reference-coverage',
    'conversation-turn-context-relevance',
  ])('%s grade the passages of a turn that has no answer', async (id) => {
    const child = projectedCase(recipeOf(id), aimed('a1'));
    const model = fakeModel([{ json: { reason: 'ok', pass: true } }]);
    const report = await calibrate(recipeJudge(fixtureOf(id), model), [child]);
    expect(report.n).toBe(1);
    expect(report.errors).toEqual([]);
    expect(model.userPrompt()).toContain('EARLIER_ONLY');
    expect(model.userPrompt()).not.toContain('<answer>');
  });
});

describe('the tool use recipe', () => {
  it('makes the child case of the target decision: its task, its menu and its own spans', () => {
    const second = base.toolDecisions[1];
    if (second === undefined) throw new Error('Missing decision');
    const child = projectedCase(recipeOf(TOOLS), aimed('a2'));
    expect(child.evalCase.id).toBe('projection::a2');
    expect(child.evalCase.input).toEqual({ task: second.request, tools: second.tools });
    expect(child.output).toEqual({});
    expect(child.spans).toEqual(second.spans);
  });

  it('refuses a target that is no assistant decision', () => {
    for (const target of ['u1', 't1', 'missing']) {
      expect(() => projectedCase(recipeOf(TOOLS), aimed(target))).toThrow(
        'no matching conversation targets',
      );
    }
  });

  it('checks the span mapping of every decision, also of one that is not the target', () => {
    const broken = aimed('a2');
    // call1 is a span of the first decision, which this case does not grade.
    broken.spans = base.spans.filter(({ spanId }) => spanId !== 'call1');
    expect(() => projectedCase(recipeOf(TOOLS), broken)).toThrow(
      'spans must have the span "call1" that assistant turn "a1" maps',
    );
  });

  it('scores each decision in a separate test-form child trial', async () => {
    const model = fakeModel(() => ({ json: { reason: 'ok', pass: true } }));
    const judge = recipeJudge(fixtureOf(TOOLS), model);
    for (const target of ['a1', 'a2', 'a3']) {
      const child = projectedCase(recipeOf(TOOLS), aimed(target));
      const suite = createTestSuite(
        child.evalCase.id,
        {
          task: async (_input: typeof child.evalCase.input, ctx) => {
            for (const span of child.spans ?? []) ctx.span(span);
            return child.output;
          },
        },
        (evalIt) =>
          evalIt(child.evalCase.id, async ({ run, score }) => {
            const result = await run(child.evalCase.input);
            await score(judge, result);
          }),
      );
      const test = suite.tests[0];
      if (!test) throw new Error('Missing child test');
      expect(await test.run()).toMatchObject({ status: 'pass' });
      await suite.close();
    }
    expect(model.requests).toHaveLength(3);
    expect(model.requests[0]?.messages[1]?.content).toContain('"spanId":"call1"');
    expect(model.requests[1]?.messages[1]?.content).toContain('"spanId":"dec2"');
    expect(model.requests[1]?.messages[1]?.content).not.toContain('"spanId":"call1"');
    expect(model.requests[2]?.messages[1]?.content).not.toContain('"spanId":"dec2"');
  });
});

describe('a turn recipe', () => {
  it.each([...RETRIEVAL, TOOLS])('%s sends only the evidence of its decision', async (id) => {
    const child = projectedCase(recipeOf(id), aimed('a2'));
    const model = fakeModel([{ json: { reason: 'ok', pass: true } }]);
    const judge = recipeJudge(fixtureOf(id), model);
    const report = await calibrate(judge, [child]);
    expect(report.errors).toEqual([]);
    const { template } = recipeOf(id);
    expect(judge.version).toBe(`${template.id}@${template.version}`);
    expect(model.requests[0]?.jsonSchema?.name).toBe(template.id);
    const user = model.userPrompt();
    expect(user).not.toContain('EARLIER_ONLY');
    expect(user).not.toContain('FUTURE_PRIVATE');
    if (id === TOOLS) {
      expect(user).toContain('"spanId":"dec2"');
      expect(user).not.toContain('"spanId":"call1"');
    } else {
      expect(user).toContain('CURRENT');
      expect(user.includes('CURRENT_ANSWER')).toBe(id === 'conversation-turn-faithfulness');
      expect(user.includes('Second reference.')).toBe(REFERENCED.includes(id));
    }
  });
});
