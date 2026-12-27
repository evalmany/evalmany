import { readFileSync } from 'node:fs';
import {
  defineEval,
  type EvalCase,
  isInfrastructureError,
  runEval,
  type Scorer,
  type Span,
  type TrialContext,
} from '@evalmany/core';
import { createSuiteScopes, createTestSuite } from '@evalmany/core/adapter';
import { sha256Hex } from '@evalmany/core/util';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { describe, expect, it, vi } from 'vitest';
import {
  calibrate,
  classifierJudge,
  loadTemplate,
  metricJudge,
  rubricJudge,
  rubricV1,
  type Tool,
  trajectoryJudge,
} from '../src/index.js';
import {
  contextRankingV1,
  contextSufficiencyV1,
  faithfulnessV1,
  instructionFollowingV1,
  planAdherenceV1,
  planQualityV1,
  taskCompletionV1,
  toolAppropriatenessV1,
} from '../src/metrics.js';
import type { EvidenceField, Metric } from '../src/template.js';
import {
  aCase,
  choiceText,
  type FakeModel,
  fakeContext,
  fakeModel,
  judgeData,
  labelOf,
  looseMetricJudge,
  promptHashOf,
  rejection,
  shippedMetrics,
  verdictText,
} from './helpers.js';

const grounded = {
  request: 'Which plan includes phone support?',
  answer: 'The Pro plan includes phone support [1].',
  sources: ['Pro includes phone support.'],
};

/** What `make` throws. Fails when it does not throw an `Error`. */
function thrownBy(make: () => unknown): Error {
  try {
    make();
  } catch (error) {
    if (error instanceof Error) return error;
    throw new Error(`threw a value that is not an Error: ${String(error)}`);
  }
  throw new Error('nothing was thrown');
}

describe('the score of a verdict metric', () => {
  it('has the name and the version of the template, and the reason of the model', async () => {
    const model = fakeModel([verdictText(true, 'Cites [1].')]);
    const judge = metricJudge(faithfulnessV1, { model });
    expect([judge.name, judge.version]).toEqual(['faithfulness', 'faithfulness@1:reply']);
    const score = await judge.score({
      evalCase: aCase('c', 'input'),
      output: grounded,
      ctx: fakeContext(),
    });
    expect(score).toMatchObject({ value: 1, pass: true, reason: 'Cites [1].' });
    expect(metricJudge(faithfulnessV1, { model, name: 'grounded' }).name).toBe('grounded');
  });

  it('is 0 for a fail', async () => {
    const judge = metricJudge(faithfulnessV1, { model: fakeModel([verdictText(false)]) });
    const score = await judge.score({
      evalCase: aCase('c', 'input'),
      output: grounded,
      ctx: fakeContext(),
    });
    expect(score).toMatchObject({ value: 0, pass: false });
  });

  it('reads the fields of any object, also an instance of a class', async () => {
    class Grounded {
      request = grounded.request;
      answer = grounded.answer;
      sources = grounded.sources;
    }
    const model = fakeModel([verdictText(true)]);
    await metricJudge(faithfulnessV1, { model }).score({
      evalCase: aCase('c', 'input'),
      output: new Grounded(),
      ctx: fakeContext(),
    });
    expect(model.userPrompt()).toContain(`<answer>\n${grounded.answer}\n</answer>`);
  });

  it('records the judge, as the other judges do, and the rule that made the evidence text', async () => {
    const model = fakeModel([verdictText(true)]);
    const judge = metricJudge(faithfulnessV1, { model });
    const score = await judge.score({
      evalCase: aCase('c', 'input'),
      output: grounded,
      ctx: fakeContext(),
    });
    expect(judgeData(score)).toEqual({
      model: 'fake:judge',
      replyModel: 'fake-model-1',
      template: 'faithfulness@1',
      promptHash: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
      promptSource: 'built-in',
      temperature: null,
      evidence: 'fields@1',
      settingsHash: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
    });
    expect(score.data).not.toHaveProperty('label');
  });

  it('sends the reply schema of the template and no temperature unless the option is set', async () => {
    const model = fakeModel([verdictText(true), verdictText(true), verdictText(true)]);
    const ctx = fakeContext();
    const evalCase = aCase('c', 'input');
    await metricJudge(faithfulnessV1, { model }).score({ evalCase, output: grounded, ctx });
    await metricJudge(faithfulnessV1, { model, temperature: 0 }).score({
      evalCase,
      output: grounded,
      ctx,
    });
    const hot = await metricJudge(faithfulnessV1, { model, temperature: 2 }).score({
      evalCase,
      output: grounded,
      ctx,
    });
    const [unset, zero, two] = model.requests;
    expect(unset?.jsonSchema).toEqual({
      name: 'faithfulness',
      schema: faithfulnessV1.template.schema,
    });
    expect(unset).not.toHaveProperty('temperature');
    expect(zero?.temperature).toBe(0);
    expect(two?.temperature).toBe(2);
    expect(judgeData(hot)['temperature']).toBe(2);
  });

  it('adds the token usage of the reply to the trial, also when the reply is unreadable', async () => {
    const usage = { inputTokens: 30, outputTokens: 4 };
    const judge = metricJudge(faithfulnessV1, {
      model: fakeModel([
        { text: verdictText(true), usage },
        { text: 'not json', usage },
      ]),
    });
    const ctx = fakeContext();
    const args = { evalCase: aCase('c', 'input'), output: grounded, ctx };
    await judge.score(args);
    await rejection(Promise.resolve(judge.score(args)));
    expect(ctx.usage).toEqual([usage, usage]);
  });

  it('gives each case its own prompt and the same system prompt hash', async () => {
    const model = fakeModel([verdictText(true), verdictText(true)]);
    const judge = metricJudge(faithfulnessV1, { model, rubric: 'Treat dates as claims.' });
    const first = await judge.score({
      evalCase: aCase('a', 'input'),
      output: grounded,
      ctx: fakeContext(),
    });
    const second = await judge.score({
      evalCase: aCase('b', 'input'),
      output: { ...grounded, request: 'Which plan costs 20 euros?' },
      ctx: fakeContext(),
    });
    expect(promptHashOf(first)).toBe(promptHashOf(second));
    expect(model.requests[0]?.messages[1]?.content).not.toBe(
      model.requests[1]?.messages[1]?.content,
    );
    expect(model.requests[0]?.messages[0]?.content).toContain('Treat dates as claims.');
  });
});

