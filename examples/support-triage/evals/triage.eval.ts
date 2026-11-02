// The eval definition: importing it runs nothing. Both the Vitest suite and the script use it.
import { createHash } from 'node:crypto';
import {
  type Dataset,
  defineEval,
  type ModelClient,
  rate,
  type SetCheck,
  type TrialPolicy,
  tag,
} from '@trialkit/core';
import { rubricJudge } from '@trialkit/judge';
import { exact, numeric } from '@trialkit/scorers';
import type { ModelTarget } from '../src/model.ts';
import { type Category, TRIAGE_PROMPT, type Triage, triageTicket } from '../src/triage.ts';
// An import, not a file read: Vitest's `--changed` then reruns this eval when the dataset changes.
import dataset from './tickets.json' with { type: 'json' };

export interface Expected {
  category: Category;
  priority: Triage['priority'];
}

export const tickets = dataset as Dataset<string, Expected>;

/** Exact match: a category is a class, so no judge is needed. */
const category = exact({
  name: 'category',
  output: (triage: Triage) => triage.category,
  expected: (expected: Expected) => expected.category,
});

/** Partial credit: one step off is a pass with a lower value; the value feeds the score histogram. */
const priority = numeric({
  name: 'priority',
  tolerance: 1,
  scale: 3,
  output: (triage: Triage) => triage.priority,
  expected: (expected: Expected) => expected.priority,
});

/**
 * Only a reader can tell that a summary is faithful and invents nothing, so a model grades it. The
 * limit is the product rule: 15 words. The prompt asks for 12, because a model can go over a limit
 * by a few words (with a limit of 15 in the prompt, one model wrote 17).
 */
const SUMMARY_RUBRIC = [
  'The output is a summary of the support ticket in the input. It meets the rubric only when all three are true:',
  '1. It is faithful: it says what the customer reports or asks, and nothing that contradicts the ticket.',
  '2. It invents nothing: each amount, date, product name, cause and promise in it is also in the ticket.',
  '3. It has at most 15 words. Count the words.',
].join('\n');

/**
 * The `summary` judge: a model grades `output.summary` against `SUMMARY_RUBRIC`. `evals/calibration.ts`
 * checks it against human labels. The judge reads the ticket and the summary only. `expected` is an
 * object (the category and the priority), and a judge sends a string `expected` only, so it gets no
 * reference answer: the expected category and priority say nothing about a summary.
 */
export function summaryJudge(model: ModelClient) {
  return rubricJudge({
    name: 'summary',
    model,
    rubric: SUMMARY_RUBRIC,
    output: (triage: Pick<Triage, 'summary'>) => triage.summary,
    temperature: 0, // a model that rejects 0 (the gpt-5 models) needs this line removed
  });
}

/** `triage@1+3fa1c2`: the declared version and a hash of the text, so an unversioned edit still shows. */
export const promptLabel = `${TRIAGE_PROMPT.id}@${TRIAGE_PROMPT.version}+${createHash('sha256')
  .update(TRIAGE_PROMPT.system)
  .digest('hex')
  .slice(0, 6)}`;

/**
 * The scorers of the component eval and of the black-box eval: the same checks of the same dataset.
 * Without a `judge` there is no model call except the task's: category and priority only.
 */
export function triageScorers(judge?: ModelClient) {
  return judge ? [category, priority, summaryJudge(judge)] : [category, priority];
}

/** A fixed number of trials, so pass rates compare across runs and models. */
export const trialPolicy: TrialPolicy = {
  trials: 3,
  verdict: 'majority',
  earlyStop: false,
  errorRetries: 1,
};

/** Every case that is tagged `regression` must pass, and at least 75% of all trials must pass. */
export const checks: readonly SetCheck[] = [
  rate({ name: 'no regressions', where: tag('regression') }).atLeast(1),
  rate({ name: 'overall', over: 'trials' }).atLeast(0.75),
];

/** Without a `judge`, the eval has no model call except the task's: it still scores category and priority. */
export function triageEval(target: ModelTarget, judge?: ModelClient) {
  return defineEval({
    name: 'support-triage',
    dataset: tickets,
    // The production function, with the eval's signal and usage tracking.
    task: async (ticket, ctx) => {
      const { triage, usage } = await triageTicket(ticket, { ...target, signal: ctx.signal });
      ctx.addUsage(usage);
      ctx.attach('triage', triage);
      return triage;
    },
    scorers: triageScorers(judge),
    ...trialPolicy,
    checks,
  });
}

/** Labels that the history report groups by (model, prompt, judge) and links back to code (commit). */
export function runLabels(
  target: ModelTarget,
  judge?: ModelClient,
  env: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  return {
    model: target.id,
    prompt: promptLabel,
    ...(judge && { judge: judge.id }),
    ...ciLabels(env),
  };
}

/** The commit and the branch of the code that ran, and whether CI ran it. */
export function ciLabels(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const { GITHUB_SHA, GITHUB_REF_NAME, CI } = env;
  return {
    ...(GITHUB_SHA && { commit: GITHUB_SHA.slice(0, 7) }),
    ...(GITHUB_REF_NAME && { branch: GITHUB_REF_NAME }),
    env: CI ? 'ci' : 'local',
  };
}
