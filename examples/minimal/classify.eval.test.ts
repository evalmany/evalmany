// pnpm test                                     # a fake model: no network, no fee
// TRIALKIT_LIVE=1 OPENAI_API_KEY=... pnpm test  # a real model; it costs money
import { defineEval } from '@trialkit/core';
import { exact } from '@trialkit/scorers';
import { evalSuite } from '@trialkit/vitest';
import OpenAI from 'openai';
import { fakeOpenAI } from './fake-openai.ts';
import { classify } from './src/classify.ts';

const live = process.env.TRIALKIT_LIVE === '1' && process.env.OPENAI_API_KEY;
const fake = { charged: 'billing', error: 'bug' }; // the fake model answers by keyword
const client = live
  ? new OpenAI()
  : fakeOpenAI(
      (ticket) => Object.entries(fake).find(([word]) => ticket.includes(word))?.[1] ?? 'other',
    );

evalSuite(
  defineEval({
    name: 'classify',
    dataset: {
      id: 'tickets-v1',
      cases: [
        { id: 'double-charge', input: 'I was charged twice.', expected: 'billing' },
        { id: 'crash', input: 'I see an error on upload.', expected: 'bug' },
        { id: 'thanks', input: 'Thanks, great product!', expected: 'other' },
      ],
    },
    subject: (ticket) => classify(client, 'gpt-4.1-mini', ticket),
    scorers: [exact()],
    policy: { attempts: 3, verdict: 'majority' },
  }),
);
