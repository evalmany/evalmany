import { infrastructureError } from '@trialkit/core';
import { optionNames } from '@trialkit/core/internal';
import { errorMessage, isPlainObject, misuseError } from '@trialkit/core/util';
import {
  type Cassette,
  type CassetteRequest,
  type CassetteResponse,
  indexCassette,
  nextResponse,
  type SeedSlot,
} from './cassette.js';
import { responseContentType } from './headers.js';
import { normalizeNumbers } from './json.js';
import { MAX_STREAM_BYTES } from './limits.js';
import {
  checkFunction,
  headerNames,
  optionsObject,
  recordingMode,
  redactedNames,
  redactedPaths,
} from './options.js';
import { listenForAbort, orderedRequests, type ReadRequest } from './request.js';
import { responseFrom } from './response.js';

type BodyReader = ReadableStreamDefaultReader<Uint8Array>;

interface Capture {
  request: CassetteRequest;
  signal: AbortSignal | undefined;
  reader: BodyReader | undefined;
  discarded: boolean;
  work?: Promise<void>;
}

interface RecordingCassette {
  cassette: Cassette;
  slots: Map<string, SeedSlot & { position: number; published: boolean }>;
  save: RecordingOptions['save'];
  pending: Set<Capture>;
  failure?: Error;
}

/** Options of `recordingFetch`. */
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
   * JSON paths of a JSON request body whose values the cassette must not keep: dot-separated keys
   * and array indexes, for example `metadata.request_id` or `messages.0.timestamp`. The cassette
   * keeps `REDACTED` as the value, and a replay with the same paths finds the request whatever the
   * value is. A path that the body does not have changes nothing, and a body that is not JSON is
   * not changed. A JSON body that a cassette keeps as text (nested deeper than 500 levels, with a
   * lone surrogate or a number that is not finite) cannot be redacted, so the recorder refuses
   * it while any path is set. Adding the option changes the request key: record again. Use the same
   * paths when you replay. Default: no path.
   */
  redactBody?: readonly string[] | undefined;
  /**
   * `record` calls `fetch` and records every recordable response. `auto` serves only replies
   * that the cassette held when the wrapper started, once each and in order. Further calls go
   * to `fetch` and append each recordable response for future wrappers. Default: `record`.
   */
  mode?: 'record' | 'auto' | undefined;
  /**
   * Called with the changed cassette after each append. Write it here, for example with
   * `writeCassette` of `@trialkit/replay/node`. Saves can overlap and do not delay the live
   * response. The recorder's `close()` awaits them. Default: nothing is called.
   */
  save?: ((cassette: Cassette) => void | Promise<void>) | undefined;
}

const OPTIONS = optionNames<RecordingOptions>({
  matchHeaders: true,
  redactQuery: true,
  redactBody: true,
  mode: true,
  save: true,
});

/**
 * Wraps `fetch` and records a separate branch of each eligible reply in the
 * background. Await `close()` after the last reply is read. It stops request preflight,
 * discards unfinished captures with an infrastructure error, and awaits saves without waiting on upstream.
 *
 * It records a 2xx JSON response only when its body has no `error` member (an `error` that is
 * `null` does not count), so a provider error in a whole JSON body never replays. It also records a
 * 2xx SSE, NDJSON or JSON-sequence response as text chunks and headers, without reading their
 * events. It records nothing else.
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
): typeof globalThis.fetch & { close(): Promise<void> } {
  return createRecordingFetch(fetch, cassette, options);
}

/** The Node setup uses the same close operation for capture cleanup and the final file write. */
export function createRecordingFetch(
  fetch: typeof globalThis.fetch,
  cassette: Cassette,
  options?: RecordingOptions,
  persist?: () => void,
): typeof globalThis.fetch & { close(): Promise<void> } {
  const who = 'recordingFetch';
  checkFunction(fetch, 'fetch', who);
  const {
    matchHeaders,
    redactQuery,
    redactBody,
    mode: modeOption,
    save: saveOption,
  } = optionsObject(options, who, OPTIONS);
  const names = headerNames(matchHeaders, who);
  const redacted = redactedNames(redactQuery, who);
  const redactedBody = redactedPaths(redactBody, who);
  const mode = recordingMode(modeOption, who);
  if (saveOption !== undefined) checkFunction(saveOption, 'save', who);
  const save = saveOption as RecordingOptions['save'];
  const slots = indexCassette(cassette, who, (entry, position) => ({
    entry,
    position,
    published: false,
    seedLimit: mode === 'auto' ? entry.responses.length : 0,
    next: 0,
  }));
  const state: RecordingCassette = { cassette, slots, save, pending: new Set() };
  const stopPreflight = new AbortController();
  let closing: Promise<void> | undefined;
  let finished = false;

  function checkOpen(): void {
    if (state.failure !== undefined) throw state.failure;
    stopPreflight.signal.throwIfAborted();
  }

  const dispatch = orderedRequests(
    names,
    redacted,
    redactedBody,
    who,
    (prepared) => {
      checkOpen();
      const recorded = mode === 'auto' ? nextResponse(slots.get(prepared.key)) : undefined;
      if (recorded === undefined) return send(prepared);
      prepared.discard?.();
      return responseFrom(recorded);
    },
    { stopPreflight: stopPreflight.signal },
  );

  async function send(prepared: ReadRequest): Promise<Response> {
    const { request, key, input: upstreamInput, init: upstreamInit, signal } = prepared;
    const capture: Capture = { request, signal, reader: undefined, discarded: false };
    state.pending.add(capture);
    try {
      const response =
        upstreamInit === undefined
          ? await fetch(upstreamInput)
          : await fetch(upstreamInput, upstreamInit);
      if (closing === undefined && state.failure === undefined) {
        recordResponse(response, capture, key, state);
      }
      return response;
    } finally {
      if (capture.work === undefined) state.pending.delete(capture);
    }
  }
  const wrapped: typeof fetch = async (input, init) => {
    checkOpen();
    return dispatch(input, init);
  };
  return Object.assign(wrapped, {
    close() {
      if (persist !== undefined && closing !== undefined && !finished) {
        return Promise.reject(
          misuseError('cassetteFetch: the recorder is already closing. Await the first close.'),
        );
      }
      if (closing === undefined) {
        const result = Promise.withResolvers<void>();
        closing = result.promise;
        stopPreflight.abort(
          misuseError('recordingFetch: the recorder is closed. Create a new recorder.'),
        );
        void finishRecording(state, persist).then(
          () => {
            finished = true;
            result.resolve();
          },
          (cause: unknown) => {
            finished = true;
            result.reject(cause);
          },
        );
      }
      return closing;
    },
  });
}

