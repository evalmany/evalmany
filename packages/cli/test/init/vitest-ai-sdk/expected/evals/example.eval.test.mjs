import { existsSync } from 'node:fs';
import { aiSdkModel } from '@trialkit/judge/ai-sdk';
import { recordingFetch, replayFetch } from '@trialkit/replay';
import { readCassette, writeCassette } from '@trialkit/replay/node';
import { describeEval } from '@trialkit/vitest';
import { createGateway } from 'ai';
import { afterAll, expect } from 'vitest';

const MODEL = 'openai/gpt-4.1-mini';
const CASSETTE = 'evals/cassette.json';
const record = process.env.TRIALKIT_RECORD === '1';
if (!(record || existsSync(CASSETTE))) {
  throw new Error(
    `${CASSETTE} is missing: run with TRIALKIT_RECORD=1 and AI_GATEWAY_API_KEY to record it.`,
  );
}
const cassette = existsSync(CASSETTE) ? readCassette(CASSETTE) : [];
const recorder = record
  ? recordingFetch(fetch, cassette, { mode: 'auto', save: () => writeCassette(CASSETTE, cassette) })
  : undefined;
if (recorder) afterAll(recorder.close);
const modelFetch =
  recorder ?? replayFetch(cassette, { hint: 'Run with TRIALKIT_RECORD=1 to record it.' });
const apiKey = record ? process.env.AI_GATEWAY_API_KEY : 'replay';
if (!apiKey) throw new Error('A recording or live run needs AI_GATEWAY_API_KEY.');
const gateway = createGateway({ apiKey, fetch: modelFetch });
const client = aiSdkModel({ model: gateway(MODEL) });
async function classify(ticket, signal) {
  const prompt = `Classify this ticket as billing, bug, or other. Return only the label: ${ticket}`;
  const result = await client.generate({ messages: [{ role: 'user', content: prompt }] }, signal);
  return result.text.trim();
}

describeEval(
  'example',
  {
    task: (ticket, { signal }) => classify(ticket, signal),
    trials: 3,
    verdict: 'majority',
    earlyStop: false,
    labels: { model: `${record ? '' : 'replay:'}gateway:${MODEL}` },
  },
  (it) => {
    it('double-charge', { tags: ['regression'] }, async ({ run }) => {
      expect(await run('I was charged twice.')).toBe('billing');
    });
  },
);
