// Captures matching and forwarding inputs together before asynchronous normalization.
import { infrastructureError } from '@trialkit/core';
import { sha256BytesHex, validateSignal } from '@trialkit/core/internal';
import { canonicalJson, describeValue, misuseError } from '@trialkit/core/util';
import { type CassetteRequest, canonicalUrl, requestKey, urlProblem } from './cassette.js';
import { isCredentialName, queryKey, redactBodyPaths } from './credentials.js';
import { binaryRequestType } from './headers.js';

const MAX_REQUEST_BYTES = 16 * 1024 * 1024;
const MAX_REQUEST_READ_MS = 30_000;
// Both the import and require entry points must recognize a repaired native clone.
const REPAIRED_DISPATCHER = Symbol.for('trialkit:replay:dispatcher');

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
  init: RequestInit | undefined;
  signal: AbortSignal | undefined;
  discard: (() => void) | undefined;
}

/** Orders potentially equivalent requests through dispatch, without waiting for upstream or saves. */
export function orderedRequests<T>(
  names: readonly string[],
  redacted: ReadonlySet<string>,
  redactedBody: readonly (readonly string[])[],
  who: string,
  dispatch: (read: ReadRequest) => T | Promise<T>,
  recording?: { stopPreflight: AbortSignal },
): (input: string | URL | Request, init?: RequestInit) => Promise<T> {
  const queues = new Map<string, Promise<void>>();
  const idle = Promise.resolve();
  const stop = recording?.stopPreflight;
  return (input, init) => {
    const source = isRequest(input) ? input : undefined;
    const text = source === undefined ? String(input) : source.url;
    const { snapshot, overrides, extensions } = copyInit(init);
    const signal = checkedSignal(snapshot.signal, source);
    const url = checkedUrl(text, redacted, who);
    const method = (snapshot.method ?? source?.method ?? 'GET').toUpperCase();
    const target = `${method} ${url}`;
    const owned =
      recording !== undefined && !overrides ? cloneForForwarding(source, who) : undefined;
    const inputSnapshot = owned ?? source;
    const headers = owned?.headers ?? snapshotHeaders(snapshot, source);
    const forwardInit = owned === undefined || extensions ? snapshot : undefined;
    const discard = discardRequest(owned);
    const result = Promise.withResolvers<T>();
    const reject = (error: unknown) => {
      discard?.();
      result.reject(signal?.aborted ? signal.reason : error);
    };
    const stopWaiting = listenForAbort(signal, stop, reject);
    const tail = (queues.get(target) ?? idle).then(async () => {
      try {
        stopWaiting?.();
        throwIfAborted(signal, stop);
        const request: CassetteRequest = { method, url };
        const picked = pickHeaders(headers, names);
        if (picked !== undefined) request.headers = picked;
        const body = await requestBody(snapshot.body, inputSnapshot, signal, stop, who);
        const key = await keyWithBody(
          request,
          body,
          headers.get('content-type'),
          redactedBody,
          who,
        );
        throwIfAborted(signal, stop);
        result.resolve(
          dispatch({
            request,
            key,
            input: inputSnapshot ?? text,
            init: forwardInit,
            signal,
            discard,
          }),
        );
      } catch (error) {
        reject(error);
      } finally {
        if (queues.get(target) === tail) queues.delete(target);
      }
    });
    queues.set(target, tail);
    return result.promise;
  };
}

function throwIfAborted(signal: AbortSignal | undefined, stop?: AbortSignal): void {
  if (signal?.aborted) throw signal.reason;
  if (stop?.aborted) throw stop.reason;
}

/** Omission inherits the Request's signal; explicit null disables it. */
function checkedSignal(given: RequestInit['signal'], source: Request | undefined) {
  const signal = given === undefined ? source?.signal : (given ?? undefined);
  validateSignal(signal, 'init.signal');
  throwIfAborted(signal);
  return signal;
}

