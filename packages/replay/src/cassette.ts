// The cassette: the data that a recording holds, and the checks that it passes before it is used.
// A cassette is a plain JSON value. `recordingFetch` adds to it, `replayFetch` reads it, and
// `@evalmany/replay/node` writes it to a file and reads it back.
import {
  canonicalJson,
  describeValue,
  errorMessage,
  isPlainObject,
  misuseError,
} from '@evalmany/core/util';
import { queryKey, REDACTED } from './credentials.js';
import { isHeaderByteString, isHeaderToken } from './headers.js';
import { copyPlainJson } from './json.js';

const LEGACY_REPLACEMENT_ESCAPE = '%EF%BF%BD';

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
  /**
   * The body of a request whose body is JSON: the parsed value, with `REDACTED` at each path that
   * the `redactBody` option names. A request has at most one of `body`, `text` and `bodySha256`.
   */
  body?: unknown;
  /** The body of a request whose body is text but not JSON: the text. */
  text?: string;
  /** The digest of a binary request body, without its bytes. */
  bodySha256?: string;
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
       * The parsed JSON body. Replay uses ECMAScript scalar spelling, including `0` for `-0`.
       * Capture replaces overflowing numbers with `null`.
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

/** A request and its recorded responses, arranged in capture-completion order. */
export interface CassetteEntry {
  request: CassetteRequest;
  responses: CassetteResponse[];
}

/** A recording: one plain JSON entry per distinct request. */
export type Cassette = CassetteEntry[];

export interface SeedSlot {
  entry: CassetteEntry;
  seedLimit: number;
  next: number;
}

/** Reserves a reply only when one of the original seeds is available. */
export function nextResponse(slot: SeedSlot | undefined): CassetteResponse | undefined {
  if (slot === undefined || slot.next === slot.seedLimit) return undefined;
  return slot.entry.responses[slot.next++];
}

/**
 * The URL as a request is compared by it, or `undefined` for an invalid URL or non-UTF-8 query.
 * The value of each query parameter that `redacted` names (by `queryKey`) is `REDACTED`.
 */
export function canonicalUrl(text: string, redacted?: ReadonlySet<string>): string | undefined {
  const url = parseUrl(text);
  if (url === undefined || !hasAuthority(text) || !isUtf8Query(url.search)) return undefined;
  url.hash = '';
  url.username = '';
  url.password = '';
  const source = new URLSearchParams(url.search);
  let params = source;
  if (redacted !== undefined && redacted.size > 0) {
    params = new URLSearchParams();
    for (const [name, value] of source) {
      params.append(name, redacted.has(queryKey(name)) ? REDACTED : value);
    }
  }
  params.sort();
  // Distinguish genuine U+FFFD from old keys that may have merged invalid query octets.
  url.search = params.toString().replaceAll(LEGACY_REPLACEMENT_ESCAPE, '%ef%bf%bd');
  return text.includes('^') ? preservePathCarets(text, url) : url.href;
}

/** The URL without tabs and line breaks, which parsing ignores, and without outer controls and spaces. */
function cleanedUrl(text: string): string {
  const noLineBreaks = text.replace(/[\t\r\n]/g, '');
  let start = 0;
  let end = noLineBreaks.length;
  while (noLineBreaks.charCodeAt(start) <= 0x20) start++;
  while (end > start && noLineBreaks.charCodeAt(end - 1) <= 0x20) end--;
  return noLineBreaks.slice(start, end);
}

/**
 * True for `http://host` and `https://host`. Fetch also reads `http:host` and `http:///host` as
 * that, and Python does not, so neither language accepts them.
 */
function hasAuthority(text: string): boolean {
  return /^https?:[/\\]{2}(?![/\\])/i.test(cleanedUrl(text));
}

