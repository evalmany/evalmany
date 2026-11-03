// The eval definition: importing it runs nothing. The script and the test use it.
import { defineEval } from '@trialkit/core';
import { rubricJudge } from '@trialkit/judge';
import { openaiModel } from '@trialkit/judge/openai';
import { exact } from '@trialkit/scorers';
import type OpenAI from 'openai';
import { type Classification, classify } from './src/classify.ts';
import { type Expected, tickets } from './tickets.ts';

const JUDGE_MODEL = 'anthropic/claude-haiku-5.5';

/**
 * The eval of one task model. Its `client` serves the task and the judge. The model is the only
 * thing that differs between two calls: the prompt, the tickets, the scorers and the trials do not.
 */
export function classifyEval(client: OpenAI, model: string) {
  return defineEval({
    // Not `classify`: the eval of examples/minimal has that name and the same model labels, and a
    // report pairs runs by eval name.
    name: 'compare-classify',
    dataset: { cases: tickets },
    task: (ticket: string, { signal }) => classify(client, model, ticket, signal),
    scorers: [
      // A category is a class, so no judge is needed.
      exact({
        name: 'category',
        output: (classification: Classification) => classification.category,
        expected: (expected: Expected) => expected.category,
      }),
      // Only a reader can grade a free-text summary, so a second model does it.
      rubricJudge({
        name: 'summary',
        model: openaiModel({ client, model: JUDGE_MODEL }),
        rubric:
          'One sentence in English. States each problem of the customer in neutral words. Invents no fact: it adds nothing that the ticket does not say.',
        output: (classification: Classification) => classification.summary,
      }),
    ],
    trials: 3,
    verdict: 'majority',
    // Every case runs all its trials, so the trial pass rates of two models count the same trials.
    earlyStop: false,
  });
}