/** Observe caller abort and recorder shutdown without linking their signals. */
export function listenForAbort(
  signal: AbortSignal | undefined,
  stop: AbortSignal | undefined,
  cancel: (reason: unknown) => void,
): (() => void) | undefined {
  if (signal === undefined && stop === undefined) return undefined;
  const watched = dependentSignal(signal);
  const detach = () => {
    watched?.removeEventListener('abort', forward);
    signal?.removeEventListener('abort', forward);
    stop?.removeEventListener('abort', forward);
  };
  const forward = () => {
    const aborted = signal?.aborted ? signal : stop;
    if (!aborted?.aborted) return;
    detach();
    cancel(aborted.reason);
  };
  // Node's dependency also retains a timeout source until its last listener is removed.
  signal?.addEventListener('abort', forward);
  watched?.addEventListener('abort', forward);
  stop?.addEventListener('abort', forward);
  forward();
  return detach;
}

function dependentSignal(signal: AbortSignal | undefined): AbortSignal | undefined {
  if (!(signal instanceof AbortSignal) || typeof AbortSignal.any !== 'function') return undefined;
  try {
    return AbortSignal.any([signal]);
  } catch (error) {
    // Node cannot attach a new dependent set to some sealed signals.
    if (!(error instanceof TypeError) || Object.isExtensible(signal)) throw error;
    return undefined;
  }
}

/** Check the native Undici layout, or the key marked on an already repaired clone. */
function droppedUndiciField(source: Request, keys: symbol[], clone: Request): symbol | undefined {
  const repaired: unknown = Object.getOwnPropertyDescriptor(source, REPAIRED_DISPATCHER)?.value;
  if (typeof repaired === 'symbol') return repaired;
  const [dispatcher, state, signal, headers] = keys;
  if (
    dispatcher?.description === 'dispatcher' &&
    state?.description === 'state' &&
    signal?.description === 'signal' &&
    headers?.description === 'headers' &&
    Object.hasOwn(clone, state) &&
    Object.hasOwn(clone, signal) &&
    Object.hasOwn(clone, headers)
  ) {
    return dispatcher;
  }
  return undefined;
}

function droppedDispatcher(
  key: symbol,
  source: Request,
  clone: Request,
): PropertyDescriptor | undefined {
  if (key.description !== 'dispatcher') return undefined;
  const field = Object.getOwnPropertyDescriptor(source, key);
  const value: unknown = field?.value;
  if (
    ((typeof value === 'object' && value !== null) || typeof value === 'function') &&
    'dispatch' in value &&
    Object.getOwnPropertyDescriptor(clone, key)?.value !== value
  ) {
    return field;
  }
  return undefined;
}

function cloneRequest(source: Request, who: string): Request {
  const { clone } = source;
  const unusable = source.bodyUsed || source.body?.locked;
  try {
    return clone.call(source);
  } catch (cause) {
    if (!unusable) throw cause;
    throw misuseError(
      `${who}: the Request body is already used or locked. Pass an unread Request or a replacement init.body.`,
      { cause },
    );
  }
}

/** Keep the request-scoped dispatcher on Undici versions whose clone drops it. */
function cloneForForwarding(source: Request | undefined, who: string): Request | undefined {
  if (source === undefined) return undefined;
  const clone = cloneRequest(source, who);
  const keys = Object.getOwnPropertySymbols(source);
  for (const key of keys) {
    const field = droppedDispatcher(key, source, clone);
    if (field === undefined) continue;
    if (key !== droppedUndiciField(source, keys, clone)) {
      discardRequest(clone)?.();
      throw misuseError(
        `${who}: cannot preserve this Request's dispatcher; pass the dispatcher in init instead.`,
      );
    }
    Object.defineProperty(clone, key, field);
    Object.defineProperty(clone, REPAIRED_DISPATCHER, { value: key });
  }
  return clone;
}