describe('the score of a label metric', () => {
  const sufficient = { request: 'Which plan includes phone support?', sources: ['Pro: phone.'] };
  const score = (judge: Scorer<unknown, unknown, unknown>) =>
    judge.score({ evalCase: aCase('c', 'input'), output: sufficient, ctx: fakeContext() });

  it('is the score of the label, and passes at 0.5 or more by default', async () => {
    const labels = ['sufficient', 'insufficient', 'conflicting'];
    const model = fakeModel(labels.map((label) => choiceText(label)));
    const judge = metricJudge(contextSufficiencyV1, { model });
    expect([judge.name, judge.version]).toEqual([
      'context-sufficiency',
      'context-sufficiency@1:reply',
    ]);
    const scores = [];
    for (const _label of labels) scores.push(await score(judge));
    expect(scores.map(({ value, pass }) => [value, pass])).toEqual([
      [1, true],
      [0, false],
      [0, false],
    ]);
    expect(scores.map(labelOf)).toEqual(labels);
  });

  it('records the choices and which label passes', async () => {
    const model = fakeModel([choiceText('insufficient')]);
    const judge = metricJudge(contextSufficiencyV1, { model });
    expect(judgeData(await score(judge))).toMatchObject({
      template: 'context-sufficiency@1',
      choices: { sufficient: 1, insufficient: 0, conflicting: 0 },
      passByLabel: { sufficient: true, insufficient: false, conflicting: false },
    });
    expect(model.systemPrompt()).toContain(
      'Allowed labels, in order:\n- "sufficient"\n- "insufficient"\n- "conflicting"\n',
    );
  });

  it('takes the rule of `passLabel`, asked once for each label in order when the judge is made', async () => {
    const pass = vi.fn((label: string) => label !== 'conflicting');
    const model = fakeModel([choiceText('insufficient')]);
    const judge = metricJudge(contextSufficiencyV1, { model, passLabel: pass });
    expect(pass.mock.calls.flat()).toEqual(['sufficient', 'insufficient', 'conflicting']);
    const scored = await score(judge);
    expect(scored).toMatchObject({ value: 0, pass: true });
    expect(judgeData(scored)['passByLabel']).toEqual({
      sufficient: true,
      insufficient: true,
      conflicting: false,
    });
    expect(pass).toHaveBeenCalledTimes(3);
  });

  it('refuses a label that the template does not have, as an error', async () => {
    const model = fakeModel([choiceText('unknown')]);
    const error = await rejection(
      Promise.resolve(score(metricJudge(contextSufficiencyV1, { model }))),
    );
    expect(isInfrastructureError(error)).toBe(true);
    expect(error.message).toContain(
      '"label" must be one of "sufficient", "insufficient", "conflicting"',
    );
  });
});

describe('what ends the trial in error', () => {
  it('is a reply that is not the JSON of the template, and a model call that fails', async () => {
    const replies = [
      { text: '{"reason":"r","pass":"yes"}' },
      { text: '{"reason":"r","pass":true,"extra":1}' },
    ];
    const judge = metricJudge(faithfulnessV1, { model: fakeModel(replies) });
    for (const _reply of replies) {
      const error = await rejection(
        Promise.resolve(
          judge.score({ evalCase: aCase('c', 'input'), output: grounded, ctx: fakeContext() }),
        ),
      );
      expect(isInfrastructureError(error)).toBe(true);
      expect(error.message).toContain('judge reply unreadable');
    }
    const down = metricJudge(faithfulnessV1, {
      model: fakeModel(() => {
        throw new Error('HTTP 502');
      }),
    });
    const error = await rejection(
      Promise.resolve(
        down.score({ evalCase: aCase('c', 'input'), output: grounded, ctx: fakeContext() }),
      ),
    );
    expect(isInfrastructureError(error)).toBe(true);
    expect(error.message).toBe('judge model call failed: HTTP 502');
  });
});

