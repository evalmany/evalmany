const { describeEval } = require('@trialkit/jest');
const { afterAll, expect } = require('@jest/globals');
const OpenAI = require('openai');
const { existsSync } = require('node:fs');
const { recordingFetch, replayFetch } = require('@trialkit/replay');
const { readCassette, writeCassette } = require('@trialkit/replay/node');

const MODEL = 'z-ai/glm-5.3-flash';
const CASSETTE = 'evals/cassette.json';
const record = process.env.TRIALKIT_RECORD === '1';
if (!(record || existsSync(CASSETTE))) {
  throw new Error(
    `${CASSETTE} is missing: run with TRIALKIT_RECORD=1 and OPENROUTER_API_KEY to record it.`,
  );
}
const cassette = existsSync(CASSETTE) ? readCassette(CASSETTE) : [];
const recorder = record
  ? recordingFetch(fetch, cassette, { mode: 'auto', save: () => writeCassette(CASSETTE, cassette) })
  : undefined;
if (recorder) afterAll(recorder.close);
const modelFetch =
  recorder ?? replayFetch(cassette, { hint: 'Run with TRIALKIT_RECORD=1 to record it.' });
const apiKey = record ? process.env.OPENROUTER_API_KEY : 'replay';
if (!apiKey) throw new Error('A recording or live run needs OPENROUTER_API_KEY.');
// Change baseURL and MODEL to use another OpenAI-compatible provider.
const client = new OpenAI({ apiKey, baseURL: 'https://openrouter.ai/api/v1', fetch: modelFetch });
async function classify(ticket, signal) {
  const prompt = `Classify this ticket as billing, bug, or other. Return only the label: ${ticket}`;
  const result = await client.chat.completions.create(
    { model: MODEL, messages: [{ role: 'user', content: prompt }] },
    { signal },
  );
  return result.choices[0]?.message.content?.trim() ?? '';
}

describeEval(
  'example',
  {
    task: (ticket, { signal }) => classify(ticket, signal),
    trials: 3,
    verdict: 'majority',
    earlyStop: false,
    labels: { model: `${record ? '' : 'replay:'}openrouter:${MODEL}` },
  },
  (it) => {
    it('double-charge', { tags: ['regression'] }, async ({ run }) => {
      expect(await run('I was charged twice.')).toBe('billing');
    });
  },
);