/** Dispose a branch we own and did not dispatch. Its tee siblings have their own lifetimes. */
function discardRequest(request: Request | undefined): (() => void) | undefined {
  if (request?.body == null) return undefined;
  let discarded = false;
  return () => {
    if (discarded) return;
    discarded = true;
    // Preflight can replace the owned Request's body with a tee branch.
    void request.body?.cancel().catch(() => undefined);
  };
}

/** Copy caller-owned mutable overrides and derive the effective headers once. */
function snapshotHeaders(snapshot: RequestInit, source: Request | undefined): Headers {
  const given = snapshot.headers;
  const headers = new Headers(given === undefined ? source?.headers : given);
  const body = snapshot.body;
  if (ArrayBuffer.isView(body)) {
    snapshot.body = new Uint8Array(new Uint8Array(body.buffer, body.byteOffset, body.byteLength));
  } else if (Object.prototype.toString.call(body) === '[object ArrayBuffer]') {
    snapshot.body = new Uint8Array(new Uint8Array(body as ArrayBuffer));
  } else if (Object.prototype.toString.call(body) === '[object URLSearchParams]') {
    snapshot.body = new URLSearchParams(String(body));
  }
  if (!headers.has('content-type')) {
    if (typeof snapshot.body === 'string') {
      headers.set('content-type', 'text/plain;charset=UTF-8');
    } else if (Object.prototype.toString.call(snapshot.body) === '[object URLSearchParams]') {
      headers.set('content-type', 'application/x-www-form-urlencoded;charset=UTF-8');
    }
  }
  snapshot.headers = headers;
  return headers;
}

