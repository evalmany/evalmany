const { describeEval } = require('@evalmany/jest');
const { afterAll, expect } = require('@jest/globals');
const OpenAI = require('openai');
const { existsSync } = require('node:fs');
const { recordingFetch, replayFetch } = require('@evalmany/replay');
const { readCassette, writeCassette } = require('@evalmany/replay/node');

const MODEL = 'z-ai/glm-5.3-flash';
// Replay is offline. With OPENROUTER_API_KEY, EVALMANY_RECORD=auto adds missing replies (paid misses); EVALMANY_RECORD=1 refreshes requests in this run (every call can cost money on every run).
const CASSETTE = 'evals/cassette.json';
const setting = process.env.EVALMANY_RECORD;
const recording = setting === '1' ? 'record' : 'replay';
const mode = setting === 'auto' ? 'auto' : recording;
const prefix = mode === 'record' ? '' : `${mode}:`;
const hint =
  'Set OPENROUTER_API_KEY and use EVALMANY_RECORD=auto for gaps or EVALMANY_RECORD=1 for a refresh. Real calls can cost money.';
const exists = existsSync(CASSETTE);
if (mode === 'replay' && !exists) throw new Error(`${CASSETTE} is missing. ${hint}`);
const cassette = exists ? readCassette(CASSETTE) : [];
const recorder =
  mode === 'replay'
    ? undefined
    : recordingFetch(fetch, cassette, { mode, save: () => writeCassette(CASSETTE, cassette) });
if (recorder) afterAll(recorder.close);
const modelFetch = recorder ?? replayFetch(cassette, { hint });
const apiKey = mode === 'replay' ? 'replay' : process.env.OPENROUTER_API_KEY;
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
    labels: { model: `${prefix}openrouter:${MODEL}` },
  },
  (it) => {
    it('routes-billing', { tags: ['regression'] }, async ({ run }) => {
      expect(await run('I was charged twice.')).toBe('billing');
    });
  },
);
