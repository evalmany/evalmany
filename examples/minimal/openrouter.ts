// The OpenRouter client of the eval, and where its HTTP calls go. The app step and the judge share
// this one client, so one `fetch` and one cassette serve both.
//
//   (default)          replay: `cassette.json` answers. No network, no key, no fee.
//   EVALMANY_LIVE=1    live: real calls. Needs OPENROUTER_API_KEY. Costs money.
//   EVALMANY_RECORD=auto  replay known calls and pay for misses only.
//   EVALMANY_RECORD=1     refresh each request (`pnpm record`). Every call can cost money.
//   EVALMANY_OFFLINE=1 replay, even when live or record is also set. `scripts/run-offline.mjs` sets this
//                      and clears the other two. A dotenv file loaded later cannot turn live calls back on.
import { fileURLToPath } from 'node:url';
import { type CassetteFetchOptions, cassetteFetch } from '@evalmany/replay/node';
import OpenAI from 'openai';

const CASSETTE = fileURLToPath(new URL('./cassette.json', import.meta.url));
const { EVALMANY_RECORD, EVALMANY_LIVE, EVALMANY_OFFLINE, OPENROUTER_API_KEY } = process.env;
let mode: CassetteFetchOptions['mode'] = 'replay';
if (EVALMANY_OFFLINE !== '1') {
  if (EVALMANY_RECORD === '1') mode = 'record';
  else if (EVALMANY_RECORD === 'auto') mode = 'auto';
  else if (EVALMANY_LIVE === '1') mode = 'live';
}

const replaying = mode === 'replay';
export const modelPrefix = replaying || mode === 'auto' ? `${mode}:` : '';

const paidFetch: typeof fetch = (input, init) => {
  // Offline wins even when a dotenv load later sets the live switches back to 1.
  if (process.env['EVALMANY_OFFLINE'] === '1') {
    throw new Error(
      'EVALMANY_OFFLINE=1: scripts/run-offline.mjs does not allow a live model call. Run the example directly with EVALMANY_LIVE=1.',
    );
  }
  const record = process.env['EVALMANY_RECORD'];
  if (process.env['EVALMANY_LIVE'] !== '1' && record !== '1' && record !== 'auto') {
    throw new Error(
      'A live model call needs EVALMANY_LIVE=1, EVALMANY_RECORD=auto (misses), or EVALMANY_RECORD=1 (refresh). scripts/run-offline.mjs clears these switches.',
    );
  }
  return fetch(input, init);
};

const apiKey = replaying ? 'replay' : OPENROUTER_API_KEY;
if (!apiKey) throw new Error('A live, auto or record run needs OPENROUTER_API_KEY.');

const transport = cassetteFetch({
  mode,
  path: CASSETTE,
  fetch: replaying ? undefined : paidFetch,
  hint: 'Use EVALMANY_RECORD=auto with `pnpm test` to fill gaps or `pnpm record` to refresh.',
});
export const closeRecording = transport.close;

export const client = new OpenAI({
  apiKey,
  baseURL: 'https://openrouter.ai/api/v1',
  fetch: transport,
});
