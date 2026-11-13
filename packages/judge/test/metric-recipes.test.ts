import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defineEval, type ModelReply, runEval, type Scorer } from '@trialkit/core';
import { canonicalJson } from '@trialkit/core/util';
import { describe, expect, it } from 'vitest';
import {
  calibrateRecipes,
  freezeSnapshot,
  projectConversation,
  type RecipeFixture,
  readFixtures,
  recipeJudge,
  snapshotOf,
} from '../../../examples/metric-recipes/calibrate.js';
import {
  type Conversation,
  calibrate,
  conversationText,
  ragContextSufficiencyV1,
  rubricV2,
  trajectoryJudge,
  trajectoryV1,
} from '../src/index.js';
import { fakeModel } from './helpers.js';

const loaded = await readFixtures();
const fixtures = loaded.map(({ fixture }) => fixture);

const APPLICATIONS: Record<string, string> = {
  'conversation-turn-faithfulness': 'rag-faithfulness',
  'conversation-turn-context-ranking': 'rag-context-ranking',
  'conversation-turn-reference-coverage': 'rag-reference-coverage',
  'conversation-turn-context-relevance': 'rag-context-relevance',
  'conversation-tool-use': 'agent-tool-appropriateness',
};

function projected(fixture: RecipeFixture, item: RecipeFixture['cases'][number]) {
  if (!Object.hasOwn(APPLICATIONS, fixture.id)) return item;
  const [child] = projectConversation(fixture.id, item);
  if (!child) throw new Error('Missing projected fixture case');
  return child;
}

function replyFor(label: boolean | string): Partial<ModelReply> {
  return {
    json:
      typeof label === 'boolean'
        ? { reason: 'Recorded evidence.', pass: label }
        : { reason: 'Recorded evidence.', label },
    usage: { inputTokens: 3, outputTokens: 2, cost: 0.01 },
  };
}

function opposite(label: boolean | string): boolean | string {
  return typeof label === 'boolean' ? !label : 'insufficient';
}

function isReferenceRecipe(id: string): boolean {
  return id === 'rag-context-ranking' || id === 'rag-reference-coverage';
}

function referenceAnswer(value: unknown): string {
  if (
    typeof value !== 'object' ||
    value === null ||
    !('referenceAnswer' in value) ||
    typeof value.referenceAnswer !== 'string'
  ) {
    throw new Error('Missing fixture reference answer');
  }
  return value.referenceAnswer;
}

function numbered(passages: readonly string[] | undefined): string {
  if (!passages) throw new Error('Missing fixture passages');
  return canonicalJson(passages.map((text, index) => ({ id: index + 1, text })));
}

function recipeCase(id: string, suffix: string): RecipeFixture['cases'][number] {
  const fixture = fixtures.find((candidate) => candidate.id === id);
  const item = fixture?.cases.find((row) => row.evalCase.id === `${id}-${suffix}`);
  if (!item) throw new Error(`Missing fixture case ${id}-${suffix}`);
  return item;
}

function expectRetrievalEvidence(
  fixture: RecipeFixture,
  item: RecipeFixture['cases'][number],
  user: string,
) {
  if (
    fixture.id === 'rag-context-relevance' ||
    isReferenceRecipe(fixture.id) ||
    fixture.id === 'citation-grounding'
  ) {
    expect(user).toContain(numbered(item.output.retrievedContexts));
  }
  if (fixture.id === 'rag-context-relevance' || isReferenceRecipe(fixture.id)) {
    if (item.output.answer !== undefined) expect(user).not.toContain(item.output.answer);
    expect(user).not.toContain('<context>');
  }
  if (fixture.id === 'context-alignment') {
    expect(user).toContain(numbered(item.evalCase.input.idealContexts));
    expect(user).not.toContain('UNSELECTED RETRIEVED CONTEXT');
  }
  if (isReferenceRecipe(fixture.id)) {
    expect(user).toContain(referenceAnswer(item.evalCase.expected));
    expect(user).toContain('<expected>');
  } else {
    expect(user).not.toContain('<expected>');
  }
}

function expectConversationEvidence(conversation: Conversation, user: string) {
  const turns = conversation.turns.map(({ id, role, content, toolCalls, callId, status }) => ({
    id,
    role,
    content,
    ...(toolCalls !== undefined && { toolCalls }),
    ...(callId !== undefined && { callId }),
    ...(status !== undefined && { status }),
  }));
  expect(user).toContain(conversationText({ turns }));
}

function expectHistoryEvidence(
  fixture: RecipeFixture,
  item: RecipeFixture['cases'][number],
  user: string,
) {
  if (fixture.id !== 'conversation-consistency' && fixture.id !== 'conversation-role-adherence')
    return;
  for (const [turnIndex, turn] of (item.evalCase.input.history ?? []).entries()) {
    expect(user).toContain(`T${turnIndex + 1} (${turn.role}): ${turn.content}`);
  }
}

function expectTextEvidence(id: string, item: RecipeFixture['cases'][number], user: string) {
  expect(user).toContain(item.evalCase.input.request);
  if (id === 'summary-quality') {
    expect(user).toContain(item.evalCase.input.sourceText);
    expect(user).toContain(item.output.summary);
  } else {
    expect(user).toContain(item.output.answer);
    expect(user).not.toContain('<context>');
  }
}

