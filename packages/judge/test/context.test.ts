import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  classifierContextV1,
  classifierJudge,
  classifierV1,
  rubricContextV1,
  rubricJudge,
  rubricV1,
} from '../src/index.js';
import { renderTemplate } from '../src/template.js';
import {
  aCase,
  choiceText,
  fakeContext,
  fakeModel,
  promptHashOf,
  rejection,
  verdictText,
} from './helpers.js';

interface Answer {
  answer: string;
  sources: string[];
}

const question = aCase('refund', 'Can I get a refund?');
const rag: Answer = {
  answer: 'Yes, within 30 days.',
  sources: ['Refunds: 30 days after the purchase.', 'Shipping: 3 days.'],
};
const RUBRIC = 'Every claim in the answer is in the sources.';
const CHOICES = { faithful: 1, unfaithful: 0 };

const sourcesOf = (_evalCase: unknown, output: Answer) => output.sources.join('\n');
const answerOf = (output: Answer) => output.answer;

/** No `context` option, and an explicit `undefined` (the types refuse it, a JavaScript caller can pass it). */
const UNSET: object[] = [{}, { context: undefined }];

describe('rubricJudge: context', () => {
  it('shows the context in its own tag, apart from the output', async () => {
    const model = fakeModel([verdictText(true)]);
    const judge = rubricJudge({ model, rubric: RUBRIC, output: answerOf, context: sourcesOf });
    await judge.score({ evalCase: question, output: rag, ctx: fakeContext() });

    const user = model.userPrompt();
    expect(user).toContain(
      '<context>\nRefunds: 30 days after the purchase.\nShipping: 3 days.\n</context>',
    );
    expect(user).toContain('<output>\nYes, within 30 days.\n</output>');
    // The output tag holds the answer only: the judge does not grade the sources.
    expect(user).not.toContain('<output>\nYes, within 30 days.\nRefunds');
    expect(user.indexOf('<context>')).toBeLessThan(user.indexOf('<output>'));
    expect(model.systemPrompt()).toContain('<context>');
    expect(model.systemPrompt()).not.toContain('Refunds: 30 days');
    expect(model.systemPrompt() + user).not.toMatch(/\{\{/);
  });

  it('gives the picker the case and the output of the task', async () => {
    const seen: unknown[] = [];
    const model = fakeModel([verdictText(true)]);
    const judge = rubricJudge({
      model,
      rubric: RUBRIC,
      context: (evalCase: typeof question, output: Answer) => {
        seen.push(evalCase, output);
        return 'ctx';
      },
    });
    await judge.score({ evalCase: question, output: rag, ctx: fakeContext() });
    expect(seen).toEqual([question, rag]);
  });

  it('records the template version rubric-context@1, and uses the rubric schema', async () => {
    const model = fakeModel([verdictText(true)]);
    const judge = rubricJudge({ model, rubric: RUBRIC, output: answerOf, context: sourcesOf });
    expect(judge.version).toBe('rubric-context@1:reply');
    const score = await judge.score({ evalCase: question, output: rag, ctx: fakeContext() });
    expect(score.data).toMatchObject({ judge: { template: 'rubric-context@1' } });
    expect(model.requests[0]?.jsonSchema).toEqual({
      name: 'rubric-context',
      schema: rubricContextV1.schema,
    });
  });

  it('hashes the system prompt of the context template: it differs from the plain one, and not between cases', async () => {
    const hashes = async (context?: typeof sourcesOf) => {
      const model = fakeModel([verdictText(true), verdictText(true)]);
      const judge = rubricJudge({
        model,
        rubric: RUBRIC,
        output: answerOf,
        ...(context && { context }),
      });
      const a = await judge.score({ evalCase: question, output: rag, ctx: fakeContext() });
      const other = { answer: 'No.', sources: ['Something else entirely.'] };
      const b = await judge.score({
        evalCase: aCase('b', 'Why?'),
        output: other,
        ctx: fakeContext(),
      });
      return { a: promptHashOf(a), b: promptHashOf(b), system: model.systemPrompt() };
    };
    const withContext = await hashes(sourcesOf);
    const without = await hashes();
    expect(withContext.a).toBe(withContext.b);
    expect(withContext.a).not.toBe(without.a);
    const sha = createHash('sha256').update(withContext.system, 'utf8').digest('hex');
    expect(withContext.a).toBe(`sha256:${sha}`);
  });

  it('leaves a judge without a context as it was: rubric.v1, no context tag', async () => {
    for (const unset of UNSET) {
      const model = fakeModel([verdictText(true)]);
      const judge = rubricJudge({ model, rubric: RUBRIC, output: answerOf, ...unset });
      await judge.score({ evalCase: question, output: rag, ctx: fakeContext() });
      expect(judge.version).toBe('rubric@1:reply');
      expect(model.userPrompt()).not.toContain('<context>');
      expect(model.systemPrompt()).toBe(
        renderTemplate(rubricV1, { rubric: RUBRIC, input: '', output: '', expected: '' }).system,
      );
    }
  });

  it('does not expand placeholder text in the context', async () => {
    const model = fakeModel([verdictText(true)]);
    const judge = rubricJudge({
      model,
      rubric: RUBRIC,
      context: () => 'the docs say {{rubric}} and {{output}}',
    });
    await judge.score({ evalCase: question, output: 'x', ctx: fakeContext() });
    expect(model.userPrompt()).toContain('the docs say {{rubric}} and {{output}}');
  });

  it('sends an empty context as an empty tag', async () => {
    const model = fakeModel([verdictText(false)]);
    const judge = rubricJudge({ model, rubric: RUBRIC, context: () => '' });
    await judge.score({ evalCase: question, output: 'x', ctx: fakeContext() });
    expect(model.userPrompt()).toContain('<context>\n\n</context>');
  });

  it('throws, naming the picker and the case, when the picker returns undefined', async () => {
    const model = fakeModel([verdictText(true)]);
    const judge = rubricJudge({ model, rubric: RUBRIC, context: () => undefined });
    const error = await rejection(
      Promise.resolve(judge.score({ evalCase: question, output: 'x', ctx: fakeContext() })),
    );
    expect(error).toBeInstanceOf(TypeError);
    expect(error.message).toBe(
      'rubricJudge: the context picker returned undefined for case refund',
    );
    expect(model.requests).toHaveLength(0);
  });

  // The casts feed values that a JavaScript caller could pass.
  it.each(['sources', 5, null, {}])('rejects the context option %j', (context) => {
    const options = { model: fakeModel([]), rubric: RUBRIC, context: context as never };
    expect(() => rubricJudge(options)).toThrow(TypeError);
    expect(() => rubricJudge(options)).toThrow('context must be a function');
  });

  it('rejects a template without {{context}} when a context is set', () => {
    const options = {
      model: fakeModel([]),
      rubric: RUBRIC,
      template: rubricV1,
      context: sourcesOf,
    };
    expect(() => rubricJudge(options)).toThrow(TypeError);
    expect(() => rubricJudge(options)).toThrow('rubric@1 has no {{context}} placeholder');
  });

  it('rejects a template with {{context}} when no context is set', () => {
    for (const unset of UNSET) {
      const options = { model: fakeModel([]), rubric: RUBRIC, template: rubricContextV1, ...unset };
      expect(() => rubricJudge(options)).toThrow(TypeError);
      expect(() => rubricJudge(options)).toThrow(
        'rubric-context@1 has {{context}}, so set the context option',
      );
    }
  });
});

describe('classifierJudge: context', () => {
  it('shows the context, records classifier-context@1, and reads the label', async () => {
    const model = fakeModel([choiceText('faithful', 'Both claims are in the sources.')]);
    const judge = classifierJudge({
      model,
      rubric: RUBRIC,
      choices: CHOICES,
      output: answerOf,
      context: sourcesOf,
    });
    expect(judge.version).toBe('classifier-context@1:reply');
    const score = await judge.score({ evalCase: question, output: rag, ctx: fakeContext() });

    expect(score).toMatchObject({
      value: 1,
      pass: true,
      data: { label: 'faithful', judge: { template: 'classifier-context@1' } },
    });
    expect(model.userPrompt()).toContain(
      '<context>\nRefunds: 30 days after the purchase.\nShipping: 3 days.\n</context>',
    );
    expect(model.userPrompt()).toContain('<output>\nYes, within 30 days.\n</output>');
    expect(model.systemPrompt()).toContain('- "faithful"\n- "unfaithful"');
    expect(model.requests[0]?.jsonSchema).toEqual({
      name: 'classifier-context',
      schema: classifierContextV1.schema,
    });
  });

  it('leaves a classifier without a context on classifier.v1', async () => {
    const model = fakeModel([choiceText('faithful')]);
    const judge = classifierJudge({ model, rubric: RUBRIC, choices: CHOICES });
    await judge.score({ evalCase: question, output: 'x', ctx: fakeContext() });
    expect(judge.version).toBe('classifier@1:reply');
    expect(model.userPrompt()).not.toContain('<context>');
    expect(classifierV1.user).not.toContain('{{context}}');
  });

  it('rejects a plain template with a context, and a context template without one', () => {
    const model = fakeModel([]);
    const base = { model, rubric: RUBRIC, choices: CHOICES };
    expect(() => classifierJudge({ ...base, template: classifierV1, context: sourcesOf })).toThrow(
      'classifierJudge: template classifier@1 has no {{context}} placeholder',
    );
    expect(() => classifierJudge({ ...base, template: classifierContextV1 })).toThrow(
      'classifierJudge: template classifier-context@1 has {{context}}, so set the context option',
    );
  });

  it('throws when the picker returns undefined', async () => {
    const model = fakeModel([choiceText('faithful')]);
    const judge = classifierJudge({
      model,
      rubric: RUBRIC,
      choices: CHOICES,
      context: () => undefined,
    });
    const error = await rejection(
      Promise.resolve(judge.score({ evalCase: question, output: 'x', ctx: fakeContext() })),
    );
    expect(error.message).toBe(
      'classifierJudge: the context picker returned undefined for case refund',
    );
  });
});
