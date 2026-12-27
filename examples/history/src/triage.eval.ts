import { defineEval, rate, tag } from '@evalmany/core';
import { exact } from '@evalmany/scorers';
import { type Category, classify, type Revision } from './classify.ts';
import { tickets } from './tickets.ts';

export const EVAL_NAME = 'history-triage';
export const MODEL_LABEL = 'local:rule-router';

export function triageEval(revision: Revision) {
  return defineEval({
    name: EVAL_NAME,
    dataset: { id: 'support-tickets', cases: tickets },
    task: (ticket: string): Category => classify(ticket, revision),
    scorers: [exact({ name: 'category' })],
    checks: [rate({ name: 'regression-cases', where: tag('regression') }).atLeast(1)],
    trials: 3,
    verdict: 'majority',
    earlyStop: false,
  });
}
