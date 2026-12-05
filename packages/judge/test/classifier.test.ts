import { isInfrastructureError } from '@trialkit/core';
import { describe, expect, it } from 'vitest';
import {
  classifierJudge,
  classifierV1,
  type JudgeTemplate,
  rubricJudge,
  rubricV1,
} from '../src/index.js';
import {
  aCase,
  choiceText,
  fakeContext,
  fakeModel,
  type Reply,
  rejection,
  verdictText,
} from './helpers.js';

const refund = aCase('refund', 'Can I get a refund?', 'Yes, within 30 days.');
const CHOICES = { polite: 1, neutral: 0.5, rude: 0 };

/** Scores one output with a classifier whose model gives one reply. */
async function classifierScore(reply: Reply) {
  const model = fakeModel([reply]);
  const judge = classifierJudge({ model, rubric: 'Rate the tone.', choices: CHOICES });
  return judge.score({ evalCase: refund, output: 'Yes.', ctx: fakeContext() });
}

describe('classifierJudge', () => {
  it('has the name, the template version and the label of the reply', async () => {
    const model = fakeModel([choiceText('polite', 'It thanks the customer.')]);
    const judge = classifierJudge({ model, rubric: 'Rate the tone.', choices: CHOICES });
    expect([judge.name, judge.version]).toEqual(['classifier', 'classifier@1:reply2']);
    const score = await judge.score({ evalCase: refund, output: 'Thank you!', ctx: fakeContext() });
    expect(score).toEqual({
      value: 1,
      pass: true,
      reason: 'It thanks the customer.',
      data: {
        judge: {
          model: 'fake:judge',
          replyModel: 'fake-model-1',
          template: 'classifier@1',
          promptHash: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
          promptSource: 'built-in',
          temperature: null,
          evidence: 'canonical-json',
          choices: CHOICES,
          passByLabel: { polite: true, neutral: true, rude: false },
          settingsHash: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
        },
        label: 'polite',
      },
    });
    expect(model.requests[0]?.jsonSchema).toEqual({
      name: 'classifier',
      schema: classifierV1.schema,
    });
  });

  it('shows the instructions and the labels, but not the scores, in the system prompt', async () => {
    const model = fakeModel([choiceText('rude')]);
    const judge = classifierJudge({ model, rubric: 'Rate the tone.', choices: CHOICES });
    await judge.score({ evalCase: refund, output: 'No.', ctx: fakeContext() });
    expect(model.systemPrompt()).toContain('Rate the tone.');
    // One label per line, as a JSON string (see spec/judge-templates/README.md).
    expect(model.systemPrompt()).toContain('- "polite"\n- "neutral"\n- "rude"');
    expect(model.systemPrompt()).not.toMatch(/\b0\.5\b/);
    expect(model.userPrompt()).toContain('No.');
    expect(model.systemPrompt() + model.userPrompt()).not.toMatch(/\{\{/);
  });

  it('writes a label as a JSON string, so that its exact text is clear', async () => {
    const model = fakeModel([choiceText('say "hi"')]);
    const choices = { 'say "hi"': 1, 'two\nlines': 0 };
    const judge = classifierJudge({ model, rubric: 'r', choices });
    const score = await judge.score({ evalCase: refund, output: 'x', ctx: fakeContext() });
    expect(model.systemPrompt()).toContain('- "say \\"hi\\""\n- "two\\nlines"');
    expect(score.data).toMatchObject({ label: 'say "hi"' });
  });

  it('scores a label with its score, and passes it when the score is at least 0.5', async () => {
    expect(await classifierScore(choiceText('polite'))).toMatchObject({ value: 1, pass: true });
    expect(await classifierScore(choiceText('neutral'))).toMatchObject({ value: 0.5, pass: true });
    expect(await classifierScore(choiceText('rude'))).toMatchObject({ value: 0, pass: false });
  });

  it('asks the pass function of the options whether a label passes', async () => {
    const judge = classifierJudge({
      model: fakeModel([choiceText('neutral'), choiceText('polite')]),
      rubric: 'r',
      choices: CHOICES,
      passLabel: (label) => label === 'polite',
    });
    const ctx = fakeContext();
    const neutral = await judge.score({ evalCase: refund, output: 'x', ctx });
    const polite = await judge.score({ evalCase: refund, output: 'x', ctx });
    expect(neutral).toMatchObject({ value: 0.5, pass: false });
    expect(polite).toMatchObject({ value: 1, pass: true });
  });

  it('takes the name from the options', () => {
    const judge = classifierJudge({
      model: fakeModel([]),
      rubric: 'r',
      choices: CHOICES,
      name: 'tone',
    });
    expect(judge.name).toBe('tone');
  });

  it('sends no temperature by default, and passes the option on, also when it is 0', async () => {
    const sent = async (options: { temperature?: number }) => {
      const model = fakeModel([choiceText('polite')]);
      const judge = classifierJudge({ model, rubric: 'r', choices: CHOICES, ...options });
      await judge.score({ evalCase: refund, output: 'x', ctx: fakeContext() });
      return model.requests[0];
    };
    expect(await sent({})).not.toHaveProperty('temperature');
    expect(await sent({ temperature: 0.3 })).toHaveProperty('temperature', 0.3);
    expect(await sent({ temperature: 0 })).toHaveProperty('temperature', 0);
  });

  it('reads fenced JSON and structured output like a rubric judge', async () => {
    const fenced = `\`\`\`json\n${choiceText('rude')}\n\`\`\``;
    expect(await classifierScore(fenced)).toMatchObject({ value: 0 });
    expect(await classifierScore({ json: { reason: 'r', label: 'neutral' } })).toMatchObject({
      value: 0.5,
    });
  });

  // The third column has what the message must name, so that a person can see what is wrong.
  it.each([
    ['a label that is not a choice', choiceText('friendly'), ['"label"', 'friendly', 'polite']],
    ['a label with other case', choiceText('Polite'), ['"label"', 'Polite']],
    ['a label with a space before it', choiceText(' polite'), ['"label"']],
    ['an empty label', choiceText(''), ['"label"']],
    ['the label constructor', choiceText('constructor'), ['"label"', 'constructor']],
    ['the label __proto__', choiceText('__proto__'), ['"label"', '__proto__']],
    ['a label that is a number', '{"reason": "r", "label": 1}', ['"label"']],
    ['a label that is null', '{"reason": "r", "label": null}', ['"label"']],
    ['no label', '{"reason": "r"}', ['"label"']],
    ['no reason', '{"label": "polite"}', ['"reason"']],
    ['a reason that is not a string', '{"reason": 1, "label": "polite"}', ['"reason"']],
    ['a pass field', '{"reason": "r", "label": "polite", "pass": true}', ['"pass"']],
    ['the reply of a rubric judge', verdictText(true), ['"label"']],
    ['text that is not JSON', 'polite', ['JSON']],
  ])('throws for %s', async (_name, text, mentions) => {
    const error = await rejection(classifierScore(text));
    expect(isInfrastructureError(error)).toBe(true);
    expect(error.message).toMatch(/^judge reply unreadable: /);
    for (const mention of mentions) expect(error.message).toContain(mention);
  });
});

describe('judge options', () => {
  const model = fakeModel([]);

  it('reject choices without a label', () => {
    expect(() => classifierJudge({ model, rubric: 'r', choices: {} })).toThrow(TypeError);
    expect(() => classifierJudge({ model, rubric: 'r', choices: {} })).toThrow('choices');
  });

  // The cast feeds a value that a JavaScript caller could pass.
  it.each([undefined, null, 'polite', ['polite']])('reject the choices %j', (choices) => {
    const options = { model, rubric: 'r', choices: choices as unknown as Record<string, number> };
    expect(() => classifierJudge(options)).toThrow(TypeError);
    expect(() => classifierJudge(options)).toThrow('choices');
  });

  // The string is a value that a JavaScript caller could pass.
  it.each([2, -0.1, Number.NaN, Number.POSITIVE_INFINITY, '1' as unknown as number])(
    'reject the score %j of a label',
    (score) => {
      const choices = { a: 1, b: score };
      expect(() => classifierJudge({ model, rubric: 'r', choices })).toThrow(RangeError);
      expect(() => classifierJudge({ model, rubric: 'r', choices })).toThrow('"b"');
    },
  );

  // The cast feeds a value that a JavaScript caller could pass.
  it.each(['', '   ', undefined, 7])('reject the rubric %j of a classifier', (rubric) => {
    const options = { model, choices: CHOICES, rubric: rubric as unknown as string };
    expect(() => classifierJudge(options)).toThrow(TypeError);
    expect(() => classifierJudge(options)).toThrow('rubric');
  });

  // The cast feeds a value that a JavaScript caller could pass.
  it.each([Number.NaN, Number.POSITIVE_INFINITY, -1, 2.5, '1', null])(
    'reject the temperature %j of a classifier',
    (temperature) => {
      const options = { model, choices: CHOICES, rubric: 'r', temperature: temperature as number };
      expect(() => classifierJudge(options)).toThrow(RangeError);
      expect(() => classifierJudge(options)).toThrow('classifierJudge: temperature');
    },
  );

  it('reject a template of the other kind', () => {
    expect(() => rubricJudge({ model, rubric: 'r', template: classifierV1 })).toThrow(
      'classifier@1',
    );
    expect(() =>
      classifierJudge({ model, rubric: 'r', choices: CHOICES, template: rubricV1 }),
    ).toThrow('rubric@1');
  });

  it('reject a template with an unknown placeholder when the judge is made', () => {
    const bad: JudgeTemplate = { ...rubricV1, user: '{{input}} {{sources}}' };
    expect(() => rubricJudge({ model, rubric: 'r', template: bad })).toThrow('{{sources}}');
  });
});
