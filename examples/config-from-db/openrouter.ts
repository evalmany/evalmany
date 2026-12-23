// The OpenRouter client of the eval, and where its HTTP calls go. One client serves every config, so
// one `fetch` and one cassette hold the replies of all of them.
//
//   replay  the cassette answers. No network, no key, no fee.
//   live    real calls. Needs OPENROUTER_API_KEY. Costs money.
//   record  live, and each reply goes into the cassette. Costs money.
import { fileURLToPath } from 'node:url';
import { type Cassette, recordingFetch, replayFetch } from '@trialkit/replay';
import { readCassette, writeCassette } from '@trialkit/replay/node';
import OpenAI from 'openai';

export type Mode = 'replay' | 'live' | 'record';

const CASSETTE = fileURLToPath(new URL('./cassette.json', import.meta.url));

function modelFetch(mode: Mode): typeof fetch & { close?(): Promise<void> } {
  if (mode === 'replay') {
    return replayFetch(readCassette(CASSETTE), {
      hint: 'Run `pnpm record` to rebuild the cassette (every call can cost money).',
    });
  }
  if (mode === 'live') return fetch;
  const cassette: Cassette = [];
  return recordingFetch(fetch, cassette, { save: () => writeCassette(CASSETTE, cassette) });
}

export function clientFor(mode: Mode) {
  // A dotenv file can put TRIALKIT_LIVE back, but it must not select the network while offline.
  if (process.env['TRIALKIT_OFFLINE'] === '1' && mode !== 'replay') {
    throw new Error(
      'TRIALKIT_OFFLINE=1: scripts/run-offline.mjs does not allow a live model call. Replay this example, or run it directly to call the models.',
    );
  }
  const { OPENROUTER_API_KEY } = process.env;
  const apiKey = mode === 'replay' ? 'replay' : OPENROUTER_API_KEY;
  if (!apiKey) throw new Error('A live or record run needs OPENROUTER_API_KEY.');
  const transport = modelFetch(mode);
  return {
    client: new OpenAI({
      apiKey,
      baseURL: 'https://openrouter.ai/api/v1',
      fetch: transport,
    }),
    closeRecording: transport.close,
  };
}