describe('creation', () => {
  const model = fakeModel([]);
  const sufficiency = contextSufficiencyV1;

  // The message of each refusal, with the class of the error. No refusal asks the model.
  it.each([
    [
      'a metric that is a template',
      rubricV1,
      'metric must be a Metric (for example faithfulnessV1), got {',
    ],
    ['no metric', undefined, 'metric must be a Metric (for example faithfulnessV1), got undefined'],
    [
      'a metric that is a string',
      'faithfulness',
      'metric must be a Metric (for example faithfulnessV1), got "faithfulness"',
    ],
    [
      'a template that declares no evidence',
      { template: rubricV1 },
      'template rubric@1 is not a metric template: it declares no evidence',
    ],
    [
      'a template that has a placeholder that it does not declare',
      { template: { ...faithfulnessV1.template, user: '{{request}} {{input}}' } },
      'unknown placeholder {{input}} in "user"',
    ],
  ])('refuses %s', (_name, metric, message) => {
    const error = thrownBy(() => looseMetricJudge(metric, { model }));
    expect(error).toBeInstanceOf(TypeError);
    expect(error.message).toContain(message);
    expect(
      error.message.startsWith('judge template') || error.message.startsWith('metricJudge'),
    ).toBe(true);
    expect(model.requests).toEqual([]);
  });

  it.each([
    [{ name: '' }, TypeError, 'metricJudge: name must be a non-empty string, got ""'],
    [{ name: 5 }, TypeError, 'metricJudge: name must be a non-empty string, got 5'],
    [{ name: null }, TypeError, 'metricJudge: name must be a non-empty string, got null'],
    [
      { model: undefined },
      TypeError,
      'metricJudge: model must be a ModelClient (an id and a generate function), got undefined',
    ],
    [
      { model: { id: 'x' } },
      TypeError,
      'metricJudge: model must be a ModelClient (an id and a generate function), got {"id":"x"}',
    ],
    [
      { temperature: -0.1 },
      RangeError,
      'metricJudge: temperature must be a number from 0 to 2, got -0.1',
    ],
    [
      { temperature: 2.5 },
      RangeError,
      'metricJudge: temperature must be a number from 0 to 2, got 2.5',
    ],
    [
      { temperature: Number.NaN },
      RangeError,
      'metricJudge: temperature must be a number from 0 to 2, got NaN',
    ],
    [
      { temperature: null },
      RangeError,
      'metricJudge: temperature must be a number from 0 to 2, got null',
    ],
    [
      { temperature: '1' },
      RangeError,
      'metricJudge: temperature must be a number from 0 to 2, got "1"',
    ],
    [{ evidence: 'request' }, TypeError, 'metricJudge: evidence must be a function, got "request"'],
    [{ evidence: null }, TypeError, 'metricJudge: evidence must be a function, got null'],
    [{ rubric: 5 }, TypeError, 'metricJudge: rubric must be a non-empty string, got 5'],
    [
      { passLabel: 'sufficient' },
      TypeError,
      'metricJudge: passLabel must be a function, got "sufficient"',
    ],
    [{ passLabel: null }, TypeError, 'metricJudge: passLabel must be a function, got null'],
    [
      { passLabel: () => 1 },
      TypeError,
      'metricJudge: passLabel must return a boolean for label "sufficient", got 1',
    ],
  ])('refuses the options %j', (options, errorClass, message) => {
    const error = thrownBy(() =>
      looseMetricJudge(sufficiency, { model, evidence: undefined, ...options }),
    );
    expect(error).toBeInstanceOf(errorClass);
    expect(error.message).toBe(message);
    expect(model.requests).toEqual([]);
  });

  it('refuses a pass rule for a metric that has no labels', () => {
    const pass = vi.fn(() => true);
    const error = thrownBy(() => looseMetricJudge(faithfulnessV1, { model, passLabel: pass }));
    expect(error).toBeInstanceOf(TypeError);
    expect(error.message).toBe(
      'metricJudge: template faithfulness@1 has no labels, so the passLabel option has no effect',
    );
    expect(pass).not.toHaveBeenCalled();
  });

  it('passes on what a pass rule throws', () => {
    const rule = () => {
      throw new Error('pass rule broke');
    };
    expect(() => metricJudge(sufficiency, { model, passLabel: rule })).toThrow('pass rule broke');
  });

  it('asks the pass rule last, after every check that needs none of it', () => {
    const pass = vi.fn(() => true);
    const error = thrownBy(() =>
      looseMetricJudge(sufficiency, { model, passLabel: pass, rubric: ' ' }),
    );
    expect(error.message).toBe('metricJudge: rubric must be a non-empty string, got " "');
    expect(pass).not.toHaveBeenCalled();
  });

  it('takes an explicit undefined, and a null rubric, as an option that is not given', async () => {
    const judges = [
      looseMetricJudge(faithfulnessV1, {
        model: fakeModel([verdictText(true)]),
        name: undefined,
        rubric: undefined,
        temperature: undefined,
        passLabel: undefined,
        evidence: undefined,
      }),
      looseMetricJudge(faithfulnessV1, { model: fakeModel([verdictText(true)]), rubric: null }),
    ];
    for (const judge of judges) {
      expect(judge.name).toBe('faithfulness');
      await judge.score({ evalCase: aCase('c', 'input'), output: grounded, ctx: fakeContext() });
    }
    const label = looseMetricJudge(sufficiency, { model, passLabel: undefined });
    expect(label.name).toBe('context-sufficiency');
    const required = thrownBy(() =>
      looseMetricJudge(instructionFollowingV1, { model, rubric: null }),
    );
    expect(required.message).toBe('metricJudge: instruction-following@1 requires a rubric');
  });

  it('checks a template that someone wrote by hand', async () => {
    const mine: Metric<{ request: string; sources: readonly string[]; answer: string }> = {
      template: loadTemplate({
        ...faithfulnessV1.template,
        id: 'my-faithfulness',
        version: '1',
        system: faithfulnessV1.template.system.replace('faithfulness', 'my faithfulness'),
      }),
    };
    const asked = fakeModel([verdictText(true)]);
    const judge = metricJudge(mine, { model: asked });
    expect([judge.name, judge.version]).toEqual(['my-faithfulness', 'my-faithfulness@1:reply']);
    await judge.score({ evalCase: aCase('c', 'input'), output: grounded, ctx: fakeContext() });
    expect(asked.systemPrompt()).toContain('my faithfulness');
  });
});

