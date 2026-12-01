// The cassette: the data that a recording holds, and the checks that it passes before it is used.
// A cassette is a plain JSON value. `recordingFetch` adds to it, `replayFetch` reads it, and
// `@trialkit/replay/node` writes it to a file and reads it back.
import {
  canonicalJson,
  describeValue,
  errorMessage,
  isPlainObject,
  misuseError,
} from '@trialkit/core/util';
import { queryKey, REDACTED } from './credentials.js';
import { jsonSnapshot, sameJson, stringifyJson } from './json.js';

/**
 * A request, as a cassette keeps it. Two requests are the same request when they have the same
 * method, the same URL, the same body, and the same value for each header that the `matchHeaders`
 * option names (see the README).
 */
export interface CassetteRequest {
  /** The HTTP method in upper case, for example `POST`. */
  method: string;
  /**
   * The absolute URL, with its query sorted by name, and without a fragment, a user name and a
   * password. The value of each query parameter that the `redactQuery` option names is `REDACTED`.
   */
  url: string;
  /**
   * The values of the request headers that the `matchHeaders` option names, by header name in
   * lower case. A request has this member only when it has one of those headers.
   */
  headers?: Record<string, string>;
  /** The body of a request whose body is JSON: the parsed value. A request has `body` or `text`. */
  body?: unknown;
  /** The body of a request whose body is text but not JSON: the text. */
  text?: string;
}

/**
 * One response of the server. A response has a parsed JSON body, or the text chunks and headers of
 * a streamed body.
 */
export type CassetteResponse =
  | {
      /** The HTTP status: 200 to 299, but not 204 or 205 (they have no body). */
      status: number;
      /**
       * The body of the response, as `JSON.parse` read it. A replay and `writeCassette` write it
       * with `JSON.stringify`, so `-0` comes back as `0`, and `Infinity` (from `1e400`) as `null`.
       */
      body: unknown;
    }
  | {
      /** The HTTP status: 200 to 299, but not 204 or 205 (they have no body). */
      status: number;
      /** The response headers, by lower-case name. */
      headers: Record<string, string>;
      /** The UTF-8 text chunks, in the byte-chunk order that the recorder received. */
      chunks: string[];
    };

/** A request, and the responses that the server gave to it, in the order of the calls. */
export interface CassetteEntry {
  request: CassetteRequest;
  responses: CassetteResponse[];
}

/**
 * A recording: one entry for each request. It is a plain JSON value, so `JSON.stringify` writes it
 * and `JSON.parse` reads it.
 */
export type Cassette = CassetteEntry[];

/**
 * Reserves the next response of a request, in the order of the recording, and counts it in
 * `served`. It returns `undefined` when the request has no recording and when every response of
 * its entry has been used: the caller tells the two apart by the entry. Each wrapper owns its
 * counter map, and the call is synchronous, so calls that start together get the responses in
 * the order of the calls.
 */
export function nextResponse(
  responses: CassetteResponse[] | undefined,
  served: Map<string, number>,
  key: string,
): CassetteResponse | undefined {
  const count = served.get(key) ?? 0;
  const response = responses?.[count];
  if (response === undefined) return undefined;
  served.set(key, count + 1);
  return response;
}

/** What `recordingFetch` and `replayFetch` keep of a cassette. */
export interface CassetteIndex {
  /** The entry of each request, by the canonical JSON of the request. */
  entries: Map<string, CassetteEntry>;
  /**
   * How many entries have the method and the URL of a normal request. The message about a request
   * that the cassette does not hold uses it.
   */
  countTarget(request: CassetteRequest): number;
}

/**
 * The URL as a request is compared by it, or `undefined` when the text is not an absolute URL. The
 * value of each query parameter that `redacted` names (by `queryKey`) is `REDACTED`.
 */
export function canonicalUrl(text: string, redacted?: ReadonlySet<string>): string | undefined {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return undefined;
  }
  url.hash = '';
  url.username = '';
  url.password = '';
  if (redacted !== undefined && redacted.size > 0) {
    const params = [...url.searchParams];
    url.search = '';
    for (const [name, value] of params) {
      url.searchParams.append(name, redacted.has(queryKey(name)) ? REDACTED : value);
    }
  }
  url.searchParams.sort();
  return url.href;
}

