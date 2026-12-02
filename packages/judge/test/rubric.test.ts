import { type EvalCase, fromFunction, isInfrastructureError } from '@trialkit/core';
import { describe, expect, it } from 'vitest';
import { loadTemplate, rubricJudge, rubricV1 } from '../src/index.js';
import {
  aCase,
  fakeContext,
  fakeModel,
  judgeData,
  type Reply,
  rejection,
  verdictText,
} from './helpers.js';

const refund = aCase('refund', 'Can I get a refund?', 'Yes, within 30 days.');
const RUBRIC = 'The answer says that a refund is possible within 30 days.';

/** Scores one output with a rubric judge whose model gives one reply. */
async function rubricScore(reply: Reply) {
  const judge = rubricJudge({ model: fakeModel([reply]), rubric: RUBRIC });
  return judge.score({ evalCase: refund, output: 'Yes.', ctx: fakeContext() });
}

/** The user prompt that a rubric judge builds for one case and the output `answer`. */
async function promptFor(evalCase: EvalCase<string, unknown>): Promise<string> {
  const model = fakeModel([verdictText(true)]);
  const judge = rubricJudge({ model, rubric: RUBRIC });
  await judge.score({ evalCase, output: 'answer', ctx: fakeContext() });
  return model.userPrompt();
}