async function finishRecording(state: RecordingCassette, persist?: () => void): Promise<void> {
  const active = [...state.pending];
  // Native tee can deliver the live EOF one microtask before the capture EOF.
  await Promise.resolve();
  const saves: Promise<void>[] = [];
  for (const capture of active) {
    if (capture.discarded) continue;
    if (capture.work !== undefined && capture.reader === undefined) {
      saves.push(capture.work);
    } else {
      if (!capture.signal?.aborted) state.failure ??= incompleteCapture(capture);
      discardCapture(capture);
    }
  }
  state.pending.clear();
  await Promise.all(saves);
  if (state.failure === undefined && persist !== undefined) {
    try {
      persist();
    } catch (cause) {
      state.failure = infrastructureError(
        `cassetteFetch: cannot save cassette: ${errorMessage(cause)}`,
        {
          cause,
        },
      );
    }
  }
  if (state.failure !== undefined) throw state.failure;
}

function incompleteCapture({ request, reader }: Capture): Error {
  const { origin, pathname, protocol } = new URL(request.url);
  const target =
    origin === 'null'
      ? protocol.slice(0, 128)
      : `${origin.slice(0, 128)}${pathname.slice(0, 192)}${pathname.length > 192 ? '…' : ''}`;
  // Copy the clipped target so the retained error cannot keep the original URL alive.
  const label = Array.from(`${request.method.slice(0, 32)} ${target}`).join('');
  const reason =
    reader === undefined
      ? 'response not received before close'
      : 'response not fully read before close';
  return infrastructureError(
    `recordingFetch: ${label}: ${reason}. Finish reading the response before closing the recorder.`,
  );
}

/** Adds a response to its entry, and saves the changed cassette. */
async function addResponse(
  state: RecordingCassette,
  key: string,
  request: CassetteRequest,
  response: CassetteResponse,
): Promise<void> {
  const { cassette, slots } = state;
  const slot = slots.get(key);
  if (slot === undefined) {
    const position = cassette.length;
    const entry = { request, responses: [response] };
    cassette.push(entry);
    slots.set(key, { entry, position, published: true, seedLimit: 0, next: 0 });
  } else {
    slot.entry.responses.push(response);
    if (!slot.published) {
      cassette[slot.position] = slot.entry;
      slot.published = true;
    }
  }
  await state.save?.(cassette);
}

function keepFailure(state: RecordingCassette, action: string, cause: unknown): void {
  if (state.failure !== undefined) return;
  let type: string = typeof cause;
  let detail = typeof cause === 'string' ? cause : '';
  if (typeof cause === 'object' && cause !== null) {
    try {
      const { name, message } = cause as { name?: unknown; message?: unknown };
      if (typeof name === 'string') type = name;
      if (typeof message === 'string') detail = message;
    } catch {
      // Do not let a throwing diagnostic accessor replace a capture failure.
    }
  }
  // Copy the clipped text so a sliced string cannot retain the original backing storage.
  const summary = Array.from(`${type.slice(0, 64)}: ${detail.slice(0, 256)}`).join('');
  state.failure = infrastructureError(
    `recordingFetch: ${action} (${summary}). Fix the problem and create a new recorder.`,
  );
}

