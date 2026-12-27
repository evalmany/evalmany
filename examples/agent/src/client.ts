import { fileURLToPath } from 'node:url';
import { type Cassette, recordingFetch, replayFetch } from '@evalmany/replay';
import { readCassette } from '@evalmany/replay/node';
import OpenAI from 'openai';

export const CASSETTE = fileURLToPath(new URL('../cassette.json', import.meta.url));
const ORIGIN = 'https://openrouter.ai';
const BASE_URL = `${ORIGIN}/api/v1`;

export function replayClient(): OpenAI {
  return new OpenAI({
    apiKey: 'replay',
    baseURL: BASE_URL,
    fetch: replayFetch(readCassette(CASSETTE), {
      hint: 'Run pnpm record:fake in examples/agent to restore the scripted recording.',
    }),
    maxRetries: 0,
  });
}

/**
 * Record the same URL for the real provider and the local server. The rewrite to `localOrigin` is
 * `fetchLocal` of examples/replay/src/session.ts: each example stays copyable on its own.
 */
export function recordingClient(apiKey: string, cassette: Cassette, localOrigin?: string) {
  const transport: typeof fetch =
    localOrigin === undefined
      ? fetch
      : (input, init) => {
          if (typeof input !== 'string' && !(input instanceof URL)) {
            throw new TypeError('Expected the OpenAI client to send a URL.');
          }
          const url = String(input);
          if (!url.startsWith(`${ORIGIN}/`)) throw new TypeError(`Unexpected URL: ${url}`);
          return fetch(`${localOrigin}${url.slice(ORIGIN.length)}`, init);
        };
  const record = recordingFetch(transport, cassette);
  return {
    client: new OpenAI({ apiKey, baseURL: BASE_URL, fetch: record, maxRetries: 0 }),
    closeRecording: record.close,
  };
}