describe('rubricJudge: the prompt', () => {
  it('puts the rubric in the system prompt and the case in the user prompt', async () => {
    const model = fakeModel([verdictText(true)]);
    const judge = rubricJudge({ model, rubric: RUBRIC });
    await judge.score({ evalCase: refund, output: 'Yes, 30 days.', ctx: fakeContext() });

    expect(model.requests).toHaveLength(1);
    expect(model.requests[0]?.messages.map((m) => m.role)).toEqual(['system', 'user']);
    expect(model.systemPrompt()).toContain(RUBRIC);
    expect(model.userPrompt()).not.toContain(RUBRIC);
    for (const text of ['Can I get a refund?', 'Yes, within 30 days.', 'Yes, 30 days.']) {
      expect(model.userPrompt()).toContain(text);
      expect(model.systemPrompt()).not.toContain(text);
    }
    expect(model.systemPrompt() + model.userPrompt()).not.toMatch(/\{\{/);
  });

  it('asks for structured output with the schema of the template', async () => {
    const model = fakeModel([verdictText(true)]);
    const judge = rubricJudge({ model, rubric: RUBRIC });
    await judge.score({ evalCase: refund, output: 'x', ctx: fakeContext() });
    expect(model.requests[0]?.jsonSchema).toEqual({ name: 'rubric', schema: rubricV1.schema });
  });

  it('passes the temperature option on, also when it is 0', async () => {
    for (const temperature of [0.7, 0]) {
      const model = fakeModel([verdictText(true)]);
      const judge = rubricJudge({ model, rubric: RUBRIC, temperature });
      await judge.score({ evalCase: refund, output: 'x', ctx: fakeContext() });
      expect(model.requests[0]).toHaveProperty('temperature', temperature);
    }
  });

  // The cast feeds the explicit `undefined` that a JavaScript caller could pass.
  it.each([{}, { temperature: undefined as unknown as number }])(
    'sends no temperature unless the option sets one: %j',
    async (options) => {
      const model = fakeModel([verdictText(true)]);
      const judge = rubricJudge({ model, rubric: RUBRIC, ...options });
      await judge.score({ evalCase: refund, output: 'x', ctx: fakeContext() });
      // The key is absent, not set to undefined.
      expect(model.requests[0]).not.toHaveProperty('temperature');
      expect(model.requests[0]).toMatchObject({
        messages: [{ role: 'system' }, { role: 'user' }],
        jsonSchema: { name: 'rubric', schema: rubricV1.schema },
      });
    },
  );

  it('shows (none) when the case has no reference answer, and only then', async () => {
    const without = fakeModel([verdictText(true)]);
    await rubricJudge({ model: without, rubric: RUBRIC }).score({
      evalCase: aCase('c', 'question'),
      output: 'answer',
      ctx: fakeContext(),
    });
    expect(without.userPrompt()).toContain('(none)');

    const withReference = fakeModel([verdictText(true)]);
    await rubricJudge({ model: withReference, rubric: RUBRIC }).score({
      evalCase: refund,
      output: 'answer',
      ctx: fakeContext(),
    });
    expect(withReference.userPrompt()).not.toContain('(none)');
  });

  it('writes an input and an output that are not strings as JSON', async () => {
    const model = fakeModel([verdictText(true)]);
    const judge = rubricJudge({ model, rubric: RUBRIC });
    await judge.score({
      evalCase: aCase('c', { question: 'How much?' }),
      output: { total: 42 },
      ctx: fakeContext(),
    });
    expect(model.userPrompt()).toContain('{"question":"How much?"}');
    expect(model.userPrompt()).toContain('{"total":42}');
  });

  // The default reference answer is a string `expected` and nothing else. A judge is a paid call:
  // structured data that nobody chose to show it does not go into the prompt.
  it.each([
    ['an object', { category: 'billing', priority: 2 }],
    ['an array', ['a', 'b']],
    ['a number', 42],
    ['a boolean', true],
    ['null', null],
  ])('does not send an expected value that is %s, and shows (none)', async (_name, expected) => {
    const without = await promptFor(aCase('c', 'question'));
    expect(without).toContain('(none)');
    expect(await promptFor(aCase('c', 'question', expected))).toBe(without);
  });

  it('uses the input, output and expected functions of the options', async () => {
    const model = fakeModel([verdictText(true)]);
    const judge = rubricJudge({
      model,
      rubric: RUBRIC,
      input: (input: { question: string }) => input.question,
      output: (output: { text: string }) => output.text,
      expected: (expected: { answer: string }) => expected.answer,
    });
    await judge.score({
      evalCase: aCase('c', { question: 'Q?' }, { answer: 'A.' }),
      output: { text: 'T.' },
      ctx: fakeContext(),
    });
    for (const text of ['Q?', 'A.', 'T.']) expect(model.userPrompt()).toContain(text);
    for (const json of ['"question"', '"answer"', '"text"']) {
      expect(model.userPrompt()).not.toContain(json);
    }
  });

  it('calls the expected function with the expected value, and not for a case without one', async () => {
    const seen: unknown[] = [];
    const model = fakeModel([verdictText(true), verdictText(true)]);
    const judge = rubricJudge({
      model,
      rubric: RUBRIC,
      expected: (expected: { answer: string }) => {
        seen.push(expected);
        return expected.answer;
      },
    });
    const ctx = fakeContext();
    await judge.score({ evalCase: aCase('c', 'Q?', { answer: 'A.' }), output: 'x', ctx });
    await judge.score({ evalCase: aCase('d', 'Q?'), output: 'x', ctx });
    expect(seen).toEqual([{ answer: 'A.' }]);
    expect(model.requests).toHaveLength(2);
  });

  it('does not expand placeholder text in a value', async () => {
    const model = fakeModel([verdictText(true)]);
    const judge = rubricJudge({ model, rubric: RUBRIC });
    await judge.score({
      evalCase: aCase('c', '{{rubric}}'),
      output: '{{input}}',
      ctx: fakeContext(),
    });
    expect(model.userPrompt()).toContain('{{rubric}}');
    expect(model.userPrompt()).toContain('{{input}}');
    expect(model.userPrompt()).not.toContain(RUBRIC);
  });

  it('renders a template that someone loaded from data', async () => {
    const custom = loadTemplate({
      ...rubricV1,
      id: 'strict',
      version: '2',
      system: 'Be strict. {{rubric}}',
      user: 'Q={{input}} A={{output}}',
    });
    const model = fakeModel([verdictText(true)]);
    const judge = rubricJudge({ model, rubric: RUBRIC, template: custom });
    const score = await judge.score({ evalCase: refund, output: 'Yes.', ctx: fakeContext() });
    expect(model.systemPrompt()).toBe(`Be strict. ${RUBRIC}`);
    expect(model.userPrompt()).toBe('Q=Can I get a refund? A=Yes.');
    expect(model.requests[0]?.jsonSchema?.name).toBe('strict');
    expect(judge.version).toBe('strict@2');
    expect(score.data).toMatchObject({ judge: { template: 'strict@2' } });
  });
});

describe('rubricJudge: the score', () => {
  it('has the name, the template version and the verdict', async () => {
    const model = fakeModel([verdictText(true, 'It names the 30 day limit.')], 'openai:fake');
    const judge = rubricJudge({ model, rubric: RUBRIC });
    expect(judge.name).toBe('rubric');
    expect(judge.version).toBe('rubric@1');
    const score = await judge.score({ evalCase: refund, output: 'Yes.', ctx: fakeContext() });
    expect(score).toEqual({
      value: 1,
      pass: true,
      reason: 'It names the 30 day limit.',
      data: {
        judge: {
          model: 'openai:fake',
          replyModel: 'fake-model-1',
          template: 'rubric@1',
          promptHash: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
          promptSource: 'built-in',
          temperature: null,
          evidence: 'canonical-json',
          settingsHash: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
        },
      },
    });
  });

  it('gives value 0 for a fail', async () => {
    expect(await rubricScore(verdictText(false, 'No limit named.'))).toMatchObject({
      value: 0,
      pass: false,
      reason: 'No limit named.',
    });
  });

  it('takes the name from the options', () => {
    const judge = rubricJudge({ model: fakeModel([]), rubric: RUBRIC, name: 'refund-policy' });
    expect(judge.name).toBe('refund-policy');
  });

  it('records the model that answered, as the provider reports it', async () => {
    const score = await rubricScore({
      text: verdictText(true),
      model: 'z-ai/glm-5.3-flash-2026-01-01',
    });
    expect(score.data).toMatchObject({ judge: { replyModel: 'z-ai/glm-5.3-flash-2026-01-01' } });
  });
});

describe('rubricJudge: strict parsing', () => {
  const valid = verdictText(true, 'fine');
  const fence = (body: string, eol = '\n') => `\`\`\`json${eol}${body}${eol}\`\`\``;

  it.each([
    ['JSON text', valid],
    ['JSON text with spaces and newlines around it', `\n  ${valid}\n\n`],
    ['one ```json fence', fence(valid)],
    ['one ```json fence with spaces around it', `  ${fence(valid)}\n`],
    ['one ```json fence with CRLF line ends', fence(valid, '\r\n')],
    [
      'pretty-printed JSON in a fence',
      fence(JSON.stringify({ reason: 'fine', pass: true }, null, 2)),
    ],
  ])('reads %s', async (_name, text) => {
    expect(await rubricScore(text)).toMatchObject({ value: 1, pass: true, reason: 'fine' });
  });

  it('reads the structured output when it is an object, and ignores the text', async () => {
    const score = await rubricScore({
      text: 'not JSON at all',
      json: { reason: 'r', pass: false },
    });
    expect(score).toMatchObject({ value: 0, pass: false, reason: 'r' });
  });

  it('does not fall back to the text when the structured output is an object but wrong', async () => {
    const error = await rejection(rubricScore({ text: valid, json: { reason: 'r' } }));
    expect(isInfrastructureError(error)).toBe(true);
    expect(error.message).toContain('"pass"');
  });

  it('reads the text when the structured output is not an object', async () => {
    expect(await rubricScore({ text: valid, json: 'pass' })).toMatchObject({ pass: true });
    expect(await rubricScore({ text: valid, json: [valid] })).toMatchObject({ pass: true });
    expect(await rubricScore({ text: valid, json: null })).toMatchObject({ pass: true });
  });

  // The third column has what the message must name, so that a person can see what is wrong.
  it.each([
    ['an empty reply', '', ['JSON']],
    ['prose', 'The output passes.', ['JSON']],
    ['prose before the JSON', `Sure! ${valid}`, ['JSON']],
    ['prose after the JSON', `${valid}\nHope this helps.`, ['JSON']],
    ['a YAML-style reply', 'reason: fine\npass: true', ['JSON']],
    ['single quotes', "{'reason': 'fine', 'pass': true}", ['JSON']],
    ['a trailing comma', '{"reason": "fine", "pass": true,}', ['JSON']],
    ['a truncated reply', valid.slice(0, -5), ['JSON']],
    ['a fence without a language', `\`\`\`\n${valid}\n\`\`\``, ['JSON']],
    ['a fence for another language', `\`\`\`yaml\n${valid}\n\`\`\``, ['JSON']],
    ['an open fence', `\`\`\`json\n${valid}`, ['JSON']],
    ['two fences', `${fence(valid)}\n${fence(valid)}`, ['JSON']],
    ['a fence with text after it', `${fence(valid)}\nDone.`, ['JSON']],
    ['an array', `[${valid}]`, ['object']],
    ['a string', '"pass"', ['object']],
    ['true', 'true', ['object']],
    ['null', 'null', ['object']],
    ['no pass field', '{"reason": "fine"}', ['"pass"']],
    ['no reason field', '{"pass": true}', ['"reason"']],
    ['no fields', '{}', ['"reason"', '"pass"']],
    ['pass as a string', '{"reason": "fine", "pass": "true"}', ['"pass"', 'boolean']],
    ['pass as a number', '{"reason": "fine", "pass": 1}', ['"pass"', 'boolean']],
    ['pass as null', '{"reason": "fine", "pass": null}', ['"pass"', 'boolean']],
    ['a reason that is not a string', '{"reason": 7, "pass": true}', ['"reason"', 'string']],
    [
      'a field that is not in the template',
      '{"reason": "f", "pass": true, "score": 0.9}',
      ['"score"'],
    ],
    ['the reply of a classifier', '{"reason": "fine", "label": "pass"}', ['"pass"']],
  ])('throws for %s', async (_name, text, mentions) => {
    const error = await rejection(rubricScore(text));
    expect(isInfrastructureError(error)).toBe(true);
    expect(error.message).toMatch(/^judge reply unreadable: /);
    for (const mention of mentions) expect(error.message).toContain(mention);
  });

  it('keeps the JSON error as the cause', async () => {
    const error = await rejection(rubricScore('nope'));
    expect(error.cause).toBeInstanceOf(SyntaxError);
  });

  it('clips a long reply in the message', async () => {
    const error = await rejection(rubricScore('x'.repeat(5000)));
    expect(error.message.length).toBeLessThan(400);
  });
});

describe('rubricJudge: options', () => {
  // The cast feeds a value that a JavaScript caller could pass.
  it.each(['', '   ', undefined, 7])('rejects the rubric %j', (rubric) => {
    const options = { model: fakeModel([]), rubric: rubric as unknown as string };
    expect(() => rubricJudge(options)).toThrow(TypeError);
    expect(() => rubricJudge(options)).toThrow('rubric');
  });

  // The cast feeds a value that a JavaScript caller could pass. To send no temperature, leave the
  // option out: `null` is a mistake.
  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -0.1, 2.1, '0.5', null])(
    'rejects the temperature %j',
    (temperature) => {
      const options = { model: fakeModel([]), rubric: RUBRIC, temperature: temperature as number };
      expect(() => rubricJudge(options)).toThrow(RangeError);
      expect(() => rubricJudge(options)).toThrow('temperature');
    },
  );

  it('names the option and the value when it rejects the temperature', () => {
    const options = { model: fakeModel([]), rubric: RUBRIC, temperature: 3 };
    expect(() => rubricJudge(options)).toThrow(
      'rubricJudge: temperature must be a number from 0 to 2, got 3',
    );
  });

  it.each([0, 0.7, 2])('accepts the temperature %j', (temperature) => {
    const options = { model: fakeModel([]), rubric: RUBRIC, temperature };
    expect(() => rubricJudge(options)).not.toThrow();
  });
});