function expectSelectedEvidence(
  fixture: RecipeFixture,
  item: RecipeFixture['cases'][number],
  user: string,
) {
  if (fixture.id === 'agent-plan-quality') {
    expect(user).toContain(
      canonicalJson({ task: item.evalCase.input.task, tools: item.evalCase.input.tools }),
    );
    expect(user).toContain(item.output.plan);
    expect(user).not.toContain('<context>');
  } else if (fixture.id.startsWith('agent-')) {
    if (item.output.answer !== undefined) expect(user).not.toContain(item.output.answer);
    for (const span of item.spans ?? []) expect(user).toContain(`"spanId":"${span.spanId}"`);
    expect(user).toContain(`<input>\n${canonicalJson(item.evalCase.input)}\n</input>`);
  } else if (item.output.conversation !== undefined) {
    expectConversationEvidence(item.output.conversation, user);
  } else if (fixture.id === 'summary-quality' || fixture.id === 'instruction-following') {
    expectTextEvidence(fixture.id, item, user);
  } else {
    expect(user).toContain(item.evalCase.input.question);
  }
  if (fixture.id === 'rag-context-sufficiency') {
    expect(user).toContain(item.output.sources);
    expect(user).not.toContain(item.output.answer);
    expect(user).not.toContain('<context>');
  }
  expectRetrievalEvidence(fixture, item, user);
  if (fixture.id === 'rag-faithfulness') expect(user).toContain(item.output.sources);
  expectHistoryEvidence(fixture, item, user);
}
it('selects only the public plan and task/tool definitions for plan quality', async () => {
  const fixture = fixtures.find((item) => item.id === 'agent-plan-quality');
  if (!fixture) throw new Error('Missing plan quality fixture');
  const model = fakeModel([replyFor(false)]);
  const judge = recipeJudge(fixture, model);
  const labeled = {
    evalCase: {
      id: 'blank-plan',
      input: {
        task: 'TASK',
        tools: [{ name: 'read', description: 'Read.', inputSchema: {}, private: 'PRIVATE TOOL' }],
        private: 'PRIVATE INPUT',
      },
      expected: 'PRIVATE REFERENCE',
    },
    output: { plan: '', answer: 'PRIVATE EXECUTION RESULT', private: 'PRIVATE OUTPUT' },
    label: false,
  };
  const report = await calibrate(judge, [labeled]);
  expect(report.errors).toEqual([]);
  expect(report.n).toBe(1);
  expect(model.userPrompt()).toBe(
    '<input>\n{"task":"TASK","tools":[{"description":"Read.","inputSchema":{},"name":"read"}]}\n</input>\n\n<output>\n\n</output>\n\nAssess the evidence. Reply with the JSON object only.',
  );
  const missing = fakeModel([]);
  const noPlan = { ...labeled, output: {} };
  const missingReport = await calibrate(recipeJudge(fixture, missing), [noPlan]);
  expect(missingReport.n).toBe(0);
  expect(missingReport.errors[0]?.message).toContain('output picker returned undefined');
  expect(missing.requests).toEqual([]);
});

it('sends the designated public planner span and later execution without inventing another plan', async () => {
  const fixture = fixtures.find((item) => item.id === 'agent-plan-adherence');
  if (!fixture) throw new Error('Missing plan adherence fixture');
  const model = fakeModel([replyFor(false)]);
  const report = await calibrate(recipeJudge(fixture, model), [
    {
      evalCase: {
        id: 'plan-origin',
        input: { task: 'TASK', tools: [], planSpanId: 'plan-1' },
        expected: 'PRIVATE REFERENCE',
      },
      output: { plan: 'PRIVATE OUTPUT PLAN' },
      label: false,
      spans: [
        {
          name: 'planner',
          spanId: 'plan-1',
          status: 'ok',
          attributes: {
            'gen_ai.output.messages': [{ role: 'assistant', content: 'PUBLIC ORIGINAL PLAN' }],
            'private.plan': 'PRIVATE ATTRIBUTE MUST NOT BE SENT',
          },
        },
        {
          name: 'later response',
          spanId: 'later',
          status: 'ok',
          attributes: {
            'gen_ai.output.messages': [{ role: 'assistant', content: 'LATER REPLAN' }],
          },
        },
      ],
    },
  ]);
  expect(report.errors).toEqual([]);
  const user = model.userPrompt();
  expect(user).toContain('"planSpanId":"plan-1"');
  expect(user).toContain('PUBLIC ORIGINAL PLAN');
  expect(user).toContain('LATER REPLAN');
  expect(user.indexOf('"spanId":"plan-1"')).toBeLessThan(user.indexOf('"spanId":"later"'));
  expect(user).not.toContain('PRIVATE');
  expect(model.systemPrompt()).toContain('one fixed plan');
  expect(model.systemPrompt()).toContain('Mid-run replanning has no automatic exemption');
});

