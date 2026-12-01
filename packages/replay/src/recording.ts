import { infrastructureError } from '@trialkit/core';
import { optionNames } from '@trialkit/core/internal';
import { errorMessage, isPlainObject } from '@trialkit/core/util';
import {
  type Cassette,
  type CassetteEntry,
  type CassetteRequest,
  type CassetteResponse,
  indexCassette,
  nextResponse,
} from './cassette.js';
import { normalizeNumbers } from './json.js';
import { MAX_DRAIN_MS, MAX_STREAM_BYTES } from './limits.js';
import {
  checkFunction,
  headerNames,
  optionsObject,
  recordingMode,
  redactedNames,
} from './options.js';
import { orderedRequests } from './request.js';
import { responseFrom } from './response.js';

type RecordingChunk =
  | { done: true; value?: Uint8Array | undefined }
  | { done: false; value: Uint8Array };

interface RecordingCassette {
  cassette: Cassette;
  rows: Cassette;
  positions: Map<string, { position: number; published: boolean }>;
}

export interface RecordingOptions {
  /**
   * The names of the request headers that make a request different: a recorded response answers
   * only a request that has the same value for each of them. The cassette keeps these values, so
   * the option refuses a header whose name can hold a credential: a name that holds
   * `authorization`, `cookie`, `key`, `password`, `secret`, `signature` or `token`, or that is
   * `auth` or `sig` (`x-goog-api-key`, `x-amz-security-token`; case, `_` and `-` do not count).
   * Use the same names when you replay. Default: no header. Then a header that changes between the
   * recording and the replay (`authorization`, `x-api-key`) and a header that an SDK adds
   * (`user-agent`, `x-stainless-retry-count`) do not change the request.
   */
  matchHeaders?: readonly string[] | undefined;
  /**
   * The names of the query parameters of the URL whose values the cassette must not keep. The
   * cassette keeps `REDACTED` as the value, and a replay with the same names finds the request
   * whatever the value is. A request whose URL has a parameter whose name can hold a credential
   * (the rule of `matchHeaders`: `key`, `api_key`, `client_secret`, `password`, `access_token`,
   * `sig`; case, `_` and `-` do not count) is refused, unless this option names the parameter. Use
   * the same names when you replay. Default: no parameter.
   */
  redactQuery?: readonly string[] | undefined;
  /**
   * `record` calls `fetch` and records every recordable response. `auto` replays the responses
   * that the cassette holds for a request once each, in order, and calls `fetch` for every further
   * call of that request, also for a request that the cassette does not hold; it records those
   * responses after the others. A cassette that `auto` made therefore has one response for each
   * call of the run, and `replayFetch` answers the same calls from it. Default: `record`.
   */
  mode?: 'record' | 'auto' | undefined;
  /**
   * Called with the cassette after each response that the cassette gets. Write the cassette here,
   * for example with `writeCassette` of `@trialkit/replay/node`, so that no recording is lost when
   * the run ends early. A streamed response calls it after its final chunk. The function can run
   * again before an earlier call has ended, when the app makes calls at the same time. A function
   * that throws, or rejects, fails the recorder closed with an infrastructure error and its cause.
   * JSON rejects immediately; streams reject at EOF. Later calls fail before upstream access.
   * Default: nothing is called.
   */
  save?: ((cassette: Cassette) => void | Promise<void>) | undefined;
}

const OPTIONS = optionNames<RecordingOptions>({
  matchHeaders: true,
  redactQuery: true,
  mode: true,
  save: true,
});

/**
 * Wraps `fetch` and adds each response that it gets to `cassette`, with its request. A JSON
 * response is recorded after `fetch` gets it. A response stream reaches its caller while it is
 * recorded, and its last read waits for the recording. In `auto` mode, a call that has an unused
 * recorded response gets it, and any other call goes to `fetch` and is recorded.
 *
 * It records a 2xx JSON response only when its body has no `error` member (an `error` that is
 * `null` does not count). It also records a 2xx SSE or chunked JSON response as text chunks and
 * headers. It records nothing else, so the caller retries an error response as it does in a live
 * run, and an error never replays for ever.
 *
 * An existing request gets its new response after its old ones. The first append to a seeded
 * request replaces its entry and response list. Read updated entries from the same cassette.
 * Give an empty cassette (`[]`) to record from scratch. Do not change the cassette while the
 * wrapper is in use, and give one wrapper to every client that records into the same cassette.
 */
