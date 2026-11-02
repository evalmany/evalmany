// Record and replay of model calls at the HTTP layer: a whole eval runs in CI with no model calls
// and no fees.
//
// A cassette is one JSON file. For each request body it holds the response bodies that the server
// gave, in the order of the calls. `recordingFetch` wraps the real `fetch` and writes the file during
// a real run. `replayFetch` serves the file back. Give either one to the app's real SDK client (the
// `fetch` option of `modelFromEnv`): the request builder, the SDK and the parser still run, and only
// the network is replaced.
//
// A request finds its replies by the SHA-256 of its body, so a replay only answers the exact request
// that was recorded. A changed prompt, model or judge rubric is a different request: it gets HTTP 404
// until someone records again.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, relative, sep } from 'node:path';
import { canonicalJson, isPlainObject, sha256Hex } from '@trialkit/core/util';
import type { Fetch } from '../src/model.ts';

/** What a cassette holds for one request. */
export interface CassetteEntry {
  /** The model name in the request. For a reader; replay does not use it. */
  model: string;
  /** The last user message of the request, for example the ticket. For a reader; replay does not use it. */
  lastUserMessage: string;
  /** The response bodies, in the order of the calls. */
  responses: unknown[];
}

/** `sha256:<hex of the request body as canonical JSON>` → what the server answered. */
export type Cassette = Record<string, CassetteEntry>;

/** The part of a chat request that a cassette reads. The SDK builds the request, so its shape is known. */
interface ChatRequest {
  model?: string;
  messages?: { role: string; content?: unknown }[];
}

/** A request, as a cassette sees it. */
interface Call {
  key: string;
  model: string;
  lastUserMessage: string;
}

/** The key of a request body: the SHA-256 of its canonical JSON (sorted keys, no white space). */
export async function requestKey(body: string): Promise<string> {
  return `sha256:${await sha256Hex(canonicalJson(JSON.parse(body)))}`;
}

/** Reads the request that the SDK sends: its key, and the parts that a reader of the file needs. */
async function readCall(init: RequestInit | undefined): Promise<Call> {
  const body = init?.body;
  if (typeof body !== 'string') {
    throw new TypeError('cassette: the request body is not a JSON string');
  }
  const { model = '', messages = [] } = JSON.parse(body) as ChatRequest;
  const content = messages.findLast((message) => message.role === 'user')?.content;
  return {
    key: await requestKey(body),
    model,
    lastUserMessage: typeof content === 'string' ? content : JSON.stringify(content ?? ''),
  };
}

/**
 * Wraps `realFetch` and writes the cassette at `path` after each successful response (2xx JSON). A
 * recording replaces the file: it holds only the requests of this run. A response with another
 * status goes to the caller and is not recorded, so the SDK retries as in a live run. A 2xx
 * response whose body has an `error` field is not recorded either: some servers send an error with
 * status 200, and a recorded error would replay for ever. Streams are not recorded.
 */
export function recordingFetch(path: string, realFetch: Fetch = fetch): Fetch {
  const cassette: Cassette = {};
  return async (input, init) => {
    const { key, model, lastUserMessage } = await readCall(init);
    const response = await realFetch(input, init);
    const body: unknown = response.ok
      ? await response
          .clone()
          .json()
          .catch(() => undefined)
      : undefined;
    const isError = carriesError(body);
    if (body !== undefined && !isError) {
      const entry = cassette[key] ?? { model, lastUserMessage, responses: [] };
      entry.responses.push(body);
      cassette[key] = entry;
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, `${JSON.stringify(cassette, null, 2)}\n`);
    }
    return response;
  };
}

/** True for a JSON object with an `error` member that is not `null`. */
function carriesError(body: unknown): boolean {
  if (!isPlainObject(body)) return false;
  const { error } = body;
  return error !== undefined && error !== null;
}

/**
 * Serves the cassette at `path`: the responses of a request in the order of the calls, and again
 * from the first one when the calls pass the recorded count. A request that the cassette does not
 * hold, and a cassette that does not exist, get HTTP 404 with a message that says to record again.
 * It never calls the network.
 */
export function replayFetch(path: string): Fetch {
  // The path from the working directory, with `/` on every system, for messages.
  const name = relative(process.cwd(), path).split(sep).join('/');
  const cassette = loadCassette(path, name);
  const served = new Map<string, number>();
  return async (_input, init) => {
    const call = await readCall(init);
    const responses = cassette?.[call.key]?.responses ?? [];
    if (responses.length === 0) return notRecorded(name, cassette !== undefined, call);
    const count = served.get(call.key) ?? 0;
    served.set(call.key, count + 1);
    return jsonResponse(200, responses[count % responses.length]);
  };
}

/** Returns nothing when the file does not exist. */
function loadCassette(path: string, name: string): Cassette | undefined {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  try {
    return JSON.parse(text) as Cassette;
  } catch (error) {
    throw new Error(`cassette ${name} is not valid JSON: ${(error as Error).message}`);
  }
}

/** The 404 for a request without a recorded reply. The message names the cassette and the fix. */
function notRecorded(name: string, exists: boolean, { model, lastUserMessage }: Call): Response {
  const last = lastUserMessage.replace(/\s+/g, ' ').trim();
  const shown = last.length > 60 ? `${last.slice(0, 60)}…` : last;
  const problem = exists
    ? `has no recorded reply for this request (model ${model}, last message "${shown}"). The prompt, the model or the judge changed since the recording.`
    : 'does not exist.';
  const fix = 'Record again: run `pnpm record` (it calls real models and costs money).';
  return jsonResponse(404, { error: { message: `Cassette ${name} ${problem} ${fix}` } });
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}
