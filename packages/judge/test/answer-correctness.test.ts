import { fromDecisionFunction, runEval } from '@trialkit/core';
import { describe, expect, it } from 'vitest';
import { metricJudge } from '../src/index.js';
import { answerCorrectnessV1 } from '../src/metrics.js';
import { aCase, fakeContext, fakeModel, verdictText } from './helpers.js';

describe('answer correctness', () => {
  it('sends the request, the reference and the answer, and records a fail', async () => {
    const model = fakeModel([verdictText(false, 'The year differs from the reference.')]);
    const judge = metricJudge(answerCorrectnessV1, {
      model,
      rubric: 'Compare the answer to the reference.',
    });
    const score = await judge.score({
      evalCase: aCase('ferry', 'input'),
      output: {
        request: 'In what year did the Brexley ferry begin service?',
        reference: 'The Brexley ferry began service in 1962.',
        answer: 'The Brexley ferry began service in 1926.',
      },
      ctx: fakeContext(),
    });
    expect([judge.name, judge.version]).toEqual([
      'answer-correctness',
      'answer-correctness@1:reply2',
    ]);
    expect(score).toMatchObject({
      value: 0,
      pass: false,
      reason: 'The year differs from the reference.',
    });
    expect(model.systemPrompt()).toContain('ground truth');
    expect(model.systemPrompt()).toContain('Compare the answer to the reference.');
    expect(Array.from(model.userPrompt().matchAll(/^<(\w+)>$/gm), (match) => match[1])).toEqual([
      'request',
      'reference',
      'answer',
    ]);
    expect(model.userPrompt()).toContain('began service in 1962.');
    expect(model.userPrompt()).toContain('began service in 1926.');
    expect(model.requests).toHaveLength(1);
  });

  it('records a pass for a verdict of true', async () => {
    const model = fakeModel([verdictText(true, 'The same year, in other words.')]);
    const judge = metricJudge(answerCorrectnessV1, { model });
    const score = await judge.score({
      evalCase: aCase('ferry', 'input'),
      output: {
        request: 'In what year did the Brexley ferry begin service?',
        reference: 'The Brexley ferry began service in 1962.',
        answer: 'It started running in 1962.',
      },
      ctx: fakeContext(),
    });
    expect(score).toMatchObject({ value: 1, pass: true });
  });

  it('states one hedge rule in the text prompt and in the first decision question', async () => {
    const hedge = 'A hedge around a fact that the answer commits to can pass;';
    const model = fakeModel([verdictText(true)]);
    const evidence = { request: 'When?', reference: '1962', answer: '1962' };
    await metricJudge(answerCorrectnessV1, { model }).score({
      evalCase: aCase('ferry', 'input'),
      output: evidence,
      ctx: fakeContext(),
    });
    const questions: string[] = [];
    const decisions = fromDecisionFunction('fake:decisions', (request) => {
      for (const question of request.questions) questions.push(question.text);
      return {
        model: 'fake',
        answers: request.questions.map((question) => ({
          kind: 'yesNo' as const,
          name: question.name,
          probability: 1,
        })),
      };
    });
    await metricJudge(answerCorrectnessV1, { decisions }).score({
      evalCase: aCase('ferry', 'input'),
      output: evidence,
      ctx: fakeContext(),
    });
    expect(model.systemPrompt()).toContain(hedge);
    expect(questions[0]).toContain(hedge);
  });

  it('ends a trial in error, with no model call, when the reference is blank', async () => {
    const model = fakeModel([verdictText(true)]);
    const result = await runEval({
      name: 'blank-reference',
      dataset: { cases: [aCase('ferry', 'input', 'The reference.')] },
      task: () => 'It started running in 1962.',
      scorers: [
        metricJudge(answerCorrectnessV1, {
          model,
          evidence: (_evalCase, answer: string) => ({
            request: 'In what year did the Brexley ferry begin service?',
            reference: '  ',
            answer,
          }),
        }),
      ],
    });
    expect(result.cases[0]).toMatchObject({ outcome: 'error' });
    expect(model.requests).toEqual([]);
  });
});