/** Start capture on a clone, leaving the response itself with the caller. */
function recordResponse(
  response: Response,
  capture: Capture,
  key: string,
  state: RecordingCassette,
): void {
  const { signal } = capture;
  if (signal?.aborted || !response.ok || response.body === null) return;
  const contentType = response.headers.get('content-type');
  const parsed = contentType === null ? undefined : responseContentType(contentType);
  if (parsed === undefined) return;
  const { field, media } = parsed;
  const streamed = isTextStream(media);
  if (!streamed && media !== 'application/json' && !media.endsWith('+json')) return;

  if (capture.discarded) return;
  let reader: BodyReader;
  try {
    const clone = response.clone();
    if (clone.body === null) return;
    reader = clone.body.getReader();
  } catch (cause) {
    keepFailure(state, 'cannot clone response for capture', cause);
    return;
  }

  if (capture.discarded || signal?.aborted) {
    cancelRead(reader);
    return;
  }
  capture.reader = reader;
  capture.work = captureResponse(
    capture,
    captureText(capture, reader, streamed, state),
    response.status,
    streamed ? field : undefined,
    state,
    key,
  )
    .catch((cause: unknown) => {
      if (!(capture.discarded || signal?.aborted)) {
        keepFailure(state, 'cannot capture response', cause);
      }
    })
    .finally(() => state.pending.delete(capture));
}

async function captureResponse(
  capture: Capture,
  text: Promise<string[] | undefined>,
  status: number,
  contentType: string | undefined,
  state: RecordingCassette,
  key: string,
): Promise<void> {
  const chunks = await text;
  // Cancellation before append discards capture; it cannot interrupt an already started save.
  if (chunks === undefined || capture.signal?.aborted || state.failure !== undefined) return;

  let recorded: CassetteResponse;
  if (contentType !== undefined) {
    recorded = { status, headers: { 'content-type': contentType }, chunks };
  } else {
    try {
      const body: unknown = JSON.parse(chunks.join(''));
      if (carriesError(body)) return;
      recorded = { status, body: normalizeNumbers(body) };
    } catch (cause) {
      keepFailure(state, 'invalid JSON response', cause);
      return;
    }
  }
  try {
    await addResponse(state, key, capture.request, recorded);
  } catch (cause) {
    keepFailure(state, 'cannot save cassette', cause);
  }
}

/** Bounds cassette capture, never the live response branch. */
async function captureText(
  capture: Capture,
  reader: BodyReader,
  preserveBom: boolean,
  state: RecordingCassette,
): Promise<string[] | undefined> {
  const { signal } = capture;
  let detachAbort: (() => void) | undefined;
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: preserveBom });
  const chunks: string[] = [];
  let size = 0;
  let complete = false;
  try {
    detachAbort = listenForAbort(signal, undefined, () => discardCapture(capture));
    do {
      const next = await reader.read();
      if (capture.discarded || signal?.aborted) return undefined;
      complete = next.done;
      size += next.value?.byteLength ?? 0;
      if (size > MAX_STREAM_BYTES) {
        const cause = new RangeError(
          'response exceeds the 16 MiB decoded-response cap; the cassette was not saved. Re-record the response',
        );
        keepFailure(state, 'cannot capture response', cause);
        return undefined;
      }
      const text = decodeChunk(decoder, next.value, !complete, state);
      if (text === undefined) return undefined;
      if (text !== '') chunks.push(text);
    } while (!complete);
    return chunks;
  } finally {
    detachAbort?.();
    if (capture.reader !== undefined && !complete) cancelRead(reader);
    capture.reader = undefined;
    reader.releaseLock();
  }
}

function decodeChunk(
  decoder: InstanceType<typeof TextDecoder>,
  bytes: Uint8Array | undefined,
  stream: boolean,
  state: RecordingCassette,
): string | undefined {
  // A default-stream tee can share a chunk with the caller. Copy it now; a buffer
  // that the live branch already transferred must fail capture, not decode as empty.
  const owned = bytes === undefined ? undefined : new Uint8Array(bytes);
  try {
    return decoder.decode(owned, { stream });
  } catch (cause) {
    keepFailure(state, 'response is not UTF-8', cause);
    return undefined;
  }
}

function discardCapture(capture: Capture): void {
  const { reader } = capture;
  capture.discarded = true;
  if (reader === undefined) return;
  capture.reader = undefined;
  cancelRead(reader);
}

/** Cancelling the capture branch can wait for the live branch. Never join that promise. */
function cancelRead(reader: BodyReader): void {
  void reader.cancel().catch(() => undefined);
}

/** True for an SSE or newline-delimited JSON media type. */
function isTextStream(type: string): boolean {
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
