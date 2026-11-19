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

function modelFetch(mode: Mode, cassettePath: string): typeof fetch {
  if (mode === 'replay') {
    return replayFetch(readCassette(cassettePath), {
      hint: 'Run `pnpm record` to record again. For the routing set, run `pnpm record --set routing`.',
    });
  }
  if (mode === 'live') return fetch;
  const cassette: Cassette = [];
  return recordingFetch(fetch, cassette, { save: () => writeCassette(cassettePath, cassette) });
}

export function clientFor(mode: Mode, cassettePath: string): OpenAI {
  const { OPENROUTER_API_KEY } = process.env;
  const apiKey = mode === 'replay' ? 'replay' : OPENROUTER_API_KEY;
  if (!apiKey) throw new Error('A live or record run needs OPENROUTER_API_KEY.');
  return new OpenAI({
    apiKey,
    baseURL: 'https://openrouter.ai/api/v1',
    fetch: modelFetch(mode, cassettePath),
  });
}