export function recordingFetch(
  fetch: typeof globalThis.fetch,
  cassette: Cassette,
  options?: RecordingOptions,
): typeof globalThis.fetch {
  const who = 'recordingFetch';
  checkFunction(fetch, 'fetch', who);
  const {
    matchHeaders,
    redactQuery,
    mode: modeOption,
    save: saveOption,
  } = optionsObject(options, who, OPTIONS);
  const names = headerNames(matchHeaders, who);
  const redacted = redactedNames(redactQuery, who);
  const mode = recordingMode(modeOption, who);
  if (saveOption !== undefined) checkFunction(saveOption, 'save', who);
  let saveFailure: Error | undefined;
  const persist = saveOption as RecordingOptions['save'];
  const save: RecordingOptions['save'] =
    persist === undefined
      ? undefined
      : async (changed) => {
          if (saveFailure !== undefined) throw saveFailure;
          try {
            await persist(changed);
          } catch (cause) {
            saveFailure ??= infrastructureError(
              `recordingFetch: save failed: ${errorMessage(cause)}; fix the save callback and create a new recorder before retrying.`,
              { cause },
            );
            throw saveFailure;
          }
        };
  const { rows, index: snapshot } = indexCassette(cassette, who);
  const positions: RecordingCassette['positions'] = new Map();
  for (const key of snapshot.entries.keys()) {
    positions.set(key, { position: positions.size, published: false });
  }
  const state = { cassette, rows, positions };
  const served = mode === 'auto' ? new Map<string, number>() : undefined;

  const read = orderedRequests(names, redacted, who, ({ request, key, input, init }) => {
    if (saveFailure !== undefined) throw saveFailure;
    if (served !== undefined) {
      const recorded = nextResponse(snapshot.entries.get(key)?.responses, served, key);
      if (recorded !== undefined) return { request, key, recorded, input, init };
      // The call goes to the network, and its response becomes the next one of the entry. Count it
      // as served now: a repeat of this call in the same run is another call, and the cassette
      // must hold one response for each, as `replayFetch` serves them.
      served.set(key, (served.get(key) ?? 0) + 1);
    }
    return { request, key, recorded: undefined, input, init };
  });

  return async (input, init) => {
    if (saveFailure !== undefined) throw saveFailure;
    const {
      request,
      key,
      recorded,
      input: upstreamInput,
      init: upstreamInit,
    } = await read(input, init);
    if (recorded !== undefined) return responseFrom(recorded);
    if (saveFailure !== undefined) throw saveFailure;
    const signal = upstreamInit.signal ?? undefined;
    signal?.throwIfAborted();
    const response = await fetch(upstreamInput, upstreamInit);
    return recordResponse(response, request, key, state, save, signal);
  };
}

/** Adds a response to its entry, and saves the changed cassette. */
async function addResponse(
  state: RecordingCassette,
  key: string,
  request: CassetteRequest,
  response: CassetteResponse,
  save: RecordingOptions['save'],
): Promise<void> {
  const { cassette, rows, positions } = state;
  const target = positions.get(key);
  if (target === undefined) {
    const position = rows.length;
    const entry = { request, responses: [response] };
    cassette[position] = entry;
    rows.push(entry);
    positions.set(key, { position, published: true });
  } else {
    const entry = rows[target.position] as CassetteEntry;
    entry.responses.push(response);
    if (!target.published) {
      cassette[target.position] = entry;
      target.published = true;
    }
  }
  await save?.(cassette);
}

/** Records one response, or returns it unchanged when the cassette cannot keep it. */
async function recordResponse(
  response: Response,
  request: CassetteRequest,
  key: string,
  state: RecordingCassette,
  save: RecordingOptions['save'],
  signal: AbortSignal | undefined,
): Promise<Response> {
  if (response.ok && response.body !== null && isTextStream(response.headers.get('content-type'))) {
    return recordStream(response, request, key, state, save, signal);
  }
  const recorded = await recordable(response);
  if (recorded !== undefined) {
    await addResponse(state, key, request, recorded, save);
  }
  return response;
}

/**
 * Records a stream on a cloned body. The returned body exposes a save failure at its end, while
 * the caller receives every chunk as it arrives.
 */
function recordStream(
  response: Response,
  request: CassetteRequest,
  key: string,
  state: RecordingCassette,
  save: RecordingOptions['save'],
  signal: AbortSignal | undefined,
): Response {
  const capture = new AbortController();
  const abort = () => capture.abort(signal?.reason);
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  const captured = streamRecord(response.clone(), capture.signal);
  const recording = captured
    .then(async (recorded) => {
      await addResponse(state, key, request, recorded, save);
    })
    .finally(() => signal?.removeEventListener('abort', abort));
  return responseAfterRecording(response, captured, recording, (reason) => capture.abort(reason));
}

