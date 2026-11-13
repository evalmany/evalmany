// A turn recipe grades each assistant decision as a child case of its own.
import { createTestSuite } from '@trialkit/core/adapter';
import { calibrate } from '@trialkit/judge';
import { describe, expect, it } from 'vitest';
import {
  projectedCases,
  type RecipeCase,
  type RecipeFixture,
  recipeJudge,
  recipeOf,
} from '../recipes.ts';
import { fakeModel, readSpec } from './support.ts';

type Child = Pick<RecipeCase, 'evalCase' | 'output' | 'spans'>;

const { source, children } = readSpec<{ source: RecipeCase; children: Record<string, Child[]> }>(
  'conversation-projection.json',
);
const recipes = Object.keys(children);

const project = (id: string, item: RecipeCase) => projectedCases(recipeOf(id), item);
const fixtureOf = (id: string) =>
  ({ id, rubric: 'Assess the evidence.', cases: [] }) as RecipeFixture;

describe('projection', () => {
  it.each(recipes)('%s projects each decision as the shared fixture says', (id) => {
    const projected = project(id, source).map(({ evalCase, output, spans }) => ({
      evalCase,
      output,
      spans,
    }));
    expect(projected).toEqual(children[id]);
  });

  it.each([
    [
      { first: 1, second: 2 },
      { second: 2, first: 1 },
    ],
    [null, null],
  ])('accepts mapped call arguments by canonical JSON', (callArguments, spanArguments) => {
    const row = structuredClone(source);
    row.evalCase.input.targetTurnId = 'a1';
    const call = row.output.conversation?.turns[1]?.toolCalls?.[0];
    const span = row.spans?.[2];
    if (!(call && span && row.spans)) throw new Error('Missing tool evidence');
    call.arguments = callArguments;
    row.spans[2] = {
      ...span,
      attributes: { ...span.attributes, 'gen_ai.tool.call.arguments': spanArguments },
    };
    expect(project('conversation-tool-use', row).map((child) => child.evalCase.id)).toEqual([
      'projection::a1',
    ]);
  });

  it('treats an explicit empty retrieval as a target, but rejects no retrieval targets', () => {
    const empty = structuredClone(source);
    empty.evalCase.input.targetTurnId = 'a2';
    const target = empty.output.conversation?.turns[4];
    if (!target) throw new Error('Missing target');
    target.retrievedContexts = [];
    const [child] = project('conversation-turn-faithfulness', empty);
    expect(child?.output.retrievedContexts).toEqual([]);
    const unmarked = structuredClone(source);
    for (const turn of unmarked.output.conversation?.turns ?? []) delete turn.retrievedContexts;
    expect(() => project('conversation-turn-faithfulness', unmarked)).toThrow('no matching');
  });

  it('refuses absent targets, references, menus and missing or overlapping mappings', () => {
    const copy = () => structuredClone(source);
    const missing = copy();
    missing.evalCase.input.targetTurnId = 'a3';
    expect(() => project('conversation-turn-faithfulness', missing)).toThrow('no matching');
    const noReference = copy();
    noReference.evalCase.expected = { turns: { a1: { referenceAnswer: ' ' } } };
    expect(() => project('conversation-turn-context-ranking', noReference)).toThrow('non-blank');
    const noMenu = copy();
    delete noMenu.output.conversation?.turns[1]?.availableTools;
    expect(() => project('conversation-tool-use', noMenu)).toThrow('availableTools');
    const noSpan = copy();
    if (noSpan.output.conversation?.turns[2]) delete noSpan.output.conversation.turns[2].spanIds;
    expect(() => project('conversation-tool-use', noSpan)).toThrow(
      'tool results need mapped spans',
    );
    const noCall = copy();
    if (noCall.spans?.[2]) {
      const span = noCall.spans[2];
      noCall.spans[2] = {
        ...span,
        attributes: { ...span.attributes, 'gen_ai.tool.call.id': 'wrong' },
      };
    }
    expect(() => project('conversation-tool-use', noCall)).toThrow('mapped span');
    const overlap = copy();
    if (overlap.output.conversation?.turns[4])
      overlap.output.conversation.turns[4].spanIds = ['dec1'];
    expect(() => project('conversation-tool-use', overlap)).toThrow('must not overlap');
  });

  it.each(recipes)('%s sends only the selected evidence of its decision', async (id) => {
    const selected = structuredClone(source);
    selected.evalCase.input.targetTurnId = 'a2';
    const [child] = project(id, selected);
    if (!child) throw new Error('missing child');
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
    if (id === 'conversation-tool-use') {
      expect(user).toContain('"spanId":"dec2"');
      expect(user).not.toContain('"spanId":"call1"');
    } else {
      expect(user).toContain('CURRENT');
      expect(user.includes('CURRENT_ANSWER')).toBe(id === 'conversation-turn-faithfulness');
      expect(user.includes('Second reference.')).toBe(
        id.includes('ranking') || id.includes('coverage'),
      );
    }
  });

  it.each([
    'conversation-turn-context-ranking',
    'conversation-turn-reference-coverage',
    'conversation-turn-context-relevance',
  ])('%s grade the passages of a turn that has no answer', async (id) => {
    const selected = structuredClone(source);
    selected.evalCase.input.targetTurnId = 'a1';
    const [child] = project(id, selected);
    if (!child) throw new Error('Missing child');
    const model = fakeModel([{ json: { reason: 'ok', pass: true } }]);
    const report = await calibrate(recipeJudge(fixtureOf(id), model), [child]);
    expect(report.n).toBe(1);
    expect(report.errors).toEqual([]);
    expect(model.userPrompt()).toContain('EARLIER_ONLY');
    expect(child.output.answer).toBeUndefined();
  });

  it('scores each projected tool decision in a separate test-form child trial', async () => {
    const model = fakeModel(() => ({ json: { reason: 'ok', pass: true } }));
    const judge = recipeJudge(fixtureOf('conversation-tool-use'), model);
    for (const child of project('conversation-tool-use', source)) {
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