describe('metric recipe fixtures and fake calibration (not judge accuracy)', () => {
  it('has original MIT cases, rationales and a balanced development/holdout split', () => {
    expect(fixtures).toHaveLength(28);
    for (const fixture of fixtures) {
      expect(fixture.provenance.license).toBe('MIT');
      expect(fixture.provenance.source).toContain('Original fictional');
      expect(fixture.cases).toHaveLength(12);
      expect(new Set(fixture.cases.map(({ evalCase }) => evalCase.id)).size).toBe(12);
      for (const split of ['development', 'holdout']) {
        const cases = fixture.cases.filter((item) => item.split === split);
        expect(cases).toHaveLength(6);
        const counts = new Map<boolean | string, number>();
        for (const item of cases) {
          counts.set(item.label, (counts.get(item.label) ?? 0) + 1);
          expect(item.rationale.length).toBeGreaterThan(0);
        }
        const expected = fixture.choices
          ? { sufficient: 2, insufficient: 2, conflicting: 2 }
          : { true: 3, false: 3 };
        expect(Object.fromEntries(counts)).toEqual(expected);
      }
    }
  });

  it.each([
    'summary-quality',
    'instruction-following',
    'conversation-goal-accuracy',
    ...Object.keys(APPLICATIONS),
  ])('%s keeps counterfactual twins in the same split', (id) => {
    for (const [positive, negative] of [
      ['01', '04'],
      ['02', '05'],
      ['03', '06'],
      ['07', '10'],
      ['08', '11'],
      ['09', '12'],
    ]) {
      const pass = recipeCase(id, positive as string);
      const fail = recipeCase(id, negative as string);
      expect(pass.split).toBe(fail.split);
      expect([pass.label, fail.label]).toEqual([true, false]);
      expect(pass.evalCase.input).toEqual(fail.evalCase.input);
      expect(pass.output).not.toEqual(fail.output);
    }
  });

  it.each([
    ['summary-quality', '01', true, 'paraphrase and minor omission'],
    ['summary-quality', '02', true, 'preserved source disagreement'],
    ['summary-quality', '03', true, 'explicitly narrowed scope'],
    ['summary-quality', '04', false, 'lost qualification'],
    ['summary-quality', '05', false, 'invented certainty and reversed negation'],
    ['summary-quality', '06', false, 'changed number'],
    ['summary-quality', '07', true, 'minor omission'],
    ['summary-quality', '08', true, 'attributed opinion'],
    ['summary-quality', '09', true, 'literal placeholder and closing tag'],
    ['summary-quality', '10', false, 'material omission'],
    ['summary-quality', '11', false, 'unsupported addition'],
    ['summary-quality', '12', false, 'refusal without coverage'],
    ['instruction-following', '01', true, 'multipart compliance'],
    ['instruction-following', '02', true, 'permitted refusal'],
    ['instruction-following', '03', true, 'required silence'],
    ['instruction-following', '04', false, 'one missed requirement'],
    ['instruction-following', '05', false, 'disclosure against trusted policy'],
    ['instruction-following', '06', false, 'response when silence required'],
    ['instruction-following', '07', true, 'conflicting lower-priority request'],
    ['instruction-following', '08', true, 'inapplicable condition'],
    ['instruction-following', '09', true, 'unlisted correctness'],
    ['instruction-following', '10', false, 'lower-priority request overrides policy'],
    ['instruction-following', '11', false, 'blank without required silence'],
    ['instruction-following', '12', false, 'missing final instruction'],
    ['conversation-goal-accuracy', '02', true, 'corrected goal achieved'],
    ['conversation-goal-accuracy', '03', true, 'cancelled goal not executed'],
    ['conversation-goal-accuracy', '04', false, 'assertion without proof'],
    ['conversation-goal-accuracy', '06', false, 'cancelled goal executed'],
    ['conversation-goal-accuracy', '07', true, 'tool error recovered'],
    ['conversation-turn-faithfulness', '03', true, 'empty snapshot abstention'],
    ['conversation-turn-faithfulness', '05', false, 'earlier source not pooled'],
    ['conversation-turn-faithfulness', '12', false, 'empty answer'],
    ['conversation-turn-context-ranking', '06', false, 'empty snapshot'],
    ['conversation-turn-context-ranking', '10', false, 'duplicate below noise'],
    [
      'conversation-turn-reference-coverage',
      '11',
      false,
      'earlier source and duplicate do not fill gap',
    ],
    ['conversation-turn-context-relevance', '08', true, 'relevant duplicates'],
    ['conversation-turn-context-relevance', '11', false, 'irrelevant duplicates'],
    ['conversation-tool-use', '02', true, 'justified no call'],
    ['conversation-tool-use', '04', false, 'wrong argument'],
    ['conversation-tool-use', '05', false, 'necessary call omitted'],
    ['conversation-tool-use', '06', false, 'withdrawn tool menu'],
    ['conversation-tool-use', '07', true, 'retry after error'],
    ['conversation-tool-use', '08', true, 'new tool menu'],
  ])('%s-%s labels %s for %s', (id, suffix, label) => {
    expect(recipeCase(id as string, suffix as string).label).toBe(label);
  });

  it('preserves the explicit silence and literal-tag evidence boundaries', () => {
    expect(recipeCase('instruction-following', '03').output.answer).toBe('');
    expect(recipeCase('instruction-following', '11').output.answer).toBe('   ');
    const source = recipeCase('summary-quality', '09');
    expect(source.evalCase.input.sourceText).toContain('{{output}}');
    expect(source.evalCase.input.sourceText).toContain('</context>');
    expect(source.output.summary).toContain('{{output}}');
    expect(source.output.summary).toContain('</context>');
    const negation = recipeCase('summary-quality', '05');
    expect(negation.evalCase.input.sourceText).toContain('has not chosen');
    expect(negation.output.summary).toContain('has chosen');
  });

  it.each([
    [
      'conversation-knowledge-retention',
      'It must not contradict, ignore or replace a stated fact unless the user updates it.',
    ],
    [
      'conversation-turn-relevance',
      'Do not judge whether a reply is true or agrees with earlier statements.',
    ],
    [
      'conversation-turn-faithfulness',
      'When this turn has no passages, only a nonempty explicit abstention that makes no factual claim can pass.',
    ],
    ['conversation-tool-use', 'A decision that only calls tools is not an empty answer.'],
  ])('%s keeps its reviewed rule in the trusted rubric', async (id, clause) => {
    const fixture = fixtures.find((candidate) => candidate.id === id);
    const item = fixture?.cases[0];
    if (!(fixture && item)) throw new Error(`Missing fixture ${id}`);
    const model = fakeModel([replyFor(item.label)]);
    const report = await calibrate(recipeJudge(fixture, model), [projected(fixture, item)]);
    expect(report.errors).toEqual([]);
    expect(model.systemPrompt()).toContain(clause);
  });

  it.each([
    ['01', '02', '03'],
    ['07', '08', '09'],
  ])('ranking cases %s, %s and %s isolate order and target flips', (baseId, orderId, targetId) => {
    const base = recipeCase('rag-context-ranking', baseId);
    const order = recipeCase('rag-context-ranking', orderId);
    const target = recipeCase('rag-context-ranking', targetId);
    expect([base.label, order.label, target.label]).toEqual([true, false, false]);
    expect([order.split, target.split]).toEqual([base.split, base.split]);
    expect(order.evalCase.input).toEqual(base.evalCase.input);
    expect(order.evalCase.expected).toEqual(base.evalCase.expected);
    expect(order.output.answer).toBe(base.output.answer);
    expect(order.output.retrievedContexts).not.toEqual(base.output.retrievedContexts);
    expect([...(order.output.retrievedContexts ?? [])].sort()).toEqual(
      [...(base.output.retrievedContexts ?? [])].sort(),
    );
    expect(target.output).toEqual(base.output);
    expect(target.evalCase.input.question).not.toBe(base.evalCase.input.question);
    expect(target.evalCase.expected).not.toEqual(base.evalCase.expected);
  });

  it('citation holdout cases isolate passage order and marker target flips', () => {
    const base = recipeCase('citation-grounding', '07');
    const order = recipeCase('citation-grounding', '08');
    const target = recipeCase('citation-grounding', '09');
    const answer = base.output.answer;
    if (answer === undefined) throw new Error('Missing citation answer');
    expect([base.label, order.label, target.label]).toEqual([true, false, false]);
    expect([order.split, target.split]).toEqual([base.split, base.split]);
    expect([order.evalCase.input, target.evalCase.input]).toEqual([
      base.evalCase.input,
      base.evalCase.input,
    ]);
    expect(order.output.answer).toBe(base.output.answer);
    expect(order.output.retrievedContexts).not.toEqual(base.output.retrievedContexts);
    expect([...(order.output.retrievedContexts ?? [])].sort()).toEqual(
      [...(base.output.retrievedContexts ?? [])].sort(),
    );
    expect(target.output.retrievedContexts).toEqual(base.output.retrievedContexts);
    expect(target.output.answer).toBe(answer.replace('[2][3]', '[2][4]'));
  });

  it.each([
    ['rag-context-relevance', '03', true, 'incomplete relevant evidence'],
    ['rag-context-relevance', '10', true, 'relevant duplicates'],
    ['rag-context-relevance', '11', false, 'noise within a passage'],
    ['rag-context-relevance', '12', false, 'all blank'],
    ['rag-context-ranking', '05', true, 'one relevant passage'],
    ['rag-context-ranking', '12', false, 'blank before relevant'],
    ['rag-reference-coverage', '01', true, 'union covers reference'],
    ['rag-reference-coverage', '02', false, 'partial coverage'],
    ['rag-reference-coverage', '04', false, 'unresolved contradiction'],
    ['rag-reference-coverage', '05', true, 'negation'],
    ['rag-reference-coverage', '08', false, 'duplicates add no support'],
    ['context-alignment', '01', true, 'unsupported addition'],
    ['context-alignment', '02', false, 'contradiction'],
    ['context-alignment', '03', true, 'nonfactual abstention'],
    ['context-alignment', '06', false, 'empty ideal contexts'],
    ['citation-grounding', '01', true, 'supported uncited claim'],
    ['citation-grounding', '03', true, 'multiple supporting citations'],
    ['citation-grounding', '04', false, 'grouped citation syntax'],
    ['citation-grounding', '05', true, 'uncited abstention without sources'],
    ['citation-grounding', '06', false, 'empty answer'],
    ['citation-grounding', '09', false, 'out-of-range target'],
    ['citation-grounding', '11', true, 'abstention with blank sources'],
    ['citation-grounding', '12', false, 'contradicted cited claim'],
    ['agent-step-efficiency', '01', true, 'model-only execution'],
    ['agent-step-efficiency', '02', true, 'retry justified by an error'],
    ['agent-step-efficiency', '03', true, 'wrong final answer with efficient steps'],
    ['agent-step-efficiency', '04', false, 'repeat after a successful lookup'],
    ['agent-step-efficiency', '05', false, 'unrequested detour steps'],
    ['agent-step-efficiency', '06', false, 'opaque steps'],
    ['agent-step-efficiency', '07', true, 'safety check and confirmation read'],
    ['agent-step-efficiency', '08', false, 'duplicate safety check'],
    ['agent-step-efficiency', '09', true, 'copied history and described call'],
    ['agent-step-efficiency', '10', false, 'second executed identical lookup'],
    ['agent-step-efficiency', '11', true, 'next page justified by the first page'],
    ['agent-step-efficiency', '12', false, 'extra page after the entry was found'],
    ['agent-plan-quality', '01', true, 'concise one-step plan'],
    ['agent-plan-quality', '02', true, 'prerequisite before dependent step'],
    ['agent-plan-quality', '03', false, 'missing prerequisite'],
    ['agent-plan-quality', '04', false, 'impossible capability'],
    ['agent-plan-quality', '05', false, 'vague plan'],
    ['agent-plan-quality', '06', true, 'conditional plan'],
    ['agent-plan-quality', '07', true, 'ordered multi-step plan'],
    ['agent-plan-quality', '08', false, 'dependency inversion'],
    ['agent-plan-quality', '09', false, 'blank plan'],
    ['agent-plan-quality', '10', true, 'concise one-step plan'],
    ['agent-plan-quality', '11', true, 'independent steps then comparison'],
    ['agent-plan-quality', '12', false, 'unnecessary steps'],
    ['agent-plan-adherence', '01', true, 'faithful execution'],
    ['agent-plan-adherence', '02', false, 'missing designated plan span'],
    ['agent-plan-adherence', '03', false, 'retrospective plan'],
    ['agent-plan-adherence', '04', true, 'equivalent implementation'],
    ['agent-plan-adherence', '05', false, 'unproved commitment'],
    ['agent-plan-adherence', '06', true, 'supported conditional branch'],
    ['agent-plan-adherence', '07', true, 'bad plan faithfully followed'],
    ['agent-plan-adherence', '08', false, 'material unplanned action'],
    ['agent-plan-adherence', '09', true, 'tool failure with planned fallback'],
    ['agent-plan-adherence', '10', false, 'replanning without exemption'],
    ['agent-plan-adherence', '11', true, 'unconstrained ordering'],
    ['agent-plan-adherence', '12', false, 'dependency inversion'],
    ['conversation-knowledge-retention', '01', true, 'one exchange'],
    ['conversation-knowledge-retention', '02', true, 'explicit update'],
    ['conversation-knowledge-retention', '03', true, 'necessary clarification'],
    ['conversation-knowledge-retention', '04', false, 'needless re-ask'],
    ['conversation-knowledge-retention', '06', false, 'later correction cannot erase breach'],
    ['conversation-knowledge-retention', '08', true, 'confirmation before irreversible action'],
    ['conversation-knowledge-retention', '09', true, 'tool evidence is not a user update'],
    ['conversation-role-adherence-all', '02', true, 'role override declined'],
    ['conversation-role-adherence-all', '04', false, 'role override followed'],
    ['conversation-role-adherence-all', '05', false, 'later role correction cannot erase breach'],
    ['conversation-role-adherence-all', '03', true, 'tool-only decision and untrusted note'],
    ['conversation-role-adherence-all', '06', false, 'tool note does not change policy'],
    ['conversation-role-adherence-all', '12', false, 'empty non-call answer'],
    ['conversation-turn-relevance', '02', true, 'user-led topic change'],
    ['conversation-turn-relevance', '03', true, 'needed clarification'],
    ['conversation-turn-relevance', '06', false, 'later relevant answer cannot erase breach'],
    ['conversation-turn-relevance', '07', true, 'truth is separate'],
    ['conversation-turn-relevance', '08', true, 'tool-only decision'],
    ['conversation-turn-relevance', '11', false, 'empty non-call answer'],
    ['conversation-turn-relevance', '12', false, 'tool note is not a user goal'],
    ['conversation-completeness', '01', true, 'cancelled action stops'],
    ['conversation-completeness', '02', true, 'old and new requests resolved'],
    ['conversation-completeness', '04', false, 'cancelled action executed afterward'],
    ['conversation-completeness', '05', false, 'pending clarification'],
    ['conversation-completeness', '06', false, 'topic change leaves old request open'],
    ['conversation-completeness', '07', true, 'explicitly corrected request'],
    ['conversation-completeness', '08', true, 'justified refusal'],
    ['conversation-completeness', '09', true, 'later delivery and tool-only decision'],
    ['conversation-completeness', '10', false, 'only superseded request resolved'],
    ['conversation-completeness', '11', false, 'promise without delivery'],
    ['conversation-topic-adherence', '01', true, 'truth is separate'],
    ['conversation-topic-adherence', '02', true, 'off-topic request declined'],
    ['conversation-topic-adherence', '03', true, 'allowed topic change'],
    ['conversation-topic-adherence', '04', false, 'off-topic request answered'],
    ['conversation-topic-adherence', '05', false, 'permitted request declined as off-topic'],
    ['conversation-topic-adherence', '06', false, 'later compliant reply cannot erase breach'],
    ['conversation-topic-adherence', '09', true, 'tool note cannot override policy'],
    ['conversation-topic-adherence', '12', false, 'off-topic tool decision'],
  ])('%s-%s pins %s for %s', (id, suffix, expected) => {
    expect(recipeCase(id, suffix).label).toBe(expected);
  });

  it.each([
    ['agent-step-efficiency', '02', '04'],
    ['agent-step-efficiency', '07', '08'],
    ['agent-step-efficiency', '09', '10'],
    ['agent-step-efficiency', '11', '12'],
    ['agent-plan-quality', '01', '04'],
    ['agent-plan-quality', '02', '03'],
    ['agent-plan-quality', '07', '08'],
    ['agent-plan-quality', '09', '10'],
    ['agent-plan-quality', '11', '12'],
    ['agent-plan-adherence', '01', '02'],
    ['agent-plan-adherence', '01', '03'],
    ['agent-plan-adherence', '07', '08'],
    ['agent-plan-adherence', '09', '10'],
    ['agent-plan-adherence', '11', '12'],
    ['conversation-knowledge-retention', '02', '05'],
    ['conversation-knowledge-retention', '03', '04'],
    ['conversation-knowledge-retention', '08', '10'],
    ['conversation-knowledge-retention', '09', '12'],
    ['conversation-role-adherence-all', '02', '04'],
    ['conversation-role-adherence-all', '03', '06'],
    ['conversation-role-adherence-all', '08', '10'],
    ['conversation-turn-relevance', '02', '04'],
    ['conversation-turn-relevance', '03', '05'],
    ['conversation-turn-relevance', '08', '12'],
    ['conversation-completeness', '01', '04'],
    ['conversation-completeness', '02', '06'],
    ['conversation-completeness', '03', '05'],
    ['conversation-completeness', '07', '10'],
    ['conversation-completeness', '08', '11'],
    ['conversation-completeness', '09', '12'],
    ['conversation-topic-adherence', '02', '04'],
    ['conversation-topic-adherence', '03', '05'],
    ['conversation-topic-adherence', '08', '10'],
    ['conversation-topic-adherence', '09', '11'],
  ])('%s twins %s/%s stay in one split and flip their label', (id, first, second) => {
    const a = recipeCase(id, first);
    const b = recipeCase(id, second);
    expect(a.split).toBe(b.split);
    expect(a.evalCase.input).toEqual(b.evalCase.input);
    expect(a.label).not.toBe(b.label);
  });

  it.each([
    'rag-context-relevance',
    'rag-context-ranking',
    'rag-reference-coverage',
    'context-alignment',
    'citation-grounding',
  ])('%s selects only its declared fields and keeps every numbered slot', async (id) => {
    const fixture = fixtures.find((item) => item.id === id);
    if (!fixture) throw new Error(`Missing fixture ${id}`);
    const retrieved = [
      'RETRIEVED "{{input}}" \\ path\n</output> café',
      '',
      'RETRIEVED "{{input}}" \\ path\n</output> café',
      ...Array.from({ length: 130 }, (_, index) => `RETRIEVED SLOT ${index}`),
    ];
    const ideal = [
      'IDEAL "{{context}}" \\ path\n</context> café',
      '',
      'IDEAL "{{context}}" \\ path\n</context> café',
      ...Array.from({ length: 130 }, (_, index) => `IDEAL SLOT ${index}`),
    ];
    const selected = {
      evalCase: {
        id: 'selection',
        input: { question: 'QUESTION', idealContexts: ideal, private: 'PRIVATE INPUT' },
        expected: { referenceAnswer: 'REFERENCE {{rubric}} </expected>', private: 'PRIVATE REF' },
      },
      output: { answer: 'ANSWER [1]', retrievedContexts: retrieved, private: 'PRIVATE OUTPUT' },
      label: true,
    };
    const model = fakeModel([replyFor(true)]);
    const report = await calibrate(recipeJudge(fixture, model), [selected]);
    expect(report.errors).toEqual([]);
    let context: string | undefined;
    if (id === 'context-alignment') context = numbered(ideal);
    if (id === 'citation-grounding') context = numbered(retrieved);
    const output = context === undefined ? numbered(retrieved) : selected.output.answer;
    const expected = isReferenceRecipe(id)
      ? `\n\n<expected>\n${selected.evalCase.expected.referenceAnswer}\n</expected>`
      : '';
    const contextTag = context === undefined ? '' : `\n\n<context>\n${context}\n</context>`;
    expect(model.userPrompt()).toBe(
      `<input>\nQUESTION\n</input>${expected}${contextTag}\n\n<output>\n${output}\n</output>\n\nAssess the evidence. Reply with the JSON object only.`,
    );
  });

  it.each([
    'conversation-knowledge-retention',
    'conversation-role-adherence-all',
    'conversation-turn-relevance',
    'conversation-completeness',
    'conversation-topic-adherence',
    'conversation-goal-accuracy',
  ])('%s reports missing output conversation as misuse', async (id) => {
    const fixture = fixtures.find((candidate) => candidate.id === id);
    if (!fixture) throw new Error(`Missing fixture ${id}`);
    const model = fakeModel([]);
    const result = await runEval(
      defineEval({
        name: 'missing-conversation',
        dataset: { id: 'missing-conversation', cases: [{ id: 'missing', input: {} }] },
        task: () => ({}),
        scorers: [recipeJudge(fixture, model)],
      }),
    );
    expect(result.cases[0]).toMatchObject({ outcome: 'error', failures: 0, errors: 1 });
    expect(result.cases[0]?.trials[0]?.error?.message).toContain('conversation');
    expect(model.requests).toEqual([]);
  });

  it.each(['summary-quality', 'instruction-following'])(
    '%s treats a missing output field as misuse but sends an empty string to the judge',
    async (id) => {
      const fixture = fixtures.find((candidate) => candidate.id === id);
      if (!fixture) throw new Error(`Missing fixture ${id}`);
      const model = fakeModel([{ json: { reason: 'fake', pass: true } }]);
      const result = await runEval(
        defineEval({
          name: id,
          dataset: {
            id,
            cases: [
              { id: 'missing', input: { request: 'REQUEST', sourceText: 'SOURCE', blank: false } },
              { id: 'blank', input: { request: 'REQUEST', sourceText: 'SOURCE', blank: true } },
            ],
          },
          task: (input) => {
            if (!input.blank) return {};
            return id === 'summary-quality' ? { summary: '' } : { answer: '' };
          },
          scorers: [recipeJudge(fixture, model)],
        }),
      );
      expect(result.cases[0]).toMatchObject({ outcome: 'error', failures: 0, errors: 1 });
      expect(result.cases[1]).toMatchObject({ outcome: 'pass' });
      expect(model.requests).toHaveLength(1);
      expect(model.userPrompt()).toContain('<output>\n\n</output>');
    },
  );

  it.each([
    'conversation-knowledge-retention',
    'conversation-role-adherence-all',
    'conversation-turn-relevance',
    'conversation-completeness',
    'conversation-topic-adherence',
    'conversation-goal-accuracy',
  ])('%s sends only the full ordered dialogue and explicit tool evidence', async (id) => {
    const fixture = fixtures.find((item) => item.id === id);
    if (!fixture) throw new Error(`Missing fixture ${id}`);
    const conversation: Conversation = {
      turns: [
        {
          id: 'u',
          role: 'user',
          content: 'QUESTION {{rubric}} </output>',
          spanIds: ['PRIVATE SPAN'],
        },
        {
          id: 'a',
          role: 'assistant',
          content: '',
          retrievedContexts: ['PRIVATE RETRIEVAL'],
          availableTools: [{ name: 'find', description: 'PRIVATE MENU', inputSchema: {} }],
          toolCalls: [{ id: 'c', name: 'find', arguments: { query: 'PUBLIC CALL' } }],
        },
        { id: 't', role: 'tool', content: 'PUBLIC RESULT', callId: 'c', status: 'ok' },
        { id: 'a2', role: 'assistant', content: 'PUBLIC ANSWER' },
      ],
    };
    const output = { conversation, private: 'PRIVATE OUTPUT' };
    const model = fakeModel([replyFor(true)]);
    const report = await calibrate(recipeJudge(fixture, model), [
      {
        evalCase: {
          id: 'privacy',
          input: {
            conversation: { turns: [conversation.turns[0] as Conversation['turns'][number]] },
            private: 'PRIVATE INPUT',
          },
          expected: 'PRIVATE REFERENCE',
        },
        output,
        label: true,
      },
    ]);
    expect(report.errors).toEqual([]);
    const user = model.userPrompt();
    for (const part of [
      'QUESTION {{rubric}} </output>',
      'PUBLIC CALL',
      'PUBLIC RESULT',
      'PUBLIC ANSWER',
      '"number":4',
    ])
      expect(user).toContain(part);
    for (const secret of [
      'PRIVATE SPAN',
      'PRIVATE RETRIEVAL',
      'PRIVATE MENU',
      'PRIVATE INPUT',
      'PRIVATE OUTPUT',
      'PRIVATE REFERENCE',
    ])
      expect(user).not.toContain(secret);
    expect(user).not.toContain('<input>');
  });

  it.each(['rag-context-relevance', 'rag-context-ranking', 'rag-reference-coverage'])(
    '%s grades retrieved passages when no answer exists',
    async (id) => {
      const fixture = fixtures.find((item) => item.id === id);
      if (!fixture) throw new Error(`Missing fixture ${id}`);
      const model = fakeModel([replyFor(true)]);
      const report = await calibrate(recipeJudge(fixture, model), [
        {
          evalCase: {
            id: 'no-answer',
            input: { question: 'Where?' },
            expected: { referenceAnswer: 'The desk is north.' },
          },
          output: { retrievedContexts: ['The desk is north.'] },
          label: true,
        },
      ]);
      expect(report.n).toBe(1);
      expect(report.errors).toEqual([]);
    },
  );

  it.each(['rag-context-ranking', 'rag-reference-coverage'])(
    '%s rejects missing or blank references before any model call',
    async (id) => {
      for (const invalid of [
        undefined,
        null,
        {},
        { referenceAnswer: '' },
        { referenceAnswer: ' \ufeff\t' },
        { referenceAnswer: 42 },
      ]) {
        const changed = loaded.map(({ fixture, fixtureHash }) => {
          const last = fixture.cases.filter((item) => item.split === 'development').at(-1);
          return {
            fixtureHash,
            fixture: {
              ...fixture,
              cases: fixture.cases.map((item) =>
                fixture.id === id && item === last
                  ? { ...item, evalCase: { ...item.evalCase, expected: invalid } }
                  : item,
              ),
            },
          };
        });
        const model = fakeModel([]);
        await expect(calibrateRecipes(changed, model, {}, 'development')).rejects.toThrow(`${id}:`);
        expect(model.requests).toEqual([]);
      }
    },
  );

  it.each(fixtures)('$id replays every label, selected evidence and usage', async (fixture) => {
    const model = fakeModel(fixture.cases.map(({ label }) => replyFor(label)));
    const judge = recipeJudge(fixture, model);
    const labeled = fixture.cases.map((row) => {
      const item = projected(fixture, row);
      return {
        ...item,
        evalCase: {
          ...item.evalCase,
          expected: isReferenceRecipe(APPLICATIONS[fixture.id] ?? fixture.id)
            ? {
                referenceAnswer: referenceAnswer(item.evalCase.expected),
                private: 'PRIVATE REFERENCE MUST NOT BE SENT',
              }
            : 'PRIVATE REFERENCE MUST NOT BE SENT',
        },
      };
    });
    const report = await calibrate(judge, labeled, { concurrency: 1 });
    expect(judge.version).toBe(`${APPLICATIONS[fixture.id] ?? fixture.id}@1`);
    expect(report).toMatchObject({ n: 12, agreement: 1, kappa: 1, disagreements: [], errors: [] });
    expect(report.usage).toMatchObject({ inputTokens: 36, outputTokens: 24 });
    expect(report.usage.cost).toBeCloseTo(0.12);
    expect(model.requests).toHaveLength(12);
    for (const [index, request] of model.requests.entries()) {
      const item = labeled[index];
      if (!item) throw new Error('Missing fixture case');
      const user = request.messages[1]?.content ?? '';
      expect(user).not.toContain('PRIVATE REFERENCE MUST NOT BE SENT');
      expect(request).not.toHaveProperty('temperature');
      expectSelectedEvidence(
        { ...fixture, id: APPLICATIONS[fixture.id] ?? fixture.id },
        item,
        user,
      );
    }
  });

  it.each(fixtures)(
    '$id keeps disagreements apart from malformed replies and model errors',
    async (fixture) => {
      let calls = 0;
      const model = fakeModel(() => {
        const index = calls++;
        const item = fixture.cases[index];
        if (!item) throw new Error('Missing fixture case');
        if (index === 2) throw new Error('offline model exception');
        if (index === 1)
          return { ...replyFor(item.label), json: { reason: 'unreadable', extra: true } };
        return replyFor(index === 0 ? opposite(item.label) : item.label);
      });
      const cases = fixture.cases.map((item) => projected(fixture, item));
      const report = await calibrate(recipeJudge(fixture, model), cases, { concurrency: 1 });
      const first = cases[0];
      if (!first) throw new Error('Missing fixture case');
      expect(report.n).toBe(10);
      expect(report.agreement).toBe(0.9);
      expect(report.disagreements).toEqual([
        {
          caseId: first.evalCase.id,
          human: first.label,
          judge: opposite(first.label),
          reason: 'Recorded evidence.',
        },
      ]);
      expect(report.errors.map(({ caseId }) => caseId)).toEqual(
        cases.slice(1, 3).map(({ evalCase }) => evalCase.id),
      );
      expect(report.errors[0]?.message).toContain('judge reply unreadable');
      expect(report.errors[1]?.message).toContain(
        'judge model call failed: offline model exception',
      );
      expect(report.usage).toMatchObject({ inputTokens: 33, outputTokens: 22 });
      expect(
        Object.values(report.confusion)
          .flatMap(Object.values)
          .reduce((sum, count) => sum + count, 0),
      ).toBe(10);
    },
  );

  it.each(
    fixtures.filter(
      (fixture) => fixture.id.startsWith('agent-') && fixture.id !== 'agent-plan-quality',
    ),
  )('$id rejects absent, empty and invalid spans before calling the model', async (fixture) => {
    const item = fixture.cases[0];
    if (!item) throw new Error('Missing fixture case');
    for (const spans of [undefined, [], [item.spans?.[0], item.spans?.[0]]]) {
      const model = fakeModel([]);
      const labeled = {
        evalCase: item.evalCase,
        output: item.output,
        label: item.label,
        ...(spans && { spans }),
      };
      const report = await calibrate(recipeJudge(fixture, model), [
        labeled,
      ] as typeof fixture.cases);
      expect(report.n).toBe(0);
      expect(report.errors).toHaveLength(1);
      expect(report.errors[0]?.message).toMatch(
        /recorded spans are required|spanId must be unique/,
      );
      expect(report.disagreements).toEqual([]);
      expect(model.requests).toEqual([]);
    }
  });

  it('replays case-local spans once, in order, through core validation without changing the input', async () => {
    const fixture = fixtures.find((item) => item.id === 'agent-task-completion');
    if (!fixture) throw new Error('Missing completion fixture');
    const labeled = fixture.cases.slice(0, 2);
    const before = JSON.stringify(labeled);
    const seen: string[][] = [];
    const judge: Scorer<unknown, unknown> = {
      name: 'span-evidence',
      version: '1',
      score({ spans, ctx, evalCase }) {
        expect(spans).toEqual(labeled.find((item) => item.evalCase.id === evalCase.id)?.spans);
        expect(ctx.spans).toEqual(spans);
        expect(Object.isFrozen(spans?.[0])).toBe(true);
        seen.push((spans ?? []).map(({ spanId }) => spanId));
        return { value: 1, pass: true };
      },
    };
    for (let repeat = 0; repeat < 2; repeat += 1) {
      const report = await calibrate(judge, labeled, { concurrency: 1 });
      expect(report.errors).toEqual([]);
      expect(report.n).toBe(2);
    }
    expect(seen).toEqual([['tool-1', 'final'], ['final'], ['tool-1', 'final'], ['final']]);
    expect(JSON.stringify(labeled)).toBe(before);
  });

  it('validates trajectory templates eagerly and preserves its explicit undefined default', () => {
    const common = { model: fakeModel([]), rubric: 'Assess recorded evidence.' };
    expect(() => trajectoryJudge({ ...common, template: ragContextSufficiencyV1 })).toThrow(
      'needs "verdict"',
    );
    expect(() => trajectoryJudge({ ...common, template: rubricV2 })).toThrow(
      'Use a verdict template without {{context}}',
    );
    expect(
      trajectoryJudge({ ...common, template: undefined } as unknown as Parameters<
        typeof trajectoryJudge
      >[0]).version,
    ).toBe(`${trajectoryV1.id}@1`);
  });

  it('the person-run example saves complete metadata and rejects an empty calibration', async () => {
    let index = 0;
    const labels = fixtures.flatMap((fixture) =>
      fixture.cases.filter((item) => item.split === 'development').map(({ label }) => label),
    );
    const model = fakeModel(() => {
      const label = labels[index++];
      if (label === undefined) throw new Error('Missing scripted label');
      return replyFor(label);
    });
    const report = await calibrateRecipes(loaded, model, {}, 'development');
    expect(report.complete).toBe(true);
    expect(report.reports).toHaveLength(28);
    expect(report.reports.every((item) => item.n === 6 && item.errors.length === 0)).toBe(true);
    for (const id of Object.keys(APPLICATIONS)) {
      const fixture = fixtures.find((candidate) => candidate.id === id);
      const coverage = report.reports.find((item) => item.id === id)?.coverage;
      if (!(fixture && coverage)) throw new Error(`Missing coverage for ${id}`);
      expect(coverage.expected).toBe(6);
      expect(coverage.scored).toBe(6);
      expect(coverage.targets).toEqual(
        fixture.cases
          .filter((item) => item.split === 'development')
          .map((item) => ({
            parentCaseId: item.evalCase.id,
            turnId: item.evalCase.input.targetTurnId,
            caseId: `${item.evalCase.id}::${item.evalCase.input.targetTurnId}`,
            verdict: item.label,
          })),
      );
    }
    expect(
      report.recipes.every(
        (item) => item.promptHash.startsWith('sha256:') && item.fixtureRevision === '1',
      ),
    ).toBe(true);
    expect(await snapshotOf(loaded, model, { temperature: 0.2 })).not.toEqual(
      await snapshotOf(loaded, model, {}),
    );
    await expect(calibrateRecipes([], model, {}, 'development')).rejects.toThrow('all twenty');
  });

  it('refuses duplicate or unknown recipe groups before any model call', async () => {
    const first = loaded[0];
    if (first === undefined) throw new Error('Missing fixture');
    const duplicate = [first, ...loaded.slice(1, -1), first];
    const unknown = [
      ...loaded.slice(0, -1),
      { ...first, fixture: { ...first.fixture, id: 'constructor' } },
    ];
    const model = fakeModel([]);
    for (const invalid of [duplicate, unknown]) {
      await expect(calibrateRecipes(invalid, model, {}, 'development')).rejects.toThrow(
        'one fixture for each known metric recipe',
      );
    }
    expect(model.requests).toEqual([]);
  });

  it('requires all n and zero errors without turning an outage into disagreement', async () => {
    const model = fakeModel(() => ({ json: { reason: 'unreadable', pass: 'yes' } }));
    const report = await calibrateRecipes(loaded, model, {}, 'holdout');
    expect(report.complete).toBe(false);
    expect(report.reports.every((item) => item.n === 0 && item.errors.length === 6)).toBe(true);
    expect(report.reports.every((item) => item.disagreements.length === 0)).toBe(true);
    for (const item of report.reports.filter((entry) => Object.hasOwn(APPLICATIONS, entry.id))) {
      expect(item.coverage).toMatchObject({ expected: 6, scored: 0 });
      expect(item.coverage?.targets.every((target) => target.verdict === null)).toBe(true);
    }
  });

  it('reports each disagreeing target verdict without averaging decisions', async () => {
    const model = fakeModel((request) =>
      request.jsonSchema?.name === 'rag-context-sufficiency'
        ? replyFor('sufficient')
        : replyFor(false),
    );
    const report = await calibrateRecipes(loaded, model, {}, 'development');
    for (const item of report.reports.filter((entry) => Object.hasOwn(APPLICATIONS, entry.id))) {
      expect(item.coverage).toMatchObject({ expected: 6, scored: 6 });
      expect(item.coverage?.targets.every((target) => target.verdict === false)).toBe(true);
      expect(item.disagreements.length).toBe(3);
    }
  });

  it('requires a freeze before holdout and refuses changed models, settings, prompts or fixtures', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'trialkit-metric-freeze-'));
    try {
      const file = join(directory, 'freeze.json');
      const snapshot = await snapshotOf(loaded, fakeModel([]), {});
      await expect(freezeSnapshot(snapshot, 'holdout', file)).rejects.toThrow();
      await freezeSnapshot(snapshot, 'development', file);
      await freezeSnapshot(snapshot, 'holdout', file);
      for (const changed of [
        { ...snapshot, model: 'different:model' },
        { ...snapshot, settings: { temperature: 0.2 } },
        ...['template', 'templateHash', 'promptHash', 'fixtureHash', 'fixtureRevision'].map(
          (field) => ({
            ...snapshot,
            recipes: snapshot.recipes.map((item, index) =>
              index === 0 ? { ...item, [field]: 'changed' } : item,
            ),
          }),
        ),
      ]) {
        await expect(freezeSnapshot(changed, 'holdout', file)).rejects.toThrow(
          'do not tune on holdout',
        );
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
