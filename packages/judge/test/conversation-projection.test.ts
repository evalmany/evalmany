import { readFileSync } from 'node:fs';
import { createTestSuite } from '@trialkit/core/adapter';
import { canonicalJson } from '@trialkit/core/util';
import { expect, it } from 'vitest';
import {
  preflightRequests,
  projectConversation,
  type RecipeFixture,
  recipeJudge,
} from '../../../examples/metric-recipes/calibrate.js';
import { calibrate } from '../src/index.js';
import { fakeModel } from './helpers.js';

const source = JSON.parse(
  readFileSync(
    new URL('../../../spec/fixtures/conversation-projection.json', import.meta.url),
    'utf8',
  ),
) as RecipeFixture['cases'][number];
const recipes = [
  ['conversation-turn-faithfulness', 'rag-faithfulness'],
  ['conversation-turn-context-ranking', 'rag-context-ranking'],
  ['conversation-turn-reference-coverage', 'rag-reference-coverage'],
  ['conversation-turn-context-relevance', 'rag-context-relevance'],
  ['conversation-tool-use', 'agent-tool-appropriateness'],
] as const;

it('enumerates retrieval turns and isolates each full prefix, reference and snapshot', () => {
  for (const [id] of recipes.slice(0, 4)) {
    const children = projectConversation(id, source);
    expect(children.map((child) => child.evalCase.id)).toEqual([
      'projection::a1',
      'projection::a2',
    ]);
    const second = children[1];
    if (!second) throw new Error('missing second child');
    const question = second.evalCase.input.question ?? '';
    expect(question).toContain('Look up parcel P9.');
    expect(question).toContain('Delivered.');
    expect(question).toContain('What is the latest time?');
    expect(question).not.toContain('EARLIER_ONLY');
    expect(question).not.toContain('FUTURE_PRIVATE');
    expect(second.output.retrievedContexts).toEqual(['', 'CURRENT', 'CURRENT']);
    if (id.includes('ranking') || id.includes('coverage')) {
      expect(second.evalCase.expected).toEqual({ referenceAnswer: 'Second reference.' });
    } else expect(second.evalCase.expected).toBeUndefined();
    if (id === 'conversation-turn-faithfulness') {
      expect(second.output.sources).toBe(
        '[{"id":1,"text":""},{"id":2,"text":"CURRENT"},{"id":3,"text":"CURRENT"}]',
      );
      expect(second.output.answer).toBe('CURRENT_ANSWER');
    } else expect(second.output.answer).toBeUndefined();
  }
});

it('enumerates every tool decision, including no-call decisions, and detaches external parents', () => {
  const children = projectConversation('conversation-tool-use', source);
  expect(children.map((child) => child.evalCase.id)).toEqual([
    'projection::a1',
    'projection::a2',
    'projection::a3',
  ]);
  expect(children[0]?.evalCase.input.tools?.map((tool) => tool.name)).toEqual(['lookup']);
  expect(children[1]?.evalCase.input.tools).toEqual([]);
  expect(children[0]?.spans?.map((span) => span.spanId)).toEqual(['dec1', 'call1']);
  expect(children[0]?.spans?.[1]?.parentSpanId).toBe('dec1');
  expect(children[1]?.spans?.map((span) => span.spanId)).toEqual(['dec2']);
  expect(children[1]?.spans?.[0]?.parentSpanId).toBeUndefined();
  expect(children[1]?.evalCase.input.task).not.toContain('FUTURE_PRIVATE');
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
  const children = projectConversation('conversation-tool-use', row);
  expect(children.map((child) => child.evalCase.id)).toEqual(['projection::a1']);
});

it('treats an explicit empty retrieval as a target but rejects no retrieval targets', () => {
  const empty = structuredClone(source);
  empty.evalCase.input.targetTurnId = 'a2';
  const target = empty.output.conversation?.turns[4];
  if (!target) throw new Error('Missing target');
  target.retrievedContexts = [];
  const [child] = projectConversation('conversation-turn-faithfulness', empty);
  expect(child?.output.sources).toBe('[]');
  const unmarked = structuredClone(source);
  for (const turn of unmarked.output.conversation?.turns ?? []) delete turn.retrievedContexts;
  expect(() => projectConversation('conversation-turn-faithfulness', unmarked)).toThrow(
    'no matching',
  );
});

