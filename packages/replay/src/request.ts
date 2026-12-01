// Reads the arguments of one call of `fetch` as a cassette request, with no change to them: the
// caller passes the same arguments to the real `fetch` afterwards.
import { infrastructureError } from '@trialkit/core';
import { canonicalJson, describeValue } from '@trialkit/core/util';
import { type CassetteRequest, canonicalUrl, requestKey } from './cassette.js';
import { isCredentialName, queryKey } from './credentials.js';

const MAX_REQUEST_BYTES = 16 * 1024 * 1024;
const MAX_REQUEST_READ_MS = 30_000;

/** The request of one call, in the form that the key uses, and its key. */
export interface ReadRequest {
  request: CassetteRequest;
  /** The canonical JSON of `request`. Two calls with the same key are the same request. */
  key: string;
}

/** Orders potentially equivalent requests without holding unrelated targets, upstream, or saves. */
export function orderedRequests<T>(
  names: readonly string[],
  redacted: ReadonlySet<string>,
  who: string,
  reserve: (read: ReadRequest) => T,
): (input: string | URL | Request, init?: RequestInit) => Promise<T> {
  const queues = new Map<string, Promise<void>>();
  const idle = Promise.resolve();
  return (input, init) => {
    const source = isRequest(input) ? input : undefined;
    const text = source === undefined ? String(input) : source.url;
    const url = canonicalUrl(text, redacted);
    if (url === undefined) {
      throw new TypeError(
        `${who}: the request URL must be an absolute URL, got ${describeValue(text)}`,
      );
    }
    refuseCredentials(url, redacted, who);
    const method = (init?.method ?? source?.method ?? 'GET').toUpperCase();
    const target = `${method} ${url}`;
    const current = (queues.get(target) ?? idle).then(async () =>
      reserve(await readRequest({ method, url }, source, init, names, who)),
    );
    const finished = () => {
      if (queues.get(target) === tail) queues.delete(target);
    };
    const tail = current.then(finished, finished);
    queues.set(target, tail);
    return current;
  };
}

/** Finishes a normalized request by reading its body and selected headers without consuming it. */
async function readRequest(
  request: CassetteRequest,
  source: Request | undefined,
  init: RequestInit | undefined,
  headerNames: readonly string[],
  who: string,
): Promise<ReadRequest> {
  const signal = init?.signal ?? source?.signal;
  signal?.throwIfAborted();
  const effectiveHeaders = new Headers(init?.headers ?? source?.headers);
  if (effectiveHeaders.get('content-type')?.toLowerCase().startsWith('multipart/')) {
    throw new TypeError(`${who}: cannot read a multipart request body. Send a text body.`);
  }
  const headers = pickHeaders(effectiveHeaders, headerNames);
  if (headers !== undefined) request.headers = headers;
  Object.assign(request, bodyOf(await bodyText(init, source, who)));
  return { request, key: requestKey(request) };
}

/**
 * Throws when the query of the URL has a parameter that can hold a credential and that `redacted`
 * does not name: a cassette would keep its value. The message names the parameter, never its value.
 */
function refuseCredentials(url: string, redacted: ReadonlySet<string>, who: string): void {
  for (const name of new URL(url).searchParams.keys()) {
    if (isCredentialName(name) && !redacted.has(queryKey(name))) {
      throw new TypeError(
        `${who}: the request URL has the query parameter ${describeValue(name)}, which can hold a credential. A cassette would keep its value. Send it in a header, or name it in the redactQuery option.`,
      );
    }
  }
}

/** True for a `Request`, also one from another realm (Jest, Vitest `vmThreads`), where `instanceof` fails. */
export function isRequest(input: string | URL | Request): input is Request {
  return typeof input === 'object' && 'clone' in input && typeof input.clone === 'function';
}

/** The values of the named headers that the call has. */
function pickHeaders(
  headers: Headers,
  names: readonly string[],
): Record<string, string> | undefined {
  if (names.length === 0) return undefined;
  const picked: [string, string][] = [];
  for (const name of names) {
    const value = headers.get(name);
    if (value !== null) picked.push([name, value]);
  }
  return picked.length === 0 ? undefined : Object.fromEntries(picked);
}