/** Reads one cloned response body into its text chunks and headers. */
async function streamRecord(response: Response, signal: AbortSignal): Promise<CassetteResponse> {
  if (response.body === null) throw new Error('A streamed response has no body.');
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  const chunks: string[] = [];
  let size = 0;
  let complete = false;
  try {
    while (true) {
      const next = await readRecordingChunk(reader, signal);
      signal.throwIfAborted();
      if (next.done) break;
      size += next.value.byteLength;
      if (size > MAX_STREAM_BYTES) {
        throw infrastructureError(
          'recordingFetch: stream exceeds the 16 MiB decoded-response cap; the cassette was not saved. Re-record the response.',
        );
      }
      chunks.push(decoder.decode(next.value, { stream: true }));
    }
    complete = true;
    const last = decoder.decode();
    if (last !== '') chunks.push(last);
  } finally {
    if (!complete) void reader.cancel(signal.reason).catch(() => undefined);
    reader.releaseLock();
  }
  return {
    status: response.status,
    headers: { 'content-type': response.headers.get('content-type') ?? '' },
    chunks,
  };
}

/** Abort a pending read even when an injected upstream ignores the request signal. */
function readRecordingChunk(reader: ReadableStreamDefaultReader<Uint8Array>, signal: AbortSignal) {
  const pending = Promise.withResolvers<RecordingChunk>();
  const abort = () => {
    void reader.cancel(signal.reason).catch(() => undefined);
    pending.reject(signal.reason);
  };
  if (signal.aborted) {
    abort();
    return pending.promise;
  }
  signal.addEventListener('abort', abort, { once: true });
  void reader.read().then(
    (next) => {
      signal.removeEventListener('abort', abort);
      pending.resolve(next);
    },
    (error: unknown) => {
      signal.removeEventListener('abort', abort);
      pending.reject(error);
    },
  );
  return pending.promise;
}

/** Holds the end of a response body until its recording and save have ended. */
function responseAfterRecording(
  response: Response,
  captured: Promise<CassetteResponse>,
  recording: Promise<void>,
  abort: (reason: Error) => void,
): Response {
  if (response.body === null) return response;
  const reader = response.body.getReader();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      // Persistence errors wait for EOF; capture errors can stop a pending upstream read.
      void recording.catch(() => undefined);
      void captured.catch((error: unknown) => {
        void reader.cancel(error).catch(() => undefined);
        controller.error(error);
      });
    },
    async pull(controller) {
      try {
        const next = await reader.read();
        if (!next.done) {
          controller.enqueue(next.value);
          return;
        }
        await recording;
        controller.close();
      } catch (error) {
        controller.error(error);
      }
    },
    async cancel(reason) {
      const timer = setTimeout(() => {
        abort(
          infrastructureError(
            'recordingFetch: stream exceeded the 30 s early-close drain cap; the cassette was not saved. Re-record the response.',
          ),
        );
      }, MAX_DRAIN_MS);
      try {
        await Promise.all([reader.cancel(reason), recording]);
      } finally {
        clearTimeout(timer);
      }
    },
  });
  return withLiveMetadata(
    new Response(body, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    }),
    { url: response.url, type: response.type, redirected: response.redirected },
  );
}

/** Retain exposed upstream metadata on a body wrapper and every native clone of that wrapper. */
function withLiveMetadata(
  response: Response,
  metadata: Pick<Response, 'url' | 'type' | 'redirected'>,
): Response {
  const clone = response.clone.bind(response);
  Object.defineProperties(response, {
    url: { value: metadata.url },
    type: { value: metadata.type },
    redirected: { value: metadata.redirected },
    clone: { value: () => withLiveMetadata(clone(), metadata) },
  });
  return response;
}

/**
 * The part of a response that the cassette keeps, or `undefined` for a response that it does not
 * record. It reads a copy of the body, so that the caller gets the response with its body unread.
 */
async function recordable(response: Response): Promise<CassetteResponse | undefined> {
  if (!(response.ok && isJson(response.headers.get('content-type')))) return undefined;
  let body: unknown;
  try {
    const bytes = await response.clone().arrayBuffer();
    body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    // A body that is not JSON, or one that the network cut off: the caller sees it when it reads.
    return undefined;
  }
  // Some servers send an error with status 200. A recorded error would replay for ever.
  if (carriesError(body)) return undefined;
  return { status: response.status, body: normalizeNumbers(body) };
}

/** True for an SSE or newline-delimited JSON media type. */
function isTextStream(contentType: string | null): boolean {
  const type = mediaType(contentType);
  return (
    type === 'text/event-stream' ||
    type === 'application/x-ndjson' ||
    type === 'application/ndjson' ||
    type === 'application/json-seq'
  );
}

/** True for a JSON object with an `error` member that is not `null`. */
function carriesError(body: unknown): boolean {
  if (!isPlainObject(body)) return false;
  const { error } = body;
  return error !== undefined && error !== null;
}

/** True for `application/json` and the types that end in `+json`, with or without parameters. */
function isJson(contentType: string | null): boolean {
  const type = mediaType(contentType);
  return type === 'application/json' || type.endsWith('+json');
}

/** The lower-case media type without parameters. */
function mediaType(contentType: string | null): string {
  return (contentType ?? '').split(';', 1)[0]?.trim().toLowerCase() ?? '';
}