// The fake models of the README and the guide read the `<output>` part of the user prompt. Change
// them there and here together.
describe('rubricJudge: the fake model of the docs', () => {
  const fake = (phrase: RegExp) =>
    fromFunction('fake:judge', (request) => {
      const prompt = request.messages.find((message) => message.role === 'user')?.content ?? '';
      const pass = phrase.test(prompt);
      const reason = pass ? 'Names it.' : 'Does not name it.';
      return { text: JSON.stringify({ reason, pass }), model: 'fake-1' };
    });

  it.each([
    ['the README', /<output>[^<]*30 days/i, 'Yes, within 30 days.', 'Yes.'],
    ['the guide', /<output>[^<]*charged/i, 'Charged twice.', 'The app crashes.'],
  ])('decides on the output, not on the case: %s', async (_doc, phrase, right, wrong) => {
    const judge = rubricJudge({ model: fake(phrase), rubric: RUBRIC });
    // The case input and expected value hold the words too, so only the output can decide.
    const evalCase = aCase('both', 'Charged twice. Can I get a refund?', 'Yes, within 30 days.');
    const scored = (output: string) => judge.score({ evalCase, output, ctx: fakeContext() });

    expect((await scored(right)).pass).toBe(true);
    expect((await scored(wrong)).pass).toBe(false);
  });
});

it('snapshots custom schemas without freezing caller data or accepting client edits', async () => {
  const template = structuredClone(rubricV1);
  // This schema is a caller-owned copy of the documented verdict schema.
  const schema = template.schema as { properties: { pass: { type: string } }; required: string[] };
  const schemas: unknown[] = [];
  const model = fakeModel((request) => {
    schemas.push(structuredClone(request.jsonSchema?.schema));
    const supplied = request.jsonSchema?.schema as typeof schema;
    try {
      supplied.properties.pass.type = 'string';
    } catch (error) {
      expect(error).toBeInstanceOf(TypeError);
    }
    return { json: { pass: true, reason: 'yes' } };
  });
  const judge = rubricJudge({ model, rubric: 'Correct.', template });
  const args = { evalCase: aCase('c', 'q'), output: 'a', ctx: fakeContext() };
  const first = await judge.score(args);
  schema.properties.pass.type = 'string';
  schema.required.reverse();
  const second = await judge.score(args);
  expect(schemas[1]).toEqual(schemas[0]);
  expect(model.requests[1]).toEqual(model.requests[0]);
  expect(schemas[0]).toMatchObject({ properties: { pass: { type: 'boolean' } } });
  expect(judgeData(second)).toEqual(judgeData(first));
});
