// Reads the arguments of one call of `fetch` as a cassette request, with no change to them: the
// caller passes the same arguments to the real `fetch` afterwards.
import { canonicalJson, describeValue } from '@trialkit/core/util';
import { type CassetteRequest, canonicalUrl, normalize } from './cassette.js';
import { isCredentialParam, queryKey } from './credentials.js';

/** The request of one call, in the form that the key uses, and its key. */
export interface ReadRequest {
  request: CassetteRequest;
  /** The canonical JSON of `request`. Two calls with the same key are the same request. */
  key: string;
}

/**
 * Reads the method, the URL, the body and the named headers of a call. The call can give a URL or a
 * `Request`, with an `init` that overrides it, as `fetch` allows. It throws a `TypeError` when it
 * cannot read the request: a URL that is not absolute, a URL whose query has a parameter that can
 * hold a credential (and `redacted` does not name it), or a body that is not text. Nothing of the
 * call is used up: a `Request` is cloned before its body is read.
 */
export async function readRequest(
  input: string | URL | Request,
  init: RequestInit | undefined,
  headerNames: readonly string[],
  redacted: ReadonlySet<string>,
  who: string,
): Promise<ReadRequest> {
  const source = isRequest(input) ? input : undefined;
  const text = source === undefined ? String(input) : source.url;
  const url = canonicalUrl(text, redacted);
  if (url === undefined) {
    throw new TypeError(
      `${who}: the request URL must be an absolute URL, got ${describeValue(text)}`,
    );
  }
  refuseCredentials(url, redacted, who);
  const request: CassetteRequest = {
    method: init?.method ?? source?.method ?? 'GET',
    url,
    ...bodyOf(await bodyText(init, source, who)),
  };
  const headers = pickHeaders(init?.headers ?? source?.headers, headerNames);
  if (headers !== undefined) request.headers = headers;
  const normal = normalize(request);
  return { request: normal, key: canonicalJson(normal) };
}

/**
 * Throws when the query of the URL has a parameter that can hold a credential and that `redacted`
 * does not name: a cassette would keep its value. The message names the parameter, never its value.
 */
function refuseCredentials(url: string, redacted: ReadonlySet<string>, who: string): void {
  for (const name of new URL(url).searchParams.keys()) {
    if (isCredentialParam(name) && !redacted.has(queryKey(name))) {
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
  source: RequestInit['headers'],
  names: readonly string[],
): Record<string, string> | undefined {
  if (names.length === 0) return undefined;
  const headers = new Headers(source);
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
  if (source.headers.get('content-type')?.toLowerCase().startsWith('multipart/')) {
    throw new TypeError(`${who}: cannot read a multipart request body. Send a text body.`);
  }
  return decode(new Uint8Array(await source.clone().arrayBuffer()), who);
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
function decode(bytes: Uint8Array, who: string): string {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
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
