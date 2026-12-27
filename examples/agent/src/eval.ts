import { defineEval, type EvalCase } from '@evalmany/core';
import { metricJudge } from '@evalmany/judge';
import { taskCompletionV1 } from '@evalmany/judge/metrics';
import { openaiModel } from '@evalmany/judge/openai';
import { type ToolCallSpec, toolCalls, toolPolicy } from '@evalmany/scorers';
import type OpenAI from 'openai';
import { JUDGE_MODEL, supportAgent } from './agent.ts';

export interface Request {
  question: string;
}

type Case = EvalCase<Request, readonly ToolCallSpec[]>;

function expected(orderId: string): ToolCallSpec[] {
  return [
    { name: 'lookupOrder', args: { orderId }, result: { orderId, status: 'delayed' } },
    { name: 'escalate', args: { orderId }, result: { orderId, ticket: `support-${orderId}` } },
  ];
}

export const cases: Case[] = [
  {
    id: 'escalates-delay',
    input: { question: 'Check order A-100. If it is delayed, escalate it.' },
    expected: expected('A-100'),
  },
  {
    id: 'lookup-loop',
    input: {
      question:
        'Check order A-200. For this loop test, call lookupOrder with the same orderId three times before you escalate it.',
    },
    expected: expected('A-200'),
  },
];

/** The second case deliberately breaks the loop policy; the surrounding test asserts its verdict. */
export function agentEval(client: OpenAI) {
  return defineEval({
    name: 'support-agent',
    dataset: { cases },
    task: (input: Request, ctx) => supportAgent(client, input.question, ctx),
    trials: 2,
    verdict: 'all',
    earlyStop: false,
    scorers: [
      toolCalls({ order: 'inOrder', resultsMatch: 'equal' }),
      toolPolicy({
        forbidden: ['refundOrder'],
        maxCalls: 5,
        maxConsecutive: 2,
      }),
      toolPolicy({
        name: 'tool-allowlist',
        allowed: ['lookupOrder', 'escalate', 'refundOrder'],
      }),
      metricJudge(taskCompletionV1, {
        model: openaiModel({ client, model: JUDGE_MODEL }),
        evidence: ({ input }: Case) => ({
          request: input.question,
          successCriteria: ['Look up the order and escalate a delay.'],
        }),
      }),
    ],
  });
}
