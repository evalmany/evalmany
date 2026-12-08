import { MAX_TIMER_MS } from '@trialkit/core/internal';
import { describeValue } from '@trialkit/core/util';
import { type Fetch, kindOf, type Token } from './client.js';

/** How to reach the server. `mlflowReporter`, `uploadJsonl` and `loadPrompt` take these options. */
export type Connection = {
  /**
   * The URL of the tracking server or of the Databricks workspace, for example
   * `http://localhost:5000` or `https://dbc-a1b2345c-d6e7.cloud.databricks.com`. It has no user
   * name, no password, no query and no fragment. It may have a path, for a server behind a proxy.
   * It is ASCII: write a host name in punycode and percent-encode a path.
   */
  host: string;
  /**
   * Sent as `Authorization: Bearer <token>`. A function is called before each request, so a token
   * that expires can be renewed. Default: no `Authorization` header.
   */
  token?: Token | undefined;
  /**
   * The time that one request to the server may take, in milliseconds, from the call of the token
   * function (when `token` is a function) or of `fetch` to the end of the reply body. A request
   * that takes longer throws, like any request that fails. An integer from 1 to 2147483647.
   * Default: 30000.
   */
  requestTimeoutMs?: number | undefined;
  /** Default: the global `fetch`. Give one to add retries, headers or a proxy. */
  fetch?: Fetch | undefined;
};

/** The connection options after the check, in the form that `MlflowApi` takes. */
export interface ConnectionSettings {
  base: string;
  token: Token | undefined;
  fetch: () => Fetch;
  timeoutMs: number;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

/**
 * Checks the connection options of a function when it is called, so that a mistake never waits for
 * a request. `who` is the name of the function, for the messages.
 */
export function checkConnection(
  given: Partial<Record<string, unknown>>,
  who: string,
): ConnectionSettings {
  const { host, token, fetch: customFetch, requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS } = given;

  if (token !== undefined && typeof token !== 'function' && !isText(token)) {
    throw new TypeError(
      `${who}: token must be a non-empty string or a function, got ${kindOf(token)}`,
    );
  }
  if (typeof token === 'string' && !token.isWellFormed()) {
    // The message never shows the token.
    throw new TypeError(`${who}: token must not have a lone surrogate`);
  }
  if (customFetch !== undefined && typeof customFetch !== 'function') {
    throw new TypeError(`${who}: fetch must be a function, got ${describeValue(customFetch)}`);
  }
  if (customFetch === undefined && typeof globalThis.fetch !== 'function') {
    throw new TypeError(`${who}: this runtime has no global fetch; give the fetch option`);
  }
  if (
    typeof requestTimeoutMs !== 'number' ||
    !Number.isInteger(requestTimeoutMs) ||
    requestTimeoutMs < 1 ||
    requestTimeoutMs > MAX_TIMER_MS
  ) {
    throw new RangeError(
      `${who}: requestTimeoutMs must be an integer from 1 to ${MAX_TIMER_MS}, got ${describeValue(requestTimeoutMs)}`,
    );
  }
  return {
    base: checkHost(host, who),
    token: token as Token | undefined,
    // Read when a request goes out, so that a global `fetch` that the app replaces later is used.
    fetch: () => (customFetch ?? globalThis.fetch) as Fetch,
    timeoutMs: requestTimeoutMs,
  };
}

function isText(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

/**
 * The string, when it is not empty and UTF-8 can encode it. Throws a `TypeError` that names the
 * option otherwise: a lone surrogate would fail later, in the URL or the body of a request.
 */
export function checkText(value: unknown, option: string, who: string): string {
  if (!isText(value)) {
    throw new TypeError(
      `${who}: ${option} must be a non-empty string, got ${describeValue(value)}`,
    );
  }
  if (!value.isWellFormed()) {
    throw new TypeError(
      `${who}: ${option} must not have a lone surrogate, got ${describeValue(value)}`,
    );
  }
  return value;
}

const NOT_URL = 'a string that is not an http(s) URL';
const NOT_PRINTABLE_ASCII =
  'a string with a space, a control character, a backslash or a non-ASCII character inside (write a host name in punycode and percent-encode a path)';
const DOTTED_QUAD =
  /^(?:(?:25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])\.){3}(?:25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])$/;
const SERVER = /^(\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9_.-]+)(?::([0-9]+))?$/;

/** The server URL without the slashes at its end. The rule is in `spec/mlflow.md`, Connection. */
function checkHost(host: unknown, who: string): string {
  const refuse = (got: string) =>
    new TypeError(
      `${who}: host must be the http(s) URL of the server, such as https://mlflow.example.com, got ${got}`,
    );
  // The messages say what is wrong with the host, never what it is: a host can hold a password.
  if (typeof host !== 'string') throw refuse(kindOf(host));
  const text = host.replace(/^[ \t\n\r]+|[ \t\n\r]+$/g, '');
  if (text === '') throw refuse('a blank string');
  if (!/^[!-~]+$/.test(text) || text.includes('\\')) throw refuse(NOT_PRINTABLE_ASCII);
  const authority = /^https?:\/\/([^/?#]*)/i.exec(text)?.[1];
  if (authority === undefined) throw refuse(NOT_URL);
  if (authority.includes('@')) throw refuse('a URL with a user name or password');
  if (text.includes('?') || text.includes('#')) throw refuse('a URL with a query or a fragment');
  if (!isServer(authority)) throw refuse(NOT_URL);
  return text.replace(/\/+$/, '');
}

/** Whether the text is `host` or `host:port`: a name, a dotted quad or a valid IPv6 literal. */
function isServer(authority: string): boolean {
  const match = SERVER.exec(authority);
  if (match === null) return false;
  const [, host = '', port] = match;
  if (port !== undefined && Number(port) > 65535) return false;
  if (host.startsWith('[')) return isIpv6(host);
  return !/^[0-9.]+$/.test(host) || DOTTED_QUAD.test(host);
}

function isIpv6(literal: string): boolean {
  try {
    new URL(`http://${literal}`);
    return true;
  } catch {
    return false;
  }
}
