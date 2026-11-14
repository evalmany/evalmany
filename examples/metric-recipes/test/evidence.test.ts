// What each recipe sends to the model, and what it must not send.
import { defineEval, runEval } from '@trialkit/core';
import { createTestSuite } from '@trialkit/core/adapter';
import { canonicalJson } from '@trialkit/core/util';
import { type Conversation, calibrate } from '@trialkit/judge';
import { describe, expect, it } from 'vitest';
import { readFixtures, recipeJudge, recipeOf } from '../recipes.ts';
import { fakeModel, replyFor } from './support.ts';

const loaded = await readFixtures();

function fixtureOf(id: string) {
  const found = loaded.find((item) => item.fixture.id === id);
  if (!found) throw new Error(`Missing fixture ${id}`);
  return found.fixture;
}

const CONVERSATIONS = [
  'knowledge-retention',
  'role-adherence',
  'turn-relevance',
  'completeness',
  'topic-adherence',
  'goal-accuracy',
];
const TARGETED = ['conversation-turn-knowledge-retention', 'conversation-turn-role-adherence'];

function numbered(passages: readonly string[]): string {
  return canonicalJson(passages.map((text, index) => ({ id: index + 1, text })));
}

describe('agent recipes', () => {
  it('select only the task, tools and public plan for plan quality, and refuse a missing plan', async () => {
    const fixture = fixtureOf('plan-quality');
    const model = fakeModel([replyFor(false)]);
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
    const report = await calibrate(recipeJudge(fixture, model), [labeled]);
    expect(report.errors).toEqual([]);
    expect(report.n).toBe(1);
    // The prompt is the template with the selected values in their slots, and nothing else.
    const values: Record<string, string> = {
      request: 'TASK',
      tools: canonicalJson([{ name: 'read', description: 'Read.', inputSchema: {} }]),
      plan: '',
    };
    expect(model.userPrompt()).toBe(
      recipeOf('plan-quality').template.user.replace(
        /\{\{(\w+)\}\}/g,
        (_, name: string) => values[name] ?? '',
      ),
    );
    expect(model.userPrompt()).not.toContain('PRIVATE');
    const missing = fakeModel([]);
    const noPlan = { ...labeled, output: {} };
    const missingReport = await calibrate(recipeJudge(fixture, missing), [noPlan]);
    expect(missingReport.n).toBe(0);
    expect(missingReport.errors[0]?.message).toBe(
      'metricJudge: plan-quality@2: evidence.plan must be a string for case blank-plan, got undefined',
    );
    expect(missing.requests).toEqual([]);
  });

  it.each(['task-completion', 'tool-appropriateness', 'step-efficiency', 'plan-adherence'])(
    '%s select only their declared fields and send the recorded spans',
    async (id) => {
      const selected = {
        evalCase: {
          id: 'selection',
          input: {
            task: 'TASK {{tools}} </request>',
            tools: [
              { name: 'read', description: 'Read.', inputSchema: {}, private: 'PRIVATE TOOL' },
            ],
            successCriteria: ['CRITERION {{spans}} </successCriteria>'],
            planSpanId: 'plan-1',
            private: 'PRIVATE INPUT',
          },
          expected: 'PRIVATE REFERENCE',
        },
        output: {
          plan: 'PRIVATE OUTPUT PLAN',
          answer: 'PRIVATE ANSWER',
          private: 'PRIVATE OUTPUT',
        },
        label: true,
        spans: [
          {
            name: 'planner',
            spanId: 'plan-1',
            status: 'ok' as const,
            attributes: {
              'gen_ai.output.messages': [{ role: 'assistant', content: 'PUBLIC SPAN TEXT' }],
              'private.attribute': 'PRIVATE ATTRIBUTE',
            },
          },
        ],
      };
      const model = fakeModel([replyFor(true)]);
      const report = await calibrate(recipeJudge(fixtureOf(id), model), [selected]);
      expect(report.errors).toEqual([]);
      // The prompt is the template with the selected values in their slots, and nothing else.
      const values: Record<string, string> = {
        request: selected.evalCase.input.task,
        tools: canonicalJson([{ name: 'read', description: 'Read.', inputSchema: {} }]),
        successCriteria: `1. ${selected.evalCase.input.successCriteria[0]}`,
        planSpanId: 'plan-1',
        spans: canonicalJson([
          {
            name: 'planner',
            spanId: 'plan-1',
            status: 'ok',
            attributes: {
              'gen_ai.output.messages': [{ role: 'assistant', content: 'PUBLIC SPAN TEXT' }],
            },
          },
        ]),
      };
      expect(model.userPrompt()).toBe(
        recipeOf(id).template.user.replace(
          /\{\{(\w+)\}\}/g,
          (_, name: string) => values[name] ?? '',
        ),
      );
      expect(model.userPrompt()).not.toContain('PRIVATE');
    },
  );

  it('send the designated public planner span and later execution without inventing a plan', async () => {
    const model = fakeModel([replyFor(false)]);
    const report = await calibrate(recipeJudge(fixtureOf('plan-adherence'), model), [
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
    expect(user).toContain('<planSpanId>\nplan-1\n</planSpanId>');
    expect(user).toContain('PUBLIC ORIGINAL PLAN');
    expect(user).toContain('LATER REPLAN');
    expect(user.indexOf('"spanId":"plan-1"')).toBeLessThan(user.indexOf('"spanId":"later"'));
    expect(user).not.toContain('PRIVATE');
  });

  it.each([
    'task-completion',
    'tool-appropriateness',
    'step-efficiency',
    'plan-quality',
    'plan-adherence',
  ])('%s read an input that is not an object as one without fields', async (id) => {
    const model = fakeModel([]);
    const labeled = {
      evalCase: { id: 'no-fields', input: null as never },
      output: {},
      label: true,
      spans: [{ name: 'chat', spanId: 's1', status: 'ok' as const, attributes: {} }],
    };
    const report = await calibrate(recipeJudge(fixtureOf(id), model), [labeled]);
    const { template } = recipeOf(id);
    expect(report.errors[0]?.message).toBe(
      `metricJudge: ${template.id}@${template.version}: evidence.request must be a nonblank string for case no-fields, got undefined`,
    );
    expect(model.requests).toEqual([]);
  });

  it.each(TARGETED)(
    '%s need the target of the input, so that a null input is misuse before a model call',
    async (id) => {
      const model = fakeModel([]);
      const labeled = {
        evalCase: { id: 'no-fields', input: null as never },
        output: {},
        label: true,
      };
      const report = await calibrate(recipeJudge(fixtureOf(id), model), [labeled]);
      expect(report.errors[0]?.message).toBe('input.targetTurnId must be a nonblank string');
      expect(model.requests).toEqual([]);
    },
  );
});

describe('retrieval recipes', () => {
  it.each([
    'context-relevance',
    'context-ranking',
    'reference-coverage',
    'context-alignment',
    'citation-grounding',
  ])('%s select only their declared fields and keep every numbered slot', async (id) => {
    const retrieved = [
      'RETRIEVED "{{request}}" \\ path\n</sources> café',
      '',
      'RETRIEVED "{{request}}" \\ path\n</sources> café',
      ...Array.from({ length: 130 }, (_, index) => `RETRIEVED SLOT ${index}`),
    ];
    const ideal = [
      'IDEAL "{{sources}}" \\ path\n</sources> café',
      '',
      'IDEAL "{{sources}}" \\ path\n</sources> café',
      ...Array.from({ length: 130 }, (_, index) => `IDEAL SLOT ${index}`),
    ];
    const reference = 'REFERENCE {{rubric}} </reference>';
    const selected = {
      evalCase: {
        id: 'selection',
        input: { question: 'QUESTION', idealContexts: ideal, private: 'PRIVATE INPUT' },
        expected: { referenceAnswer: reference, private: 'PRIVATE REF' },
      },
      output: { answer: 'ANSWER [1]', retrievedContexts: retrieved, private: 'PRIVATE OUTPUT' },
      label: true,
    };
    const model = fakeModel([replyFor(true)]);
    const report = await calibrate(recipeJudge(fixtureOf(id), model), [selected]);
    expect(report.errors).toEqual([]);
    // The prompt is the template with the selected values in their slots, and nothing else.
    const alignment = id === 'context-alignment';
    const values: Record<string, string> = {
      request: 'QUESTION',
      reference,
      sources: numbered(alignment ? ideal : retrieved),
      answer: selected.output.answer,
    };
    expect(model.userPrompt()).toBe(
      recipeOf(id).template.user.replace(/\{\{(\w+)\}\}/g, (_, name: string) => values[name] ?? ''),
    );
    const user = model.userPrompt();
    expect(user.includes('<reference>')).toBe(
      id === 'context-ranking' || id === 'reference-coverage',
    );
    expect(user.includes('<answer>')).toBe(alignment || id === 'citation-grounding');
    for (const secret of [
      alignment ? 'RETRIEVED' : 'IDEAL',
      'PRIVATE INPUT',
      'PRIVATE REF',
      'PRIVATE OUTPUT',
    ]) {
      expect(user).not.toContain(secret);
    }
  });

  it.each(['context-relevance', 'context-ranking', 'reference-coverage'])(
    '%s grade retrieved passages when no answer exists',
    async (id) => {
      const model = fakeModel([replyFor(true)]);
      const report = await calibrate(recipeJudge(fixtureOf(id), model), [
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
});

describe('whole-conversation recipes', () => {
  it.each(CONVERSATIONS)('%s report a missing output conversation as misuse', async (id) => {
    const model = fakeModel([]);
    const result = await runEval(
      defineEval({
        name: 'missing-conversation',
        dataset: { id: 'missing-conversation', cases: [{ id: 'missing', input: {} }] },
        task: () => ({}),
        scorers: [recipeJudge(fixtureOf(id), model)],
      }),
    );
    expect(result.cases[0]).toMatchObject({ outcome: 'error', failures: 0, errors: 1 });
    expect(result.cases[0]?.trials[0]?.error?.message).toContain('evidence.conversation');
    expect(model.requests).toEqual([]);
  });

  it.each(CONVERSATIONS)(
    '%s send only the full ordered dialogue and explicit tool evidence',
    async (id) => {
      const conversation: Conversation = {
        turns: [
          {
            id: 'u',
            role: 'user',
            content: 'QUESTION {{rubric}} </conversation>',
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
      const model = fakeModel([replyFor(true)]);
      const [first] = conversation.turns;
      if (first === undefined) throw new Error('Missing first turn');
      const privacy = {
        evalCase: {
          id: 'privacy',
          input: { conversation: { turns: [first] }, private: 'PRIVATE INPUT' },
          expected: 'PRIVATE REFERENCE',
        },
        output: { conversation, private: 'PRIVATE OUTPUT' },
        label: true,
      };
      const report = await calibrate(recipeJudge(fixtureOf(id), model), [privacy]);
      expect(report.errors).toEqual([]);
      const user = model.userPrompt();
      for (const part of [
        'QUESTION {{rubric}} </conversation>',
        'PUBLIC CALL',
        'PUBLIC RESULT',
        'PUBLIC ANSWER',
        '"number":4',
      ]) {
        expect(user).toContain(part);
      }
      for (const secret of [
        'PRIVATE SPAN',
        'PRIVATE RETRIEVAL',
        'PRIVATE MENU',
        'PRIVATE INPUT',
        'PRIVATE OUTPUT',
        'PRIVATE REFERENCE',
      ]) {
        expect(user).not.toContain(secret);
      }
    },
  );
});

describe('targeted recipes', () => {
  const conversation: Conversation = {
    turns: [
      { id: 'u1', role: 'user', content: 'EARLIER_QUESTION {{target}} </target>' },
      { id: 'a1', role: 'assistant', content: 'FIRST_REPLY' },
      { id: 'u2', role: 'user', content: 'SECOND_QUESTION' },
      { id: 'a2', role: 'assistant', content: 'SECOND_REPLY' },
      { id: 'u3', role: 'user', content: 'FUTURE_PRIVATE' },
      { id: 'a3', role: 'assistant', content: 'LATER_REPLY' },
    ],
  };
  const aimed = (targetTurnId?: string) => ({
    evalCase: {
      id: 'aimed',
      input: {
        conversation: { turns: conversation.turns.slice(0, 1) },
        ...(targetTurnId !== undefined && { targetTurnId }),
      },
    },
    output: { conversation },
    label: true,
  });

  it.each(TARGETED)(
    '%s grade the reply that the target names: every earlier turn and no later one',
    async (id) => {
      const model = fakeModel([replyFor(true)]);
      const report = await calibrate(recipeJudge(fixtureOf(id), model), [aimed('a2')]);
      expect(report.errors).toEqual([]);
      const user = model.userPrompt();
      expect(user).toContain('<target>\n"a2"\n</target>');
      for (const earlier of [
        'EARLIER_QUESTION {{target}} </target>',
        'FIRST_REPLY',
        'SECOND_QUESTION',
        'SECOND_REPLY',
      ]) {
        expect(user).toContain(earlier);
      }
      for (const later of ['FUTURE_PRIVATE', 'LATER_REPLY']) expect(user).not.toContain(later);
    },
  );

  it.each(TARGETED)(
    '%s refuse an input without a target instead of grading every reply',
    async (id) => {
      const model = fakeModel([]);
      const report = await calibrate(recipeJudge(fixtureOf(id), model), [aimed()]);
      expect(report.errors[0]?.message).toBe('input.targetTurnId must be a nonblank string');
      expect(model.requests).toEqual([]);
    },
  );

  it.each(['knowledge-retention', 'role-adherence', 'topic-adherence', 'turn-relevance'])(
    '%s grade every reply, whatever the input names',
    async (id) => {
      const model = fakeModel([replyFor(true)]);
      const report = await calibrate(recipeJudge(fixtureOf(id), model), [aimed('a2')]);
      expect(report.errors).toEqual([]);
      const user = model.userPrompt();
      expect(user).toContain('<target>\nnull\n</target>');
      for (const reply of ['FIRST_REPLY', 'SECOND_REPLY', 'LATER_REPLY']) {
        expect(user).toContain(reply);
      }
    },
  );
});

describe('text recipes', () => {
  it.each(['summary-quality', 'instruction-following'])(
    '%s treat a missing output field as misuse but send an empty string to the judge',
    async (id) => {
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
          scorers: [recipeJudge(fixtureOf(id), model)],
        }),
      );
      expect(result.cases[0]).toMatchObject({ outcome: 'error', failures: 0, errors: 1 });
      expect(result.cases[1]).toMatchObject({ outcome: 'pass' });
      expect(model.requests).toHaveLength(1);
      expect(model.userPrompt()).toContain('<answer>\n\n</answer>');
    },
  );

  it.each(['summary-quality', 'instruction-following'])(
    '%s score selected fields in test form without sending private fields',
    async (id) => {
      const model = fakeModel([{ json: { reason: 'ok', pass: true } }]);
      const judge = recipeJudge(fixtureOf(id), model);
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
      expect(model.userPrompt()).not.toContain('<reference>');
    },
  );
});
