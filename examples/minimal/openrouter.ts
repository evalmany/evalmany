// The OpenRouter client of the eval, and where its HTTP calls go. The app step and the judge share
// this one client, so one `fetch` and one cassette serve both.
//
//   (default)          replay: `cassette.json` answers. No network, no key, no fee.
//   TRIALKIT_LIVE=1    live: real calls. Needs OPENROUTER_API_KEY. Costs money.
//   TRIALKIT_RECORD=1  replay known calls, and record each miss in `cassette.json` (`pnpm record`). Costs money for misses.
//   TRIALKIT_OFFLINE=1 replay, even when live or record is also set. `scripts/run-offline.mjs` sets this
//                      and clears the other two. A dotenv file loaded later cannot turn live calls back on.
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { type Cassette, recordingFetch, replayFetch } from '@trialkit/replay';
import { readCassette, writeCassette } from '@trialkit/replay/node';
import OpenAI from 'openai';

const CASSETTE = fileURLToPath(new URL('./cassette.json', import.meta.url));
const { TRIALKIT_RECORD, TRIALKIT_LIVE, TRIALKIT_OFFLINE, OPENROUTER_API_KEY } = process.env;
const offline = TRIALKIT_OFFLINE === '1';
const record = !offline && TRIALKIT_RECORD === '1';
const live = !offline && TRIALKIT_LIVE === '1';

/** True when the cassette answers, so no call leaves this machine. */
export const replaying = !(record || live);

function paidFetch(): typeof fetch {
  return (input, init) => {
    // Offline wins even when a dotenv load later sets the live switches back to 1.
    if (process.env['TRIALKIT_OFFLINE'] === '1') {
      throw new Error(
        'TRIALKIT_OFFLINE=1: scripts/run-offline.mjs does not allow a live model call. Run the example directly with TRIALKIT_LIVE=1.',
      );
    }
    if (process.env['TRIALKIT_LIVE'] !== '1' && process.env['TRIALKIT_RECORD'] !== '1') {
      throw new Error(
        'A live model call needs TRIALKIT_LIVE=1, or TRIALKIT_RECORD=1 to record a miss. scripts/run-offline.mjs clears both.',
      );
    }
    return fetch(input, init);
  };
}

function modelFetch(): typeof fetch & { close?(): Promise<void> } {
  if (replaying) {
    return replayFetch(readCassette(CASSETTE), { hint: 'Run `pnpm record` to record again.' });
  }
  const transport = paidFetch();
  if (!record) return transport;
  const cassette: Cassette = existsSync(CASSETTE) ? readCassette(CASSETTE) : [];
  return recordingFetch(transport, cassette, {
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