/** The body of the call as text: `''` for no body. */
async function bodyText(
  init: RequestInit | undefined,
  source: Request | undefined,
  who: string,
): Promise<string> {
  const given = init?.body;
  if (given !== undefined && given !== null) return textOf(given, who);
  if (source === undefined || source.body === null) return '';
  return bufferedRequestText(source, init?.signal ?? source.signal, who);
}

/** Buffer an opaque Request body with finite memory and time, without consuming its original. */
async function bufferedRequestText(
  source: Request,
  signal: AbortSignal | undefined,
  who: string,
): Promise<string> {
  const reader = source.clone().body?.getReader();
  if (reader === undefined) return '';
  const capture = new AbortController();
  const abort = () => capture.abort(signal?.reason);
  const cancel = () => {
    void reader.cancel(capture.signal.reason).catch(() => undefined);
  };
  capture.signal.addEventListener('abort', cancel, { once: true });
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  const timer = setTimeout(
    () =>
      capture.abort(
        infrastructureError(
          `${who}: Request body exceeded the 30 s preflight cap; upstream was not called. Pass a buffered text or UTF-8 byte init.body.`,
        ),
      ),
    MAX_REQUEST_READ_MS,
  );
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  const chunks: string[] = [];
  let size = 0;
  let complete = false;
  try {
    capture.signal.throwIfAborted();
    while (true) {
      const next = await reader.read();
      capture.signal.throwIfAborted();
      if (next.done) break;
      size += next.value.byteLength;
      if (size > MAX_REQUEST_BYTES) {
        throw infrastructureError(
          `${who}: Request body exceeded the 16 MiB preflight cap; upstream was not called. Pass a buffered text or UTF-8 byte init.body.`,
        );
      }
      chunks.push(decode(next.value, who, decoder, true));
    }
    chunks.push(decode(undefined, who, decoder));
    complete = true;
    return chunks.join('');
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
    capture.signal.removeEventListener('abort', cancel);
    if (!complete) void reader.cancel(capture.signal.reason).catch(() => undefined);
    reader.releaseLock();
  }
}

/** The text of a body that `init.body` holds. */
function textOf(body: unknown, who: string): string {
  if (typeof body === 'string') return body;
  const kind = Object.prototype.toString.call(body).slice(8, -1);
  if (kind === 'URLSearchParams') return String(body);
  if (ArrayBuffer.isView(body)) {
    return decode(new Uint8Array(body.buffer, body.byteOffset, body.byteLength), who);
  }
  if (kind === 'ArrayBuffer') return decode(new Uint8Array(body as ArrayBuffer), who);
  throw new TypeError(
    `${who}: cannot read a request body of type ${kind}. Send a string, a URLSearchParams, or bytes of UTF-8 text.`,
  );
}

/** Decodes UTF-8 text. The BOM stays in the text, so that two bodies are the same only when their bytes are. */
function decode(
  bytes: Uint8Array | undefined,
  who: string,
  decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }),
  stream = false,
): string {
  try {
    return decoder.decode(bytes, { stream });
  } catch {
    throw new TypeError(
      `${who}: the request body is not UTF-8 text. A cassette keeps text bodies only.`,
    );
  }
}

/**
 * The body as a cassette keeps it: the parsed value when the text is JSON that the key can hold,
 * else the text. No member for no body.
 */
function bodyOf(text: string): Pick<CassetteRequest, 'body' | 'text'> {
  if (text === '') return {};
  try {
    const body: unknown = JSON.parse(text);
    // The key refuses a value that has a lone surrogate or is nested too deep. Such a body is a text.
    canonicalJson(body);
    return { body };
  } catch {
    // `fetch` sends a lone surrogate as U+FFFD, and the key cannot hold a lone surrogate.
    return { text: text.toWellFormed() };
  }
}
