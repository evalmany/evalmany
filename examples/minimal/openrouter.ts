// The OpenRouter client of the eval, and where its HTTP calls go. The app step and the judge share
// this one client, so one `fetch` and one cassette serve both.
//
//   (default)          replay: `cassette.json` answers. No network, no key, no fee.
//   TRIALKIT_LIVE=1    live: real calls. Needs OPENROUTER_API_KEY. Costs money.
//   TRIALKIT_RECORD=1  replay known calls, and record each miss in `cassette.json` (`pnpm record`). Costs money for misses.
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { type Cassette, recordingFetch, replayFetch } from '@trialkit/replay';
import { readCassette, writeCassette } from '@trialkit/replay/node';
import OpenAI from 'openai';

const CASSETTE = fileURLToPath(new URL('./cassette.json', import.meta.url));
const { TRIALKIT_RECORD, TRIALKIT_LIVE, OPENROUTER_API_KEY } = process.env;
const record = TRIALKIT_RECORD === '1';

/** True when the cassette answers, so no call leaves this machine. */
export const replaying = !record && TRIALKIT_LIVE !== '1';

function modelFetch(): typeof fetch & { close?(): Promise<void> } {
  if (replaying) {
    return replayFetch(readCassette(CASSETTE), { hint: 'Run `pnpm record` to record again.' });
  }
  if (!record) return fetch;
  const cassette: Cassette = existsSync(CASSETTE) ? readCassette(CASSETTE) : [];
  return recordingFetch(fetch, cassette, {
    mode: 'auto',
    save: () => writeCassette(CASSETTE, cassette),
  });
}

const apiKey = replaying ? 'replay' : OPENROUTER_API_KEY;
if (!apiKey) throw new Error('A live or record run needs OPENROUTER_API_KEY.');

const transport = modelFetch();
export const closeRecording = transport.close;

export const client = new OpenAI({
  apiKey,
  baseURL: 'https://openrouter.ai/api/v1',
  fetch: transport,
});