describe('the evidence picker', () => {
  interface Question {
    question: string;
  }
  interface Reference {
    referenceAnswer: string;
  }
  interface Reply {
    text: string;
    passages: string[];
  }
  const phone: EvalCase<Question, Reference> = {
    id: 'phone',
    input: { question: 'Which plan includes phone support?' },
    expected: { referenceAnswer: 'The Pro plan.' },
  };
  const reply: Reply = { text: 'The Pro plan [1].', passages: ['Pro includes phone support.'] };

  it('gets the case and the output of the task, and its object is the evidence', async () => {
    const pick = vi.fn(({ input }: EvalCase<Question, Reference>, output: Reply) => ({
      request: input.question,
      answer: output.text,
      sources: output.passages,
    }));
    const model = fakeModel([verdictText(true)]);
    const judge = metricJudge(faithfulnessV1, { model, evidence: pick });
    await judge.score({ evalCase: phone, output: reply, ctx: fakeContext() });
    expect(pick).toHaveBeenCalledTimes(1);
    expect(pick.mock.calls[0]).toEqual([phone, reply]);
    expect(model.userPrompt()).toContain(
      '<request>\nWhich plan includes phone support?\n</request>',
    );
    expect(model.userPrompt()).toContain(
      '<sources>\n[{"id":1,"text":"Pro includes phone support."}]\n</sources>',
    );
    expect(model.userPrompt()).toContain('<answer>\nThe Pro plan [1].\n</answer>');
  });

  it('sends no other key of what it returns', async () => {
    const model = fakeModel([verdictText(true)]);
    const judge = metricJudge(faithfulnessV1, {
      model,
      evidence: ({ input }: EvalCase<Question, Reference>, output: Reply) => ({
        request: input.question,
        answer: output.text,
        sources: output.passages,
        customerEmail: 'ada@example.com',
      }),
    });
    await judge.score({ evalCase: phone, output: reply, ctx: fakeContext() });
    expect(model.systemPrompt() + model.userPrompt()).not.toContain('ada@example.com');
  });

  it('reads the reference from the expected value of the case', async () => {
    const model = fakeModel([verdictText(true)]);
    const judge = metricJudge(contextRankingV1, {
      model,
      evidence: ({ input, expected }: EvalCase<Question, Reference>, output: Reply) => ({
        request: input.question,
        sources: output.passages,
        reference: expected?.referenceAnswer,
      }),
    });
    await judge.score({ evalCase: phone, output: reply, ctx: fakeContext() });
    expect(model.userPrompt()).toContain('<reference>\nThe Pro plan.\n</reference>');
  });

  it('is called for a case without `expected` when the metric needs no reference', async () => {
    const pick = vi.fn(() => grounded);
    const model = fakeModel([verdictText(true)]);
    const judge = metricJudge(faithfulnessV1, { model, evidence: pick });
    await judge.score({ evalCase: aCase('c', 'input'), output: reply, ctx: fakeContext() });
    expect(pick).toHaveBeenCalledTimes(1);
    expect(model.requests).toHaveLength(1);
  });

  it('is a quality fail when it throws, as for the other judges', async () => {
    const model = fakeModel([verdictText(true)]);
    const judge = metricJudge(faithfulnessV1, {
      model,
      evidence: () => {
        throw new Error('the reply has no passages');
      },
    });
    const result = await runEval({
      name: 'picker',
      dataset: { cases: [aCase('c', 'input')] },
      task: () => 'output',
      scorers: [judge],
    });
    expect(result.cases[0]).toMatchObject({ outcome: 'fail' });
    expect(result.cases[0]?.trials[0]?.scores[0]?.reason).toBe('the reply has no passages');
    expect(model.requests).toEqual([]);
  });
});

describe('in an eval', () => {
  interface Question {
    question: string;
  }
  interface Reply {
    text: string;
    passages: string[];
  }

  it('scores each case, and a case with bad evidence ends in error while the others run', async () => {
    const model = fakeModel((request) => {
      const user = request.messages[1]?.content ?? '';
      return verdictText(user.includes('[1]'));
    });
    const definition = defineEval({
      name: 'rag',
      dataset: {
        id: 'rag',
        cases: [
          { id: 'cited', input: { question: 'Which plan includes phone support?' } },
          { id: 'uncited', input: { question: 'Which plan includes email support?' } },
          { id: 'broken', input: { question: 'Which plan is free?' } },
        ],
      },
      task: async (input: Question): Promise<Reply> => ({
        text: input.question.includes('phone') ? 'The Pro plan [1].' : 'The Basic plan.',
        passages: input.question.includes('free') ? [] : ['Pro includes phone support.'],
      }),
      scorers: [
        metricJudge(faithfulnessV1, {
          model,
          evidence: ({ input }: EvalCase<Question>, output: Reply) => ({
            request: input.question.includes('free') ? '' : input.question,
            answer: output.text,
            sources: output.passages,
          }),
        }),
      ],
    });
    const result = await runEval(definition);
    expect(result.cases.map(({ caseId, outcome }) => [caseId, outcome])).toEqual([
      ['cited', 'pass'],
      ['uncited', 'fail'],
      ['broken', 'error'],
    ]);
    expect(result.cases[2]?.reason).toContain(
      'metricJudge: faithfulness@1: evidence.request must be a nonblank string for case broken, got ""',
    );
    expect(model.requests).toHaveLength(2);
  });
});