/** Diagnose a rejected URL without copying any URL value into the error. */
export function urlProblem(text: unknown): string {
  if (typeof text !== 'string') return 'must be an absolute URL';
  const noLineBreaks = text.replace(/[\t\r\n]/g, '');
  let start = 0;
  let end = noLineBreaks.length;
  while (noLineBreaks.charCodeAt(start) <= 0x20) start++;
  while (end > start && noLineBreaks.charCodeAt(end - 1) <= 0x20) end--;
  const clean = noLineBreaks.slice(start, end);
  const scheme = /^[A-Za-z][A-Za-z0-9+.-]*:/.exec(clean)?.[0];
  if (scheme === undefined) return 'must be an absolute URL';
  const target = clean.slice(scheme.length).replaceAll('\\', '/').replace(/^\/+/, '');
  const authority = target.split(/[/?#]/, 1)[0] ?? '';
  const hostPort = authority.slice(authority.lastIndexOf('@') + 1);
  const bracketed = hostPort.startsWith('[');
  const colon = bracketed ? hostPort.indexOf(']:') : hostPort.indexOf(':');
  if (colon >= 0) {
    // Keep a bracketed IPv6 host intact when removing its port.
    const host = hostPort.slice(0, colon + (bracketed ? 1 : 0));
    if (canonicalUrl(`${scheme}//${host}/`) !== undefined) return 'has an invalid port';
  }
  return 'has an invalid host';
}

/**
 * The request in the form that the key uses: the method in upper case, the canonical URL, and the
 * header names in lower case. It assumes that `checkRequest` passed the request.
 */
export function normalize(request: CassetteRequest): CassetteRequest {
  const normal: CassetteRequest = {
    method: request.method.toUpperCase(),
    url: canonicalUrl(request.url) ?? request.url,
  };
  const headers = Object.entries(request.headers ?? {}).map(
    ([name, value]) => [name.toLowerCase(), value] as const,
  );
  if (headers.length > 0) normal.headers = Object.fromEntries(headers);
  if (request.body !== undefined) normal.body = request.body;
  if (request.text !== undefined) normal.text = request.text;
  return normal;
}

/**
 * Checks a cassette, and indexes it by request. Throws a `TypeError` that names the part that is
 * wrong, for example `cassette[3].request.url`, when the value is not a cassette. `who` starts the
 * message.
 */
export function indexCassette(
  cassette: unknown,
  who: string,
): CassetteIndex & { snapshot: CassetteIndex } {
  const checked = checkCassetteFields(cassette, who);
  const expected = jsonSnapshot(checked);
  indexCheckedCassette(expected as Cassette, who);
  const text = stringifyJson(checked);
  const parsed: unknown = JSON.parse(text);
  const snapshot = indexCassetteData(parsed, who);
  if (!(sameJson(expected, parsed) && sameJson(expected, checked))) {
    throw problem(
      who,
      'serialization changed cassette data; remove serialization hooks and use parsed JSON values',
    );
  }
  const entries = new Map(
    Array.from(snapshot.entries.keys(), (key, position) => [
      key,
      checked[position] as CassetteEntry,
    ]),
  );
  return { ...snapshot, entries, snapshot };
}

/** Validate and index data, including the parsed output of a cassette reader. */
export function indexCassetteData(cassette: unknown, who: string): CassetteIndex {
  return indexCheckedCassette(checkCassetteFields(cassette, who), who);
}

/** Check fields before any request-key or JSON serialization hook can run. */
export function checkCassetteFields(cassette: unknown, who: string): Cassette {
  if (!Array.isArray(cassette)) {
    throw problem(who, `the cassette must be an array of entries, got ${describeValue(cassette)}`);
  }
  // `entries()` visits sparse holes too.
  for (const [position, value] of (cassette as unknown[]).entries()) {
    checkEntry(value, `cassette[${position}]`, who);
  }
  return cassette as Cassette;
}

/** Index field-checked data after the caller has captured its pre-hook snapshot. */
export function indexCheckedCassette(cassette: Cassette, who: string): CassetteIndex {
  const entries = new Map<string, CassetteEntry>();
  const targets = new Map<string, number>();
  for (const [position, entry] of cassette.entries()) {
    const path = `cassette[${position}]`;
    const normal = normalize(entry.request);
    const key = keyOf(normal, path, who);
    const previous = entries.get(key);
    if (previous !== undefined) {
      const first = cassette.indexOf(previous);
      throw problem(who, `${path} has the same request as cassette[${first}]; keep one entry`);
    }
    entries.set(key, entry);
    const target = `${normal.method} ${normal.url}`;
    targets.set(target, (targets.get(target) ?? 0) + 1);
  }
  return {
    entries,
    countTarget: ({ method, url }) => targets.get(`${method} ${url}`) ?? 0,
  };
}

/** Canonicalizes body and metadata separately so the key envelope does not consume body levels. */
export function requestKey(normal: CassetteRequest): string {
  if (normal.body === undefined) return canonicalJson(normal);
  const { body, ...metadata } = normal;
  return `{"body":${canonicalJson(body)},${canonicalJson(metadata).slice(1)}`;
}

/** The canonical JSON of a normal request: what two requests are compared by. */
function keyOf(normal: CassetteRequest, path: string, who: string): string {
  try {
    return requestKey(normal);
  } catch (error) {
    throw problem(who, `${path}.request is not JSON: ${errorMessage(error)}`);
  }
}

function problem(who: string, text: string): TypeError {
  return misuseError(`${who}: ${text}`);
}

function checkEntry(value: unknown, path: string, who: string): void {
  if (!isPlainObject(value)) {
    throw problem(
      who,
      `${path} must be an object with a request and responses, got ${describeValue(value)}`,
    );
  }
  const { request, responses } = value;
  checkRequest(request, `${path}.request`, who);
  checkResponses(responses, `${path}.responses`, who);
}

function checkRequest(value: unknown, path: string, who: string): void {
  if (!isPlainObject(value)) {
    throw problem(who, `${path} must be an object, got ${describeValue(value)}`);
  }
  const { method, url, headers, body, text } = value;
  if (typeof method !== 'string' || method.trim() === '') {
    throw problem(
      who,
      `${path}.method must be an HTTP method such as "POST", got ${describeValue(method)}`,
    );
  }
  if (typeof url !== 'string' || canonicalUrl(url) === undefined) {
    throw problem(who, `${path}.url ${urlProblem(url)}`);
  }
  if (body !== undefined && text !== undefined) {
    throw problem(who, `${path} has a body and a text: it can have only one of them`);
  }
  if (text !== undefined && typeof text !== 'string') {
    throw problem(who, `${path}.text must be a string, got ${describeValue(text)}`);
  }
  if (headers !== undefined) checkHeaders(headers, `${path}.headers`, who);
}

function checkHeaders(value: unknown, path: string, who: string): void {
  if (!isPlainObject(value)) {
    throw problem(who, `${path} must be an object of header values, got ${describeValue(value)}`);
  }
  const seen = new Set<string>();
  for (const [name, text] of Object.entries(value)) {
    if (typeof text !== 'string') {
      throw problem(
        who,
        `${path}[${describeValue(name)}] must be a string, got ${describeValue(text)}`,
      );
    }
    if (seen.has(name.toLowerCase())) {
      throw problem(who, `${path} has the header ${describeValue(name)} twice, in two cases`);
    }
    seen.add(name.toLowerCase());
  }
}

function checkResponses(value: unknown, path: string, who: string): void {
  if (!Array.isArray(value) || value.length === 0) {
    throw problem(
      who,
      `${path} must be an array with at least one response, got ${describeValue(value)}`,
    );
  }
  for (const [position, response] of (value as unknown[]).entries()) {
    checkResponse(response, `${path}[${position}]`, who);
  }
}

function checkResponse(value: unknown, path: string, who: string): void {
  if (!isPlainObject(value)) {
    throw problem(
      who,
      `${path} must be an object with a status and a body, got ${describeValue(value)}`,
    );
  }
  const { status, body, headers, chunks } = value;
  if (!isReplayableStatus(status)) {
    throw problem(
      who,
      `${path}.status must be an integer from 200 to 299, but not 204 or 205, got ${describeValue(status)}`,
    );
  }
  if (chunks === undefined) {
    if (body === undefined) {
      throw problem(who, `${path}.body is missing: a response has a JSON body`);
    }
    checkResponseBody(body, `${path}.body`, who);
    return;
  }
  if (body !== undefined) {
    throw problem(who, `${path} has a body and chunks: it can have only one`);
  }
  checkHeaders(headers, `${path}.headers`, who);
  if (!Array.isArray(chunks)) {
    throw problem(
      who,
      `${path}.chunks must be an array of text chunks, got ${describeValue(chunks)}`,
    );
  }
  for (const [position, chunk] of chunks.entries()) {
    if (typeof chunk !== 'string') {
      throw problem(
        who,
        `${path}.chunks[${position}] must be a string, got ${describeValue(chunk)}`,
      );
    }
  }
}

/** Response JSON permits overflow numbers and escaped surrogates, unlike request-key JSON. */
function checkResponseBody(body: unknown, path: string, who: string): void {
  const pending: { value: unknown; leave?: true }[] = [{ value: body }];
  const ancestors = new Set<object>();
  while (pending.length > 0) {
    const item = pending.pop();
    if (item === undefined) break;
    const { value } = item;
    if (item.leave) {
      ancestors.delete(value as object);
      continue;
    }
    if (
      value === null ||
      typeof value === 'string' ||
      typeof value === 'boolean' ||
      typeof value === 'number'
    ) {
      continue;
    }
    if (!(Array.isArray(value) || isPlainObject(value)) || ancestors.has(value)) {
      throw problem(
        who,
        `${path} must contain JSON values without cycles, got ${describeValue(value)}; use a parsed JSON body`,
      );
    }
    ancestors.add(value);
    pending.push({ value, leave: true });
    queueResponseChildren(value, pending);
  }
}

function queueResponseChildren(
  value: unknown[] | Record<string, unknown>,
  pending: { value: unknown; leave?: true }[],
): void {
  if (Array.isArray(value)) {
    for (const child of value) pending.push({ value: child });
  } else {
    for (const key in value) {
      if (Object.hasOwn(value, key)) pending.push({ value: value[key] });
    }
  }
}

/** A status that a `Response` can have with a body: 2xx, except 204 and 205. */
function isReplayableStatus(status: unknown): status is number {
  return (
    typeof status === 'number' &&
    Number.isInteger(status) &&
    status >= 200 &&
    status <= 299 &&
    status !== 204 &&
    status !== 205
  );
}
