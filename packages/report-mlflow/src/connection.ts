import { MAX_TIMER_MS } from '@trialkit/core/internal';
import { describeValue } from '@trialkit/core/util';
import type { Fetch, Token } from './client.js';

/** How to reach the server. `mlflowReporter`, `uploadJsonl` and `loadPrompt` take these options. */
export type Connection = {
  /**
   * The URL of the tracking server or of the Databricks workspace, for example
   * `http://localhost:5000` or `https://dbc-a1b2345c-d6e7.cloud.databricks.com`. It has no query
   * and no fragment. It may have a path, for a server behind a proxy.
   */
  host: string;
  /**
   * Sent as `Authorization: Bearer <token>`. A function is called before each request, so a token
   * that expires can be renewed. Default: no `Authorization` header.
   */
  token?: Token | undefined;
  /**
   * The time that one request to the server may take, in milliseconds, from the call of `fetch` to
   * the end of the reply body. A request that takes longer throws, like any request that fails.
   * An integer from 1 to 2147483647. Default: 30000.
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
      `${who}: token must be a non-empty string or a function, got ${describeValue(token)}`,
    );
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

/** The string, when it is not empty. Throws a `TypeError` that names the option otherwise. */
export function checkText(value: unknown, option: string, who: string): string {
  if (isText(value)) return value;
  throw new TypeError(`${who}: ${option} must be a non-empty string, got ${describeValue(value)}`);
}

/** The server URL without the slashes at its end. */
function checkHost(host: unknown, who: string): string {
  const problem = `${who}: host must be the http(s) URL of the server, such as https://mlflow.example.com, got ${describeValue(host)}`;
  if (!isText(host)) throw new TypeError(problem);
  let url: URL;
  try {
    url = new URL(host);
  } catch {
    throw new TypeError(problem);
  }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.search || url.hash) {
    throw new TypeError(problem);
  }
  return host.trim().replace(/\/+$/, '');
}