function copyInit(init: RequestInit | undefined) {
  const snapshot: RequestInit = {};
  let overrides = false;
  let extensions = false;
  if (init == null) return { snapshot, overrides, extensions };
  for (const name of INIT_FIELDS) {
    const value: unknown = Reflect.get(init, name);
    if (value !== undefined) {
      Reflect.set(snapshot, name, value);
      overrides = true;
    }
  }
  for (const name of Reflect.ownKeys(init)) {
    if (INIT_FIELDS.has(name) || !Object.prototype.propertyIsEnumerable.call(init, name)) continue;
    extensions = true;
    Object.defineProperty(snapshot, name, {
      value: Reflect.get(init, name),
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return { snapshot, overrides, extensions };
}

/** Canonicalize the target and refuse any unredacted credential query name. */
function checkedUrl(text: string, redacted: ReadonlySet<string>, who: string): string {
  const url = canonicalUrl(text, redacted);
  if (url === undefined) throw misuseError(`${who}: the request URL ${urlProblem(text)}`);
  for (const name of new URL(url).searchParams.keys()) {
    if (isCredentialName(name) && !redacted.has(queryKey(name))) {
      throw misuseError(
        `${who}: the request URL has the query parameter ${describeValue(name)}, which can hold a credential. A cassette would keep its value. Send it in a header, or name it in the redactQuery option.`,
      );
    }
  }
  return url;
}

/** True for a `Request`, also one from another realm (Jest, Vitest `vmThreads`), where `instanceof` fails. */
function isRequest(input: string | URL | Request): input is Request {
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

type Body = string | Uint8Array<ArrayBuffer>;

/** The body after Fetch's text encoding rules and the recorder's byte snapshots. */
async function requestBody(
  given: RequestInit['body'],
  source: Request | undefined,
  signal: AbortSignal | undefined,
  stop: AbortSignal | undefined,
  who: string,
): Promise<Body> {
  if (given !== undefined && given !== null) return suppliedBody(given, who);
  if (source === undefined || source.body === null) return '';
  return bufferedRequestBody(source, signal, stop, who);
}

/** Buffer an opaque Request body with finite memory and time, without consuming its original. */
async function bufferedRequestBody(
  source: Request,
  signal: AbortSignal | undefined,
  stop: AbortSignal | undefined,
  who: string,
): Promise<Body> {
  const reader = cloneRequest(source, who).body?.getReader();
  if (reader === undefined) return '';
  let finished = false;
  const cancel = (reason?: unknown) => {
    if (finished) return;
    finished = true;
    void reader.cancel(reason).catch(() => undefined);
  };
  const detach = listenForAbort(signal, stop, cancel);
  let deadline: Error | undefined;
  const timer = setTimeout(() => {
    deadline = infrastructureError(
      `${who}: Request body exceeded the 30 s preflight cap; upstream was not called. Pass a buffered init.body.`,
    );
    cancel(deadline);
  }, MAX_REQUEST_READ_MS);
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let size = 0;
  try {
    throwIfAborted(signal, stop);
    while (true) {
      const next = await reader.read();
      throwIfAborted(signal, stop);
      if (deadline !== undefined) throw deadline;
      if (next.done) break;
      size += next.value.byteLength;
      if (size > MAX_REQUEST_BYTES) {
        throw infrastructureError(
          `${who}: Request body exceeded the 16 MiB preflight cap; upstream was not called. Pass a buffered init.body.`,
        );
      }
      chunks.push(new Uint8Array(next.value));
    }
    finished = true;
    if (size === 0) return '';
    if (chunks.length === 1) return chunks[0] as Uint8Array<ArrayBuffer>;
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
    return bytes;
  } finally {
    clearTimeout(timer);
    detach?.();
    cancel();
    reader.releaseLock();
  }
}

function suppliedBody(body: unknown, who: string): Body {
  if (typeof body === 'string') return body.toWellFormed();
  // snapshotHeaders already copies every ArrayBuffer and byte view into this realm.
  if (body instanceof Uint8Array) return body as Uint8Array<ArrayBuffer>;
  const kind = Object.prototype.toString.call(body).slice(8, -1);
  if (kind === 'URLSearchParams') return String(body);
  throw misuseError(
    `${who}: cannot read a request body of type ${kind}. Send a string, a URLSearchParams, or buffered bytes.`,
  );
}

/** Do not turn arbitrary bytes into replacement characters or discard a UTF-8 BOM. */
function textBody(body: Body, contentType: string | null): string | undefined {
  if (binaryRequestType(contentType)) return;
  if (typeof body === 'string') return body;
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(body);
  } catch {
    return undefined;
  }
}

/** Retain parsed JSON, exact text, or a digest, depending on the body as sent. */
async function keyWithBody(
  request: CassetteRequest,
  content: Body,
  contentType: string | null,
  redactedBody: readonly (readonly string[])[],
  who: string,
): Promise<string> {
  if (content.length === 0) return requestKey(request, undefined);
  const text = textBody(content, contentType);
  if (text === undefined) {
    request.bodySha256 = await sha256BytesHex(
      typeof content === 'string' ? new TextEncoder().encode(content) : content,
    );
    return requestKey(request, undefined);
  }
  const parsed = parseBody(text);
  if (parsed?.fragment === undefined) {
    if (parsed !== undefined && redactedBody.length > 0) {
      throw misuseError(
        `${who}: cannot redact the request body: a cassette keeps it as text because it is nested deeper than 500 levels, has a lone surrogate, or has a number that is not finite. Fix the request, or remove redactBody.`,
      );
    }
    request.text = text;
    return requestKey(request, undefined);
  }
  const { body } = parsed;
  const fragment = redactBodyPaths(body, redactedBody) ? canonicalJson(body) : parsed.fragment;
  const key = requestKey(request, fragment);
  request.body = body;
  return key;
}

/** The parsed body of JSON text and its canonical form, which is `undefined` for text-only JSON. */
function parseBody(text: string): { body: unknown; fragment: string | undefined } | undefined {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return undefined;
  }
  try {
    return { body, fragment: canonicalJson(body) };
  } catch {
    return { body, fragment: undefined };
  }
}
