// Captures matching and forwarding inputs together before asynchronous normalization.
import { infrastructureError } from '@trialkit/core';
import { canonicalJson, describeValue, misuseError } from '@trialkit/core/util';
import { type CassetteRequest, canonicalUrl, requestKey, urlProblem } from './cassette.js';
import { isCredentialName, queryKey } from './credentials.js';

const MAX_REQUEST_BYTES = 16 * 1024 * 1024;
const MAX_REQUEST_READ_MS = 30_000;

const INIT_FIELDS = new Set<PropertyKey>([
  'body',
  'cache',
  'credentials',
  'dispatcher',
  'duplex',
  'headers',
  'integrity',
  'keepalive',
  'method',
  'mode',
  'priority',
  'redirect',
  'referrer',
  'referrerPolicy',
  'signal',
  'window',
]);

/** The request of one call, in the form that the key uses, and its key. */
export interface ReadRequest {
  request: CassetteRequest;
  /** The canonical JSON of `request`. Two calls with the same key are the same request. */
  key: string;
  input: string | Request;
  init: RequestInit;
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
    const snapshot = snapshotInit(init, source);
    const signal = snapshot.signal;
    signal?.throwIfAborted();
    const url = canonicalUrl(text, redacted);
    if (url === undefined) {
      throw misuseError(`${who}: the request URL ${urlProblem(text)}`);
    }
    refuseCredentials(url, redacted, who);
    const method = (snapshot.method ?? source?.method ?? 'GET').toUpperCase();
    const target = `${method} ${url}`;
    let committed = false;
    const current = (queues.get(target) ?? idle).then(async () => {
      const read = await readRequest({ method, url }, source, snapshot, names, who);
      signal?.throwIfAborted();
      committed = true;
      return reserve({ ...read, input: source ?? text, init: snapshot });
    });
    const finished = () => {
      if (queues.get(target) === tail) queues.delete(target);
    };
    const tail = current.then(finished, finished);
    queues.set(target, tail);
    return observeAbort(current, signal, () => committed);
  };
}

/** Reject a queued call promptly, but leave its queue slot ordered behind the predecessor. */
function observeAbort<T>(
  pending: Promise<T>,
  signal: AbortSignal | null | undefined,
  committed: () => boolean,
): Promise<T> {
  if (signal == null) return pending;
  const result = Promise.withResolvers<T>();
  const abort = () => {
    if (!committed()) result.reject(signal.reason);
  };
  signal.addEventListener('abort', abort, { once: true });
  if (signal.aborted) abort();
  void pending.then(
    (value) => {
      signal.removeEventListener('abort', abort);
      result.resolve(value);
    },
    (error: unknown) => {
      signal.removeEventListener('abort', abort);
      result.reject(error);
    },
  );
  return result.promise;
}

/** Copy caller-owned mutable values once; retain the unread original opaque Request body. */
function snapshotInit(init: RequestInit | undefined, source: Request | undefined): RequestInit {
  const snapshot = copyInit(init);
  snapshot.headers = new Headers(
    snapshot.headers === undefined ? source?.headers : snapshot.headers,
  );
  if (snapshot.signal === undefined && source !== undefined) snapshot.signal = source.signal;
  const body = snapshot.body;
  if (ArrayBuffer.isView(body)) {
    snapshot.body = new Uint8Array(new Uint8Array(body.buffer, body.byteOffset, body.byteLength));
  } else if (Object.prototype.toString.call(body) === '[object ArrayBuffer]') {
    snapshot.body = new Uint8Array(new Uint8Array(body as ArrayBuffer));
  } else if (Object.prototype.toString.call(body) === '[object URLSearchParams]') {
    snapshot.body = new URLSearchParams(String(body));
  }
  if (snapshot.headers.has('content-type')) return snapshot;
  if (typeof snapshot.body === 'string') {
    snapshot.headers.set('content-type', 'text/plain;charset=UTF-8');
  } else if (Object.prototype.toString.call(snapshot.body) === '[object URLSearchParams]') {
    snapshot.headers.set('content-type', 'application/x-www-form-urlencoded;charset=UTF-8');
  }
  return snapshot;
}

function copyInit(init: RequestInit | undefined): RequestInit {
  const snapshot: RequestInit = {};
  if (init == null) return snapshot;
  for (const name of INIT_FIELDS) {
    const value: unknown = Reflect.get(init, name);
    if (value !== undefined) Reflect.set(snapshot, name, value);
  }
  for (const name of Reflect.ownKeys(init)) {
    if (INIT_FIELDS.has(name) || !Object.prototype.propertyIsEnumerable.call(init, name)) continue;
    Object.defineProperty(snapshot, name, {
      value: Reflect.get(init, name),
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return snapshot;
}

/** Finishes a normalized request by reading its body and selected headers without consuming it. */
async function readRequest(
  request: CassetteRequest,
  source: Request | undefined,
  init: RequestInit | undefined,
  headerNames: readonly string[],
  who: string,
): Promise<Pick<ReadRequest, 'request' | 'key'>> {
  const signal = init?.signal;
  signal?.throwIfAborted();
  const effectiveHeaders = new Headers(init?.headers ?? source?.headers);
  if (effectiveHeaders.get('content-type')?.toLowerCase().startsWith('multipart/')) {
    throw misuseError(`${who}: cannot read a multipart request body. Send a text body.`);
  }
  const headers = pickHeaders(effectiveHeaders, headerNames);
  if (headers !== undefined) request.headers = headers;
  Object.assign(request, bodyOf(await bodyText(init, source, who)));
  signal?.throwIfAborted();
  return { request, key: requestKey(request) };
}

/**
 * Throws when the query of the URL has a parameter that can hold a credential and that `redacted`
 * does not name: a cassette would keep its value. The message names the parameter, never its value.
 */
function refuseCredentials(url: string, redacted: ReadonlySet<string>, who: string): void {
  for (const name of new URL(url).searchParams.keys()) {
    if (isCredentialName(name) && !redacted.has(queryKey(name))) {
      throw misuseError(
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
  return bufferedRequestText(source, init?.signal ?? undefined, who);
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
  throw misuseError(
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
    throw misuseError(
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