function preservePathCarets(text: string, url: URL): string {
  // Tabs and newlines are ignored by URL parsing, including inside the authority.
  const source = text.replace(/[\t\r\n]/g, '');
  const schemeEnd = source.indexOf(':') + 1;
  const target = source.slice(schemeEnd);
  const pathStart = schemeEnd + (/^[/\\]*[^/\\?#]*/.exec(target)?.[0].length ?? 0);
  const suffix = source.slice(pathStart);
  // Parse with a reversible path marker. URL parsing keeps `~` literal and does not decode
  // percent escapes in the path, so a raw `^` survives without becoming the same key as `%5E`.
  const masked = suffix.replace(/^[^?#]*/, (path) =>
    path.includes('^') ? path.replace(/[~^]/g, (char) => (char === '^' ? '~c' : '~~')) : path,
  );
  if (masked === suffix) return url.href;
  const marked = new URL(source.slice(0, pathStart) + masked);
  marked.hash = '';
  const search = url.search;
  marked.search = search;
  const pathname = marked.pathname.replace(/~[~c]/g, (pair) => (pair === '~c' ? '^' : '~'));
  const href = url.href;
  return `${href.slice(0, href.length - url.pathname.length - search.length)}${pathname}${search}`;
}

function parseUrl(text: string): URL | undefined {
  try {
    return new URL(text);
  } catch {
    return undefined;
  }
}

function isUtf8Query(search: string): boolean {
  if (!/%[89a-f][0-9a-f]/i.test(search)) return true;
  try {
    // Form decoding treats a percent sign without two hex digits as literal data.
    decodeURIComponent(search.replace(/%(?![0-9a-f]{2})/gi, '%25'));
    return true;
  } catch {
    return false;
  }
}

const NOT_HTTP = 'must use the http or https scheme';

/** Diagnose a rejected URL without copying any URL value into the error. */
export function urlProblem(text: unknown): string {
  if (typeof text !== 'string') return 'must be an absolute URL';
  const clean = cleanedUrl(text);
  const scheme = /^[A-Za-z][A-Za-z0-9+.-]*:/.exec(clean)?.[0];
  if (scheme === undefined) return 'must be an absolute URL';
  if (!/^https?:$/i.test(scheme)) return NOT_HTTP;
  if (hasAuthority(clean) && parseUrl(text) !== undefined) return 'query must be UTF-8';
  const target = clean.slice(scheme.length).replaceAll('\\', '/').replace(/^\/+/, '');
  const authority = target.split(/[/?#]/, 1)[0] ?? '';
  const hostPort = authority.slice(authority.lastIndexOf('@') + 1);
  const bracketed = hostPort.startsWith('[');
  const colon = bracketed ? hostPort.indexOf(']:') : hostPort.indexOf(':');
  if (colon >= 0) {
    // Keep a bracketed IPv6 host intact when removing its port.
    const host = hostPort.slice(0, colon + (bracketed ? 1 : 0));
    if (parseUrl(`${scheme}//${host}/`) !== undefined) return 'has an invalid port';
  }
  return 'has an invalid host';
}

/**
 * The request in the form that the key uses: the method in upper case, the canonical URL, and the
 * header names in lower case. It assumes that `checkRequest` passed the request.
 */
function normalizeMetadata(request: CassetteRequest, url: string): CassetteRequest {
  const normal: CassetteRequest = { method: request.method.toUpperCase(), url };
  const headers = Object.entries(request.headers ?? {}).map(
    ([name, value]) => [name.toLowerCase(), value] as const,
  );
  if (headers.length > 0) normal.headers = Object.fromEntries(headers);
  if (request.text !== undefined) normal.text = request.text;
  if (request.bodySha256 !== undefined) normal.bodySha256 = request.bodySha256;
  return normal;
}

type Position = number | { position: number };
type MakeSlot<T> = (entry: CassetteEntry, position: number, normal: CassetteRequest) => T;

/** Copy a factory input as plain JSON, then validate its fields and request keys. */
export function indexCassette<T extends Position>(
  cassette: unknown,
  who: string,
  makeSlot: MakeSlot<T>,
): Map<string, T> {
  return indexCheckedCassette(cassetteArray(copyPlainJson(cassette, who), who), who, makeSlot);
}

/** Validate the parsed output of a cassette reader. No runtime slots are needed. */
export function validateCassetteData(cassette: unknown, who: string): Cassette {
  const rows = cassetteArray(cassette, who);
  indexCheckedCassette(rows, who, (_entry, position) => position);
  return rows;
}

/** Check fields before the writer reads its pre-serialization snapshot. */
export function checkCassetteFields(cassette: unknown, who: string): Cassette {
  const rows = cassetteArray(cassette, who);
  for (let position = 0; position < rows.length; position++) {
    checkEntry(rows[position], `cassette[${position}]`, who, false);
  }
  return rows;
}

function cassetteArray(cassette: unknown, who: string): Cassette {
  if (!Array.isArray(cassette)) {
    throw problem(who, `the cassette must be an array of entries, got ${describeValue(cassette)}`);
  }
  return cassette as Cassette;
}

function indexCheckedCassette<T extends Position>(
  cassette: Cassette,
  who: string,
  makeSlot: MakeSlot<T>,
): Map<string, T> {
  const entries = new Map<string, T>();
  for (const [position, entry] of cassette.entries()) {
    const path = `cassette[${position}]`;
    const url = checkEntry(entry, path, who, true);
    const normal = normalizeMetadata(entry.request, url);
    const key = keyOf(normal, entry.request.body, path, who);
    const previous = entries.get(key);
    if (previous !== undefined) {
      const first = typeof previous === 'number' ? previous : previous.position;
      throw problem(who, `${path} has the same request as cassette[${first}]; keep one entry`);
    }
    entries.set(key, makeSlot(entry, position, normal));
  }
  return entries;
}

/** Check the original key bodies before JSON serialization can normalize their numbers. */
export function validateOriginalBodies(cassette: Cassette, who: string): void {
  for (const [position, { request }] of cassette.entries()) {
    if (request.body === undefined) continue;
    try {
      canonicalJson(request.body);
    } catch (error) {
      throw problem(who, `cassette[${position}].request is not JSON: ${errorMessage(error)}`);
    }
  }
}

/** Combine normal metadata with an already canonical body. Only the body uses its depth budget. */
export function requestKey(metadata: CassetteRequest, fragment: string | undefined): string {
  const key = canonicalJson(metadata);
  return fragment === undefined ? key : `{"body":${fragment},${key.slice(1)}`;
}

/** The canonical JSON of a normal request: what two requests are compared by. */
function keyOf(metadata: CassetteRequest, body: unknown, path: string, who: string): string {
  try {
    return requestKey(metadata, body === undefined ? undefined : canonicalJson(body));
  } catch (error) {
    throw problem(who, `${path}.request is not JSON: ${errorMessage(error)}`);
  }
}

function problem(who: string, text: string): TypeError {
  return misuseError(`${who}: ${text}`);
}

function checkEntry(value: unknown, path: string, who: string, jsonChecked: boolean): string {
  if (!isPlainObject(value)) {
    throw problem(
      who,
      `${path} must be an object with a request and responses, got ${describeValue(value)}`,
    );
  }
  if (!jsonChecked) requireEnumerable(value, 'request', path, who);
  const { request, responses } = value;
  const url = checkRequest(request, `${path}.request`, who, jsonChecked);
  checkResponses(responses, `${path}.responses`, who, jsonChecked);
  return url;
}

function checkRequest(value: unknown, path: string, who: string, jsonChecked: boolean): string {
  if (!isPlainObject(value)) {
    throw problem(who, `${path} must be an object, got ${describeValue(value)}`);
  }
  const { method, url, headers, body, text, bodySha256 } = value;
  if (!jsonChecked) {
    requireEnumerable(value, 'method', path, who, method !== undefined);
    requireEnumerable(value, 'url', path, who, url !== undefined);
    requireEnumerable(value, 'headers', path, who, headers !== undefined);
    requireEnumerable(value, 'body', path, who, body !== undefined);
    requireEnumerable(value, 'text', path, who, text !== undefined);
    requireEnumerable(value, 'bodySha256', path, who, bodySha256 !== undefined);
  }
  if (typeof method !== 'string' || method.trim() === '') {
    throw problem(
      who,
      `${path}.method must be an HTTP method such as "POST", got ${describeValue(method)}`,
    );
  }
  const canonical = typeof url === 'string' ? canonicalUrl(url) : undefined;
  if (canonical === undefined) {
    throw problem(who, `${path}.url ${urlProblem(url)}`);
  }
  if (
    typeof url === 'string' &&
    url.includes(LEGACY_REPLACEMENT_ESCAPE) &&
    new URL(url).search.includes(LEGACY_REPLACEMENT_ESCAPE)
  ) {
    throw problem(
      who,
      `${path}.url may have a merged query key; set this cassette aside and re-record from an empty cassette`,
    );
  }
  checkRequestBody(body, text, bodySha256, path, who);
  if (headers !== undefined) checkHeaders(headers, `${path}.headers`, who);
  return canonical;
}

function checkRequestBody(
  body: unknown,
  text: unknown,
  bodySha256: unknown,
  path: string,
  who: string,
): void {
  if (body !== undefined && text !== undefined) {
    throw problem(who, `${path} has a body and a text: it can have only one of them`);
  }
  if (bodySha256 !== undefined) {
    if (
      typeof bodySha256 !== 'string' ||
      bodySha256.length !== 64 ||
      /[^0-9a-f]/u.test(bodySha256)
    ) {
      throw problem(who, `${path}.bodySha256 must be 64 lowercase hexadecimal digits`);
    }
    if (body !== undefined || text !== undefined) {
      throw problem(who, `${path}.bodySha256 cannot appear with body or text`);
    }
  }
  if (text !== undefined && typeof text !== 'string') {
    throw problem(who, `${path}.text must be a string, got ${describeValue(text)}`);
  }
  if (typeof text === 'string' && isLegacyFetchText(text)) {
    throw problem(
      who,
      `${path}.text may be an old Fetch key; set this cassette aside and re-record from an empty cassette`,
    );
  }
}

function isLegacyFetchText(text: string): boolean {
  if (!text.includes('\ufffd')) return false;
  try {
    canonicalJson(JSON.parse(text));
    return true;
  } catch {
    return false;
  }
}

function requireEnumerable(value: object, key: string, path: string, who: string, required = true) {
  if (required && !Object.prototype.propertyIsEnumerable.call(value, key)) {
    throw problem(who, `${path}.${key} must be an own enumerable property; use parsed JSON data`);
  }
}

function checkHeaders(value: unknown, path: string, who: string, stream = false): void {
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
    const lower = name.toLowerCase();
    if (seen.has(lower)) {
      throw problem(who, `${path} has the header ${describeValue(name)} twice, in two cases`);
    }
    seen.add(lower);
    if (stream) checkStreamHeader(name, lower, text, path, who);
  }
}

function checkStreamHeader(
  name: string,
  lower: string,
  text: string,
  path: string,
  who: string,
): void {
  if (!(isHeaderToken(name) && isHeaderByteString(text))) {
    throw problem(
      who,
      `${path}[${describeValue(name)}] needs an HTTP token name and a Latin-1 value without NUL, CR, or LF`,
    );
  }
  if (lower === 'content-encoding' && !/^[ \t]*identity[ \t]*$/i.test(text)) {
    throw problem(who, `${path}.content-encoding must be absent or identity for decoded chunks`);
  }
}

function checkResponses(value: unknown, path: string, who: string, jsonChecked: boolean): void {
  const length = Array.isArray(value) ? value.length : 0;
  if (length === 0) {
    throw problem(
      who,
      `${path} must be an array with at least one response, got ${describeValue(value)}`,
    );
  }
  const list = value as unknown[];
  for (let position = 0; position < length; position++) {
    const response = list[position];
    checkResponse(response, `${path}[${position}]`, who, jsonChecked);
  }
}

function checkResponse(value: unknown, path: string, who: string, jsonChecked: boolean): void {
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
    if (!jsonChecked) checkResponseBody(body, `${path}.body`, who);
    return;
  }
  if (body !== undefined) {
    throw problem(who, `${path} has a body and chunks: it can have only one`);
  }
  checkHeaders(headers, `${path}.headers`, who, true);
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
