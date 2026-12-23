// The OpenRouter client of one model, and where its HTTP calls go. The task and the judge that grades
// it share the client, so one `fetch` and one cassette serve both.
//
//   replay  the cassette answers. No network, no key, no fee.
//   live    real calls. Needs OPENROUTER_API_KEY. Costs money.
//   record  live, and each reply goes into the cassette. Costs money.
import { type Cassette, recordingFetch, replayFetch } from '@trialkit/replay';
import { readCassette, writeCassette } from '@trialkit/replay/node';
import OpenAI from 'openai';

export type Mode = 'replay' | 'live' | 'record';

function modelFetch(
  mode: Mode,
  cassettePath: string,
  set: string,
): typeof fetch & { close?(): Promise<void> } {
  if (mode === 'replay') {
    return replayFetch(readCassette(cassettePath), {
      hint: `Run \`pnpm record --set ${set}\` to rebuild the set (every call can cost money).`,
    });
  }
  if (mode === 'live') return fetch;
  const cassette: Cassette = [];
  return recordingFetch(fetch, cassette, { save: () => writeCassette(cassettePath, cassette) });
}

export function clientFor(mode: Mode, cassettePath: string, set: string) {
  // A dotenv file can put TRIALKIT_LIVE back, but it must not select the network while offline.
  if (process.env['TRIALKIT_OFFLINE'] === '1' && mode !== 'replay') {
    throw new Error(
      'TRIALKIT_OFFLINE=1: scripts/run-offline.mjs does not allow a live model call. Replay this example, or run it directly to call the models.',
    );
  }
  const { OPENROUTER_API_KEY } = process.env;
  const apiKey = mode === 'replay' ? 'replay' : OPENROUTER_API_KEY;
  if (!apiKey) throw new Error('A live or record run needs OPENROUTER_API_KEY.');
  const transport = modelFetch(mode, cassettePath, set);
  return {
    client: new OpenAI({
      apiKey,
      baseURL: 'https://openrouter.ai/api/v1',
      fetch: transport,
    }),
    closeRecording: transport.close,
  };
}