it('refuses absent targets, references, menus and missing or overlapping mappings', () => {
  const copy = () => structuredClone(source);
  const missing = copy();
  missing.evalCase.input.targetTurnId = 'a3';
  expect(() => projectConversation('conversation-turn-faithfulness', missing)).toThrow(
    'no matching',
  );
  const noReference = copy();
  noReference.evalCase.expected = { turns: { a1: { referenceAnswer: ' ' } } };
  expect(() => projectConversation('conversation-turn-context-ranking', noReference)).toThrow(
    'non-blank',
  );
  const noMenu = copy();
  delete noMenu.output.conversation?.turns[1]?.availableTools;
  expect(() => projectConversation('conversation-tool-use', noMenu)).toThrow('availableTools');
  const noSpan = copy();
  if (noSpan.output.conversation?.turns[2]) delete noSpan.output.conversation.turns[2].spanIds;
  expect(() => projectConversation('conversation-tool-use', noSpan)).toThrow(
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
  expect(() => projectConversation('conversation-tool-use', noCall)).toThrow('mapped span');
  const overlap = copy();
  if (overlap.output.conversation?.turns[4])
    overlap.output.conversation.turns[4].spanIds = ['dec1'];
  expect(() => projectConversation('conversation-tool-use', overlap)).toThrow('must not overlap');
});

it.each(recipes)('%s sends only the selected evidence to %s', async (id, templateId) => {
  const selected = structuredClone(source);
  selected.evalCase.input.targetTurnId = 'a2';
  const [child] = projectConversation(id, selected);
  if (!child) throw new Error('missing child');
  const fixture = { id, rubric: 'Assess the evidence.' } as RecipeFixture;
  const model = fakeModel([{ json: { reason: 'ok', pass: true } }]);
  const judge = recipeJudge(fixture, model);
  const report = await calibrate(judge, [child]);
  expect(report.errors).toEqual([]);
  expect(judge.version).toBe(`${templateId}@1`);
  expect(model.requests[0]?.jsonSchema?.name).toBe(templateId);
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

it.each(recipes.slice(1, 4))('%s grades passages even when the turn has no answer', async (id) => {
  const selected = structuredClone(source);
  selected.evalCase.input.targetTurnId = 'a1';
  const [child] = projectConversation(id, selected);
  if (!child) throw new Error('Missing child');
  const fixture = { id, rubric: 'Assess the evidence.' } as RecipeFixture;
  const model = fakeModel([{ json: { reason: 'ok', pass: true } }]);
  const report = await calibrate(recipeJudge(fixture, model), [child]);
  expect(report.n).toBe(1);
  expect(report.errors).toEqual([]);
  expect(model.userPrompt()).toContain('EARLIER_ONLY');
  expect(child.output.answer).toBeUndefined();
});

it('accepts a projected request of exactly 65536 UTF-8 bytes and rejects one byte more', async () => {
  const fixture = {
    id: 'conversation-goal-accuracy',
    rubric: 'Assess.',
    cases: [source],
  } as RecipeFixture;
  const model = fakeModel([{ json: { reason: 'ok', pass: true } }]);
  const report = await calibrate(recipeJudge(fixture, model), [source]);
  expect(report.errors).toEqual([]);
  const base = new TextEncoder().encode(canonicalJson(model.requests[0])).byteLength;
  const padding = 65536 - base;
  fixture.rubric += 'é'.repeat(Math.floor(padding / 2)) + 'x'.repeat(padding % 2);
  await expect(preflightRequests(fixture, {})).resolves.toBeUndefined();
  fixture.rubric += 'x';
  await expect(preflightRequests(fixture, {})).rejects.toThrow('projected request has 65537');
});

it('scores each projected tool decision in a separate test-form child trial', async () => {
  const children = projectConversation('conversation-tool-use', source);
  const model = fakeModel(() => ({ json: { reason: 'ok', pass: true } }));
  const fixture = { id: 'conversation-tool-use', rubric: 'Assess the evidence.' } as RecipeFixture;
  const judge = recipeJudge(fixture, model);
  for (const child of children) {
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

it.each(['summary-quality', 'instruction-following'])(
  '%s preserves the complete request at the exact byte limit',
  async (id) => {
    const item = {
      evalCase: { id: 'text', input: { request: 'REQUEST', sourceText: 'SOURCE' } },
      output: { summary: 'SUMMARY', answer: 'ANSWER' },
      label: true,
    } as RecipeFixture['cases'][number];
    const fixture = { id, rubric: 'Assess.', cases: [item] } as RecipeFixture;
    const model = fakeModel([{ json: { reason: 'ok', pass: true } }]);
    expect((await calibrate(recipeJudge(fixture, model), [item])).errors).toEqual([]);
    const size = new TextEncoder().encode(canonicalJson(model.requests[0])).byteLength;
    const padding = 65536 - size;
    fixture.rubric += 'é'.repeat(Math.floor(padding / 2)) + 'x'.repeat(padding % 2);
    await expect(preflightRequests(fixture, {})).resolves.toBeUndefined();
    fixture.rubric += 'x';
    await expect(preflightRequests(fixture, {})).rejects.toThrow('projected request has 65537');
  },
);

it.each(['summary-quality', 'instruction-following'])(
  '%s scores selected fields in test form without sending private fields',
  async (id) => {
    const model = fakeModel([{ json: { reason: 'ok', pass: true } }]);
    const fixture = { id, rubric: '1. Assess the selected evidence.' } as RecipeFixture;
    const judge = recipeJudge(fixture, model);
    const input = { request: 'REQUEST', sourceText: 'SOURCE', private: 'PRIVATE INPUT' };
    const suite = createTestSuite(
      id,
      { task: () => ({ summary: 'SUMMARY', answer: 'ANSWER', private: 'PRIVATE OUTPUT' }) },
      (evalIt) =>
        evalIt(id, async ({ run, score }) => {
          const result = await run(input);
          await score(judge, result);
        }),
    );
    const test = suite.tests[0];
    if (!test) throw new Error('Missing test');
    expect(await test.run()).toMatchObject({ status: 'pass' });
    await suite.close();
    expect(model.userPrompt()).toContain('REQUEST');
    expect(model.userPrompt()).not.toContain('PRIVATE');
    expect(model.userPrompt().includes('SOURCE')).toBe(id === 'summary-quality');
    expect(model.userPrompt().includes('SUMMARY')).toBe(id === 'summary-quality');
    expect(model.userPrompt().includes('ANSWER')).toBe(id === 'instruction-following');
    expect(model.userPrompt()).not.toContain('<expected>');
  },
);