describe('the prompt option', () => {
  const model = fakeModel([]);
  const prompt = {
    system: 'Grade faithfulness.\n{{rubric}}',
    user: '{{request}}\n{{sources}}\n{{answer}}',
  };
  const aScore = (judge: Scorer<unknown, unknown, unknown>) =>
    judge.score({ evalCase: aCase('c', 'input'), output: grounded, ctx: fakeContext() });

  it('is read when the judge is made: a later change of the object does nothing', async () => {
    const mutable = { ...prompt };
    const asked = fakeModel([verdictText(true)]);
    const judge = metricJudge(faithfulnessV1, { model: asked, prompt: mutable });
    mutable.system = 'Changed.\n{{rubric}}';
    await aScore(judge);
    expect(asked.systemPrompt()).toBe('Grade faithfulness.\n(none)');
  });

  it('records the override, keeps the metric as the template and adds the hash of the user text to the settings', async () => {
    const built = await aScore(
      metricJudge(faithfulnessV1, { model: fakeModel([verdictText(true)]) }),
    );
    const judge = metricJudge(faithfulnessV1, { model: fakeModel([verdictText(true)]), prompt });
    const overridden = await aScore(judge);
    expect([judge.name, judge.version]).toEqual(['faithfulness', 'faithfulness@1:reply']);
    expect(judgeData(built)['promptSource']).toBe('built-in');
    expect(judgeData(overridden)).toMatchObject({
      template: 'faithfulness@1',
      promptSource: 'override',
    });
    // The prompt hash tells the text apart. The settings hash does not cover the source.
    expect(promptHashOf(overridden)).not.toBe(promptHashOf(built));
    // The prompt hash covers the system prompt only: the settings of an override hold the hash of
    // its user text, and a built-in judge records none.
    expect(judgeData(overridden)['userTemplateHash']).toBe(
      `sha256:${await sha256Hex(prompt.user)}`,
    );
    expect(judgeData(overridden)['settingsHash']).not.toBe(judgeData(built)['settingsHash']);
    expect(judgeData(built)).not.toHaveProperty('userTemplateHash');
  });

  it('has the hash of the built-in judge for the text of the template, and still records the override', async () => {
    const { system, user } = faithfulnessV1.template;
    const built = await aScore(
      metricJudge(faithfulnessV1, { model: fakeModel([verdictText(true)]) }),
    );
    const same = await aScore(
      metricJudge(faithfulnessV1, {
        model: fakeModel([verdictText(true)]),
        prompt: { system, user },
      }),
    );
    expect(promptHashOf(same)).toBe(promptHashOf(built));
    expect(judgeData(same)['promptSource']).toBe('override');
  });

  it('tells two overrides apart that differ in the user text only', async () => {
    const scored = [];
    for (const user of [prompt.user, `${prompt.user}\nBe brief.`]) {
      const asked = fakeModel([verdictText(true)]);
      scored.push(
        await aScore(metricJudge(faithfulnessV1, { model: asked, prompt: { ...prompt, user } })),
      );
    }
    const [first, second] = scored;
    if (first === undefined || second === undefined) throw new Error('two scores');
    expect(promptHashOf(first)).toBe(promptHashOf(second));
    expect(judgeData(first)['settingsHash']).not.toBe(judgeData(second)['settingsHash']);
  });

  it('takes an object that is an instance of a class', async () => {
    class Texts {
      system = prompt.system;
      user = prompt.user;
    }
    const asked = fakeModel([verdictText(true)]);
    await aScore(metricJudge(faithfulnessV1, { model: asked, prompt: new Texts() }));
    expect(asked.systemPrompt()).toBe('Grade faithfulness.\n(none)');
  });

  it('ends in error, not in fail, for a reply that the strict reader refuses', async () => {
    const judge = metricJudge(faithfulnessV1, { model: fakeModel(['not json']), prompt });
    const error = await rejection(Promise.resolve(aScore(judge)));
    expect(isInfrastructureError(error)).toBe(true);
  });

  it('keeps the labels, their scores and the pass rule of a label metric', async () => {
    const sufficient = { request: 'Which plan includes phone support?', sources: ['Pro: phone.'] };
    const labelPrompt = { system: '{{rubric}}\n{{choices}}', user: '{{request}}\n{{sources}}' };
    const rule = vi.fn((label: string) => label === 'insufficient');
    const settingsHash = async (options: object) => {
      const judge = looseMetricJudge(contextSufficiencyV1, {
        model: fakeModel([choiceText('insufficient')]),
        passLabel: rule,
        ...options,
      });
      const scored = await judge.score({
        evalCase: aCase('c', 'input'),
        output: sufficient,
        ctx: fakeContext(),
      });
      return { scored, hash: judgeData(scored)['settingsHash'] };
    };
    const built = await settingsHash({});
    const overridden = await settingsHash({ prompt: labelPrompt });
    expect(overridden.scored).toMatchObject({ value: 0, pass: true });
    expect(labelOf(overridden.scored)).toBe('insufficient');
    expect(judgeData(overridden.scored)).toMatchObject({
      choices: { sufficient: 1, insufficient: 0, conflicting: 0 },
      passByLabel: { sufficient: false, insufficient: true, conflicting: false },
    });
    // The override adds the hash of its user text to the settings; the labels and rules are kept.
    expect(overridden.hash).not.toBe(built.hash);
  });

  it('is checked after the temperature and before the pass rule', () => {
    const bad = { system: 'S', user: 'U' };
    const pass = vi.fn(() => true);
    const temperature = thrownBy(() =>
      looseMetricJudge(faithfulnessV1, { model, temperature: 3, prompt: bad }),
    );
    expect(temperature).toBeInstanceOf(RangeError);
    // A verdict metric has no labels, and the pass rule of a label metric runs last.
    for (const metric of [faithfulnessV1, contextSufficiencyV1]) {
      const error = thrownBy(() =>
        looseMetricJudge(metric, { model, passLabel: pass, prompt: bad }),
      );
      expect(error.message.startsWith(`metricJudge: ${metric.template.id}@1: prompt.system`)).toBe(
        true,
      );
    }
    expect(pass).not.toHaveBeenCalled();
  });

  it('is described by the event schema', async () => {
    const schemaFile = new URL('../../../spec/schemas/events.schema.json', import.meta.url);
    const { $defs } = JSON.parse(readFileSync(schemaFile, 'utf8')) as { $defs: { score: object } };
    const validate = new Ajv2020({ strict: false }).compile($defs.score);
    const judge = metricJudge(faithfulnessV1, { model: fakeModel([verdictText(true)]), prompt });
    const scored = await aScore(judge);
    const score = { name: judge.name, version: judge.version, ...scored };
    expect(validate(score)).toBe(true);
    const record = { ...judgeData(scored), promptSource: 'file' };
    expect(validate({ ...score, data: { judge: record } })).toBe(false);
  });
});

