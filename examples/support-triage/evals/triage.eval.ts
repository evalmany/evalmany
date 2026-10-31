// The eval definition: importing it runs nothing. Both the Vitest suite and the script use it.
import { createHash } from 'node:crypto';
import { type Dataset, defineEval, rate, type Scorer, tag } from '@trialkit/core';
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
const category: Scorer<string, Triage, Expected> = {
  name: 'category',
  version: '1',
  score: ({ output, evalCase }) => {
    const pass = output.category === evalCase.expected?.category;
    return {
      value: pass ? 1 : 0,
      pass,
      reason: `expected ${evalCase.expected?.category}, got ${output.category}`,
    };
  },
};

/** Partial credit: one step off is a pass with a lower value; the value feeds the score histogram. */
const priority: Scorer<string, Triage, Expected> = {
  name: 'priority',
  version: '1',
  score: ({ output, evalCase }) => {
    const distance = Math.abs(output.priority - (evalCase.expected?.priority ?? output.priority));
    return {
      value: 1 - distance / 3,
      pass: distance <= 1,
      reason: `expected P${evalCase.expected?.priority}, got P${output.priority}`,
    };
  },
};

/** `triage@1+3fa1c2`: the declared version and a hash of the text, so an unversioned edit still shows. */
export const promptLabel = `${TRIAGE_PROMPT.id}@${TRIAGE_PROMPT.version}+${createHash('sha256')
  .update(TRIAGE_PROMPT.system)
  .digest('hex')
  .slice(0, 6)}`;

export function triageEval(target: ModelTarget) {
  return defineEval({
    name: 'support-triage',
    dataset: tickets,
    // The production function, with the eval's signal and usage tracking.
    subject: async (ticket, ctx) => {
      const { triage, usage } = await triageTicket(ticket, { ...target, signal: ctx.signal });
      ctx.addUsage(usage);
      ctx.attach('triage', triage);
      return triage;
    },
    scorers: [category, priority],
    // A fixed number of trials, so pass rates compare across runs and models.
    policy: { attempts: 3, verdict: 'majority', earlyStop: false, errorRetries: 1 },
    checks: [
      rate({ name: 'no regressions', where: tag('regression') }).atLeast(1),
      rate({ name: 'overall', over: 'trials' }).atLeast(0.75),
    ],
  });
}

/** Labels that the history report groups by (model, prompt) and links back to code (commit). */
export function runLabels(
  target: ModelTarget,
  env: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  return {
    model: target.id,
    prompt: promptLabel,
    ...(env.GITHUB_SHA && { commit: env.GITHUB_SHA.slice(0, 7) }),
    ...(env.GITHUB_REF_NAME && { branch: env.GITHUB_REF_NAME }),
    env: env.CI ? 'ci' : 'local',
  };
}
