// The eval definition: importing it runs nothing. The script and the test use it.
import { defineEval, rate, tag } from '@trialkit/core';
import { exact } from '@trialkit/scorers';
import type OpenAI from 'openai';
import { questions } from './questions.ts';
import { ask } from './src/ask.ts';

/**
 * The routing eval of one model: easy and hard questions, each with one exact answer. Every trial
 * records the model that served it (a router picks one) and the price. The thresholds of the two
 * set checks are in the README. Each is a bar on the cases of one tag, not a gate: a comparison is
 * a measurement.
 */
export function routingEval(client: OpenAI, model: string) {
  return defineEval({
    name: 'routing',
    dataset: { cases: questions },
    task: async (question: string, ctx) => {
      const { text, servedModel, costUsd } = await ask(client, model, question, ctx.signal);
      ctx.metric('costUsd', costUsd);
      ctx.attach('servedModel', servedModel);
      return text;
    },
    // An answer is a word, a number of cents or a clause number: one exact comparison decides.
    scorers: [exact({ name: 'answer', trim: true, ignoreCase: true })],
    checks: [
      rate({ name: 'easy', where: tag('easy') }).atLeast(1),
      rate({ name: 'hard', where: tag('hard') }).atLeast(0.8),
    ],
    trials: 3,
    verdict: 'majority',
    // Every case runs all 3 trials, so the cost and the served models of a model count the same trials.
    earlyStop: false,
  });
}