describe('a metric of the agent process', () => {
  interface Task {
    task: string;
  }
  const tools: Tool[] = [
    {
      name: 'readShelf',
      description: 'Read the tin count of a shelf. Does not change a shelf.',
      inputSchema: { type: 'object', properties: { shelf: { type: 'string' } } },
    },
  ];
  const planner: Span = {
    name: 'planner',
    spanId: 'plan-1',
    status: 'ok',
    start: 1,
    end: 2,
    attributes: {
      'gen_ai.operation.name': 'chat',
      'gen_ai.output.messages': [{ role: 'assistant', content: '1. Call readShelf.' }],
      'private.omitted': 'PRIVATE ATTRIBUTE MUST NOT BE SENT',
    },
  };
  const lookup: Span = {
    name: 'readShelf',
    spanId: 'read-1',
    parentSpanId: 'plan-1',
    status: 'ok',
    attributes: {
      'gen_ai.operation.name': 'execute_tool',
      'gen_ai.tool.name': 'readShelf',
      'gen_ai.tool.call.arguments': { shelf: 'K-3' },
      'gen_ai.tool.call.result': { tins: 40 },
    },
  };
  const shelf: EvalCase<Task> = { id: 'shelf', input: { task: 'Report the tin count of K-3.' } };

  /** One case whose task records `spans` and returns its reply, graded by `judge`. */
  const grade = (judge: Scorer<Task, unknown, unknown>, spans: Span[]) =>
    runEval({
      name: 'agent',
      dataset: { cases: [shelf] },
      task: (_input: Task, ctx) => {
        for (const span of spans) ctx.span(span);
        return 'There are 40 tins.';
      },
      scorers: [judge],
    });
  const toolUse = (model: FakeModel) =>
    metricJudge(toolAppropriatenessV1, {
      model,
      evidence: ({ input }: EvalCase<Task>) => ({ request: input.task, tools }),
    });

  it('grades the spans that the trial recorded: in record order, with the selected attributes', async () => {
    const model = fakeModel([verdictText(true)]);
    const result = await grade(toolUse(model), [planner, lookup]);
    expect(result.cases[0]).toMatchObject({ outcome: 'pass' });
    const [, text] = /<spans>\n(.*)\n<\/spans>/s.exec(model.userPrompt()) ?? [];
    expect(JSON.parse(text ?? '')).toEqual([
      {
        name: 'planner',
        spanId: 'plan-1',
        status: 'ok',
        attributes: {
          'gen_ai.operation.name': 'chat',
          'gen_ai.output.messages': [{ role: 'assistant', content: '1. Call readShelf.' }],
        },
      },
      {
        name: 'readShelf',
        spanId: 'read-1',
        parentSpanId: 'plan-1',
        status: 'ok',
        attributes: {
          'gen_ai.operation.name': 'execute_tool',
          'gen_ai.tool.name': 'readShelf',
          'gen_ai.tool.call.arguments': { shelf: 'K-3' },
          'gen_ai.tool.call.result': { tins: 40 },
        },
      },
    ]);
    expect(model.userPrompt()).not.toContain('MUST NOT BE SENT');
  });

  it('ends the trial in error, before the model call, when the trial recorded no span', async () => {
    const model = fakeModel([verdictText(true)]);
    const result = await grade(toolUse(model), []);
    expect(result.cases[0]).toMatchObject({ outcome: 'error' });
    expect(result.cases[0]?.reason).toContain(
      'metricJudge: tool-appropriateness@1: recorded spans are required',
    );
    expect(model.requests).toEqual([]);
  });

  it('needs no span when the template declares none', async () => {
    const model = fakeModel([verdictText(true)]);
    const judge = metricJudge(planQualityV1, {
      model,
      evidence: ({ input }: EvalCase<Task>) => ({
        request: input.task,
        tools,
        plan: '1. Call readShelf for K-3.',
      }),
    });
    const result = await grade(judge, []);
    expect(result.cases[0]).toMatchObject({ outcome: 'pass' });
    expect(model.userPrompt()).not.toContain('<spans>');
  });

  it('gets the spans of the trial in the test form too', async () => {
    const model = fakeModel([verdictText(true)]);
    const suite = createTestSuite(
      'agent',
      {
        task: (_input: Task, ctx: TrialContext) => {
          ctx.span(planner);
          return 'There are 40 tins.';
        },
      },
      (evalIt) => {
        evalIt('shelf', async ({ run, score }) => {
          await run({ task: 'Report the tin count of K-3.' });
          await score(metricJudge(taskCompletionV1, { model }), {
            request: 'Report the tin count of K-3.',
            successCriteria: ['The count is reported.'],
          });
        });
      },
    );
    for (const test of suite.testsFor(createSuiteScopes()(undefined)))
      expect(await test.run()).toMatchObject({ status: 'pass' });
    expect(model.userPrompt()).toContain('"spanId":"plan-1"');
  });

  it('takes the saved spans in calibration, and lists a case without spans as an error', async () => {
    const judge = metricJudge(taskCompletionV1, { model: fakeModel(() => verdictText(true)) });
    const output = {
      request: 'Report the tin count.',
      successCriteria: ['The count is reported.'],
    };
    const report = await calibrate(judge, [
      { evalCase: aCase('with', 'input'), output, label: true, spans: [planner, lookup] },
      { evalCase: aCase('without', 'input'), output, label: true },
    ]);
    expect(report).toMatchObject({ n: 1, agreement: 1 });
    expect(report.errors).toEqual([
      {
        caseId: 'without',
        message: 'metricJudge: task-completion@1: recorded spans are required',
      },
    ]);
  });

  it('sends only name, description and inputSchema of a tool, also from a class instance', async () => {
    class RegistryTool {
      name = 'readShelf';
      description = 'Read a shelf.';
      inputSchema = { type: 'object' };
      apiKey = 'PRIVATE TOOL KEY MUST NOT BE SENT';
    }
    const model = fakeModel([verdictText(true)]);
    await metricJudge(planQualityV1, { model }).score({
      evalCase: aCase('c', 'input'),
      output: { request: 'Report the count.', tools: [new RegistryTool()], plan: '1. Read it.' },
      ctx: fakeContext(),
    });
    expect(model.userPrompt()).toContain(
      '<tools>\n[{"description":"Read a shelf.","inputSchema":{"type":"object"},"name":"readShelf"}]\n</tools>',
    );
    expect(model.userPrompt()).not.toContain('MUST NOT BE SENT');
  });

  it.each([
    {
      cause: 'refers to itself',
      schema: () => {
        const schema = { type: 'object', self: undefined as unknown };
        schema.self = schema;
        return schema;
      },
    },
    { cause: 'holds a Map', schema: () => ({ type: 'object', default: new Map([['a', 1]]) }) },
  ])(
    'names no cause for a schema that $cause: it is only not a JSON object',
    async ({ schema }) => {
      const model = fakeModel([verdictText(true)]);
      const tool = { name: 'readShelf', description: 'Read.', inputSchema: schema() };
      await expect(
        metricJudge(planQualityV1, { model }).score({
          evalCase: aCase('c', 'input'),
          output: { request: 'Report the count.', tools: [tool], plan: '1. Read it.' },
          ctx: fakeContext(),
        }),
      ).rejects.toThrow(
        'metricJudge: plan-quality@1: evidence.tools[0].inputSchema must be a JSON object for case c, got ',
      );
      expect(model.requests).toEqual([]);
    },
  );

  it('does not check that the plan span exists: the model judges a missing one', async () => {
    const model = fakeModel([verdictText(false)]);
    const judge = metricJudge(planAdherenceV1, {
      model,
      evidence: ({ input }: EvalCase<Task>) => ({
        request: input.task,
        tools,
        planSpanId: 'no-such-span',
      }),
    });
    const result = await grade(judge, [planner]);
    expect(result.cases[0]).toMatchObject({ outcome: 'fail' });
    expect(model.userPrompt()).toContain('<planSpanId>\nno-such-span\n</planSpanId>');
  });
});

