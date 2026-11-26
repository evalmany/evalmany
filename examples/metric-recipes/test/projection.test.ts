// A turn recipe grades the decision that its target names, as an item of its own. The judge package
// makes the evidence of every decision (`retrievalTurns`, `toolDecisions`), and its tests pin that
// evidence with spec/fixtures/conversation-projection.json. These tests cover what the recipes add:
// the choice of the decision, the item and what the judge sends. A conversation recipe has no
// decision: it passes a target or none.
import type { Span } from '@trialkit/core';
import { type Conversation, calibrate } from '@trialkit/judge';
import { describe, expect, it } from 'vitest';
import {
  projectedCase,
  type RecipeCase,
  type RecipeFixture,
  recipeJudge,
  recipeOf,
} from '../recipes.ts';
import { fakeModel, NON_OBJECTS, readSpec } from './support.ts';

/** The base input of the shared fixture, and the evidence that the judge package makes of it. */
const base = readSpec<{
  conversation: Conversation;
  spans: Span[];
  references: Record<string, string>;
  retrievalTurns: { turnId: string; request: string }[];
  referencedRetrievalTurns: { turnId: string; request: string }[];
  toolDecisions: { turnId: string; request: string; spans: Span[] }[];
}>('conversation-projection.json');

const PLAIN = ['conversation-turn-faithfulness', 'conversation-turn-context-relevance'];
const REFERENCED = ['conversation-turn-context-ranking', 'conversation-turn-reference-coverage'];
const TOOLS = 'conversation-tool-use';
const TURNS = [...PLAIN, ...REFERENCED, TOOLS];

/** The evidence of the decision `a2` that the package makes for each turn recipe. */
const second: Record<string, { turnId: string; request: string } | undefined> = {
  ...Object.fromEntries(PLAIN.map((id) => [id, base.retrievalTurns[1]])),
  ...Object.fromEntries(REFERENCED.map((id) => [id, base.referencedRetrievalTurns[1]])),
  [TOOLS]: base.toolDecisions[1],
};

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

describe('a turn recipe', () => {
  it.each(TURNS)('%s grades the evidence that the package made of the target decision', (id) => {
    const decision = second[id];
    if (decision === undefined) throw new Error('Missing decision');
    const item = projectedCase(recipeOf(id), aimed('a2'));
    expect(item.evalCase).toEqual({ id: 'projection::a2', input: decision.request });
    expect(item.output).toEqual(decision);
    expect(item.label).toBe(true);
    // Only a tool decision has spans, and the judge grades the ones of the decision alone.
    expect(item.spans).toEqual(id === TOOLS ? base.toolDecisions[1]?.spans : undefined);
  });

  it.each([...PLAIN, ...REFERENCED])('%s refuses a target that is no retrieval turn', (id) => {
    for (const target of ['a3', 'u1', 'missing']) {
      expect(() => projectedCase(recipeOf(id), aimed(target))).toThrow(
        'no matching conversation targets',
      );
    }
  });

  it('refuses a target that is no assistant decision for tool use', () => {
    for (const target of ['u1', 't1', 'missing']) {
      expect(() => projectedCase(recipeOf(TOOLS), aimed(target))).toThrow(
        'no matching conversation targets',
      );
    }
  });

  it.each(TURNS.flatMap((id) => NON_OBJECTS.map((input) => [id, input] as const)))(
    '%s refuses the input %j',
    (id, input) => {
      const item = aimed('a2');
      // The type of a fixture case does not admit it: that is what the test is about.
      item.evalCase.input = input as never;
      expect(() => projectedCase(recipeOf(id), item)).toThrow(/^input must be an object$/);
    },
  );

  it.each(TURNS)('%s sends only the evidence of its decision', async (id) => {
    const item = projectedCase(recipeOf(id), aimed('a2'));
    const model = fakeModel([{ json: { reason: 'ok', pass: true } }]);
    const report = await calibrate(recipeJudge(fixtureOf(id), model), [item]);
    expect(report.errors).toEqual([]);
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

describe('the target of a conversation recipe', () => {
  const conversation: Conversation = {
    turns: [
      { id: 'u1', role: 'user', content: 'EARLIER_QUESTION' },
      { id: 'a1', role: 'assistant', content: 'FIRST_REPLY' },
      { id: 'u2', role: 'user', content: 'SECOND_QUESTION' },
      { id: 'a2', role: 'assistant', content: 'SECOND_REPLY' },
      { id: 'u3', role: 'user', content: 'FUTURE_PRIVATE' },
      { id: 'a3', role: 'assistant', content: 'LATER_REPLY' },
    ],
  };
  /** A case of the conversation that names the reply `targetTurnId`, if there is one. */
  const aimedAt = (targetTurnId?: string) => ({
    evalCase: {
      id: 'named',
      input: {
        conversation: { turns: conversation.turns.slice(0, 1) },
        ...(targetTurnId !== undefined && { targetTurnId }),
      },
    },
    output: { conversation },
    label: true,
  });
  const named = aimedAt('a2');
  const TARGETED = ['conversation-turn-knowledge-retention', 'conversation-turn-role-adherence'];

  it.each([...TARGETED, 'turn-relevance'])(
    '%s grades the reply that the input names, and no later one',
    async (id) => {
      const model = fakeModel([{ json: { reason: 'ok', pass: true } }]);
      const report = await calibrate(recipeJudge(fixtureOf(id), model), [named]);
      expect(report.errors).toEqual([]);
      const user = model.userPrompt();
      expect(user).toContain('<target>\n"a2"\n</target>');
      expect(user).toContain('SECOND_REPLY');
      for (const later of ['FUTURE_PRIVATE', 'LATER_REPLY']) expect(user).not.toContain(later);
    },
  );

  it.each(TARGETED)(
    '%s refuses a missing or a blank target before it grades every reply',
    async (id) => {
      // No `checkFixture` ran, as in `calibrateRecipes` on fixtures that nobody checked.
      for (const target of [undefined, '', ' ']) {
        const model = fakeModel([]);
        const report = await calibrate(recipeJudge(fixtureOf(id), model), [aimedAt(target)]);
        expect(report.n).toBe(0);
        expect(report.errors[0]?.message).toBe('input.targetTurnId must be a nonblank string');
        expect(model.requests).toEqual([]);
      }
    },
  );

  it.each(['knowledge-retention', 'role-adherence', 'topic-adherence'])(
    '%s grades every reply, whatever the input names',
    async (id) => {
      const model = fakeModel([{ json: { reason: 'ok', pass: true } }]);
      const report = await calibrate(recipeJudge(fixtureOf(id), model), [named]);
      expect(report.errors).toEqual([]);
      const user = model.userPrompt();
      expect(user).toContain('<target>\nnull\n</target>');
      for (const reply of ['FIRST_REPLY', 'SECOND_REPLY', 'LATER_REPLY']) {
        expect(user).toContain(reply);
      }
    },
  );

  it('turn relevance without a target keeps the whole-conversation request', async () => {
    const model = fakeModel([{ json: { reason: 'ok', pass: true } }]);
    const report = await calibrate(recipeJudge(fixtureOf('turn-relevance'), model), [aimedAt()]);
    expect(report.errors).toEqual([]);
    const user = model.userPrompt();
    expect(user).toContain('<target>\nnull\n</target>');
    for (const reply of ['FIRST_REPLY', 'SECOND_REPLY', 'LATER_REPLY']) {
      expect(user).toContain(reply);
    }
  });
});
