// The OpenAI client, pointed at a placeholder base URL.
// Recording sends the HTTP call to the local server and stores the placeholder URL.
// Replay answers from the cassette and does not use the network.
import { fileURLToPath } from 'node:url';
import { type Cassette, recordingFetch, replayFetch } from '@trialkit/replay';
import OpenAI from 'openai';
import { CYCLE_PROMPT, MODEL, OTHER_PROMPT } from './replies.ts';

export const PLACEHOLDER_ORIGIN = 'https://replay.invalid';
export const BASE_URL = `${PLACEHOLDER_ORIGIN}/v1`;

/** Not a credential. Replay does not send it, and the cassette does not keep the header. */
export const API_KEY = 'not-a-real-key';

/** The recording that `pnpm record` writes and `pnpm replay` reads. It is committed. */
export const CASSETTE = fileURLToPath(new URL('../cassettes/chat.json', import.meta.url));

export const HINT = [
  'Run `pnpm record` in examples/replay.',
  'It records the local server in src/backend.ts, not a hosted model.',
].join(' ');

export function createClient(fetchImpl: typeof fetch): OpenAI {
  return new OpenAI({
    apiKey: API_KEY,
    baseURL: BASE_URL,
    fetch: fetchImpl,
    // A missing recording is a 404. A retry would get the same 404.
    maxRetries: 0,
  });
}

/**
 * Sends a call the client made to `https://replay.invalid/...` to `origin` instead.
 * The cassette still sees the placeholder URL. The same rewrite is in examples/agent/src/client.ts:
 * each example stays copyable on its own.
 */
export function fetchLocal(origin: string): typeof fetch {
  return (input, init) => {
    // The OpenAI client passes the URL as a string. A Request would need its own body copy.
    if (typeof input !== 'string' && !(input instanceof URL)) {
      throw new TypeError(
        'The OpenAI client sends the URL as a string, and this call sent a Request.',
      );
    }
    const url = input instanceof URL ? input.href : input;
    if (!url.startsWith(`${PLACEHOLDER_ORIGIN}/`)) {
      throw new TypeError(
        `The recording fetch expected a URL under ${PLACEHOLDER_ORIGIN}, and it got ${url}.`,
      );
    }
    return fetch(`${origin}${url.slice(PLACEHOLDER_ORIGIN.length)}`, init);
  };
}

export async function ask(client: OpenAI, content: string, signal?: AbortSignal): Promise<string> {
  const completion = await client.chat.completions.create(
    { model: MODEL, messages: [{ role: 'user', content }] },
    signal === undefined ? undefined : { signal },
  );
  const text = completion.choices[0]?.message.content;
  if (typeof text !== 'string') throw new Error('The chat completion has no assistant content.');
  return text;
}

export interface Recording {
  client: OpenAI;
  cassette: Cassette;
  close(): Promise<void>;
}

/** A client that records into a new cassette. One wrapper owns that cassette. */
export function openRecording(
  origin: string,
  save?: (cassette: Cassette) => void | Promise<void>,
): Recording {
  const cassette: Cassette = [];
  const recorded =
    save === undefined
      ? recordingFetch(fetchLocal(origin), cassette)
      : recordingFetch(fetchLocal(origin), cassette, { save });
  return { client: createClient(recorded), cassette, close: recorded.close };
}

/** Records two replies for each scripted prompt, in order. */
export async function recordCalls(
  origin: string,
  save?: (cassette: Cassette) => void | Promise<void>,
): Promise<Cassette> {
  const { client, cassette, close } = openRecording(origin, save);
  let failure: { error: unknown } | undefined;
  try {
    await ask(client, CYCLE_PROMPT);
    await ask(client, CYCLE_PROMPT);
    await ask(client, OTHER_PROMPT);
    await ask(client, OTHER_PROMPT);
  } catch (error) {
    failure = { error };
  } finally {
    try {
      await close();
    } catch (cleanup) {
      failure = {
        error:
          failure === undefined
            ? cleanup
            : new AggregateError(
                [failure.error, cleanup],
                'Recording and cassette finalization failed',
                { cause: failure.error },
              ),
      };
    }
  }
  if (failure !== undefined) throw failure.error;
  return cassette;
}

/** A client that answers from `cassette` and never calls the network. */
export function replayClient(cassette: Cassette): OpenAI {
  return createClient(replayFetch(cassette, { hint: HINT }));
}