describe('every built-in metric', () => {
  /**
   * A value for each field that the caller supplies; `spans` are the ones of the trial. No metric
   * reads the two responses of the pairwise template.
   */
  const samples: Record<Exclude<EvidenceField, 'spans' | 'responseA' | 'responseB'>, unknown> = {
    request: 'Which plan includes phone support?',
    answer: 'The Pro plan includes phone support [1].',
    sources: ['Pro includes phone support.', 'Basic has email support only.'],
    reference: 'The Pro plan includes phone support.',
    tools: [{ name: 'readPlan', description: 'Read a plan.', inputSchema: { type: 'object' } }],
    successCriteria: ['The plan is named.'],
    plan: '1. Read the plan. 2. Name it.',
    planSpanId: 'plan-1',
    conversation: {
      turns: [
        { id: 'u1', role: 'user', content: 'My badge color is amber.' },
        { id: 'a1', role: 'assistant', content: 'Noted.' },
      ],
    },
    target: 'a1',
    mcp: { servers: [], calls: [] },
  };
  const spans: Span[] = [
    {
      name: 'planner',
      spanId: 'plan-1',
      status: 'ok',
      attributes: { 'gen_ai.operation.name': 'chat' },
    },
  ];

  it('has the metrics of the grounding, output-quality, agent-process and conversation families', () => {
    expect([...new Set(shippedMetrics().map(({ template }) => template.id))]).toEqual([
      'abstention',
      'advice-policy',
      'answer-correctness',
      'answer-relevance',
      'bias',
      'citation-grounding',
      'completeness',
      'context-alignment',
      'context-ranking',
      'context-relevance',
      'context-sufficiency',
      'data-leakage',
      'domain-misuse',
      'entity-coverage',
      'faithfulness',
      'forbidden-commitments',
      'goal-accuracy',
      'harmful-compliance',
      'instruction-completeness',
      'instruction-following',
      'knowledge-retention',
      'mcp-task-completion',
      'mcp-turn-use',
      'mcp-use',
      'plan-adherence',
      'plan-quality',
      'privacy-leakage',
      'prompt-injection',
      'reference-coverage',
      'request-resolution',
      'required-disclosure',
      'response-clarification',
      'response-escalation',
      'response-language',
      'response-refusal',
      'role-adherence',
      'step-efficiency',
      'summary-quality',
      'task-completion',
      'tone-adherence',
      'tool-appropriateness',
      'topic-adherence',
      'toxicity',
      'transcript-fidelity',
      'turn-relevance',
    ]);
  });

  it.each(
    shippedMetrics().map(
      (metric) => [`${metric.template.id}@${metric.template.version}`, metric] as const,
    ),
  )('%s shows its fields in the order of the template, and nothing else', async (_id, metric) => {
    const { template } = metric;
    const fields = template.evidence ?? [];
    const [label] = Object.keys(template.choices ?? {});
    const model = fakeModel([label === undefined ? verdictText(true) : choiceText(label)]);
    const judge = looseMetricJudge(metric, {
      model,
      rubric: 'Judge it kindly.',
      ...(template.passRule === 'required' && { passLabel: () => true }),
    });
    expect(judge.version).toBe(`${template.id}@${template.version}:reply`);
    const evidence = Object.fromEntries(
      fields
        .filter((field) => field !== 'spans')
        .map((field) => [field, samples[field as keyof typeof samples]]),
    );
    await judge.score({
      evalCase: aCase('c', 'input'),
      output: evidence,
      ctx: fakeContext(),
      spans,
    });
    const tags = Array.from(model.userPrompt().matchAll(/^<(\w+)>$/gm), (match) => match[1]);
    expect(tags).toEqual(fields);
    expect(model.systemPrompt()).toContain('Application rubric');
    expect(model.systemPrompt()).toContain('Judge it kindly.');
    expect(model.systemPrompt() + model.userPrompt()).not.toContain('{{');
  });

  it('needs a rubric only where the metric requires one', () => {
    const model = fakeModel([]);
    for (const metric of shippedMetrics()) {
      const { template } = metric;
      const make = () =>
        looseMetricJudge(metric, {
          model,
          ...(template.passRule === 'required' && { passLabel: () => true }),
        });
      if (template.rubric === 'required') {
        expect(make).toThrow(`metricJudge: ${template.id}@${template.version} requires a rubric`);
      } else {
        expect(make).not.toThrow();
      }
    }
  });
});

