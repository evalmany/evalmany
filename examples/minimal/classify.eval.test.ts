// pnpm test                                            # a fake model: no network, no fee
// TRIALKIT_LIVE=1 OPENROUTER_API_KEY=... pnpm test    # DeepSeek V4.1 Flash on OpenRouter; under a cent
// TRIALKIT_MODEL=typesafe/jev-router TRIALKIT_LIVE=1 ...  # any OpenRouter model id
import { defineEval } from '@trialkit/core';
import { exact } from '@trialkit/scorers';
import { evalSuite } from '@trialkit/vitest';
import OpenAI from 'openai';
import { fakeOpenAI } from './fake-openai.ts';
import { classify } from './src/classify.ts';

const live = process.env.TRIALKIT_LIVE === '1';
const model = process.env.TRIALKIT_MODEL ?? 'deepseek/deepseek-v4.1-flash';
const fake = { charged: 'billing', error: 'bug' }; // the fake model answers by keyword
const client = live
  ? new OpenAI({ baseURL: 'https://openrouter.ai/api/v1', apiKey: process.env.OPENROUTER_API_KEY })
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
    subject: (ticket) => classify(client, model, ticket),
    scorers: [exact()],
    policy: { attempts: 3, verdict: 'majority' },
  }),
);