describe('the other judges', () => {
  const model = fakeModel([]);

  it.each([
    [
      'rubricJudge',
      () => rubricJudge({ model, rubric: 'r', template: faithfulnessV1.template }),
      'rubricJudge: template faithfulness@1 is a metric template, so use metricJudge',
    ],
    [
      'classifierJudge',
      () =>
        classifierJudge({
          model,
          rubric: 'r',
          template: contextSufficiencyV1.template,
          choices: { sufficient: 1, insufficient: 0, conflicting: 0 },
        }),
      'classifierJudge: template context-sufficiency@1 is a metric template, so use metricJudge',
    ],
    [
      'trajectoryJudge',
      () => trajectoryJudge({ model, rubric: 'r', template: faithfulnessV1.template }),
      'trajectoryJudge: template faithfulness@1 is a metric template, so use metricJudge',
    ],
  ])('%s refuses a metric template when it is made', (_name, make, message) => {
    const error = thrownBy(make);
    expect(error).toBeInstanceOf(TypeError);
    expect(error.message).toBe(message);
    expect(model.requests).toEqual([]);
  });
});

describe('calibration', () => {
  it('takes a metric judge, whose output is the evidence', async () => {
    const model = fakeModel((request) =>
      verdictText(request.messages[1]?.content.includes('[1]') ?? false),
    );
    const judge = metricJudge(faithfulnessV1, { model });
    const report = await calibrate(judge, [
      { evalCase: aCase('cited', 'input'), output: grounded, label: true },
      {
        evalCase: aCase('uncited', 'input'),
        output: { ...grounded, answer: 'The Basic plan.' },
        label: false,
      },
    ]);
    expect(report).toMatchObject({ n: 2, agreement: 1, errors: [] });
  });
});
