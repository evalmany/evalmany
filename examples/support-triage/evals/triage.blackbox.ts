// Same dataset and checks as the component eval. The task is `POST /triage` and does not import the service.
// Importing this file runs nothing. The service reports no task tokens, so a trial counts the judge only.
//
// `connect`, the health check and the HTTP calls are the same client as in
// examples/blackbox/evals/blackbox.ts. Each example stays copyable on its own, so a fix goes into both.
import {
  defineEval,
  infrastructureError,
  type ModelClient,
  type TrialContext,
} from '@trialkit/core';
import { errorMessage, isPlainObject } from '@trialkit/core/util';
import type { Triage } from '../src/triage.ts';
import { checks, tickets, triageScorers, trialPolicy } from './triage.eval.ts';

/** A service that is up answers its health check in milliseconds. */
export const SETUP_TIMEOUT_MS = 10_000;

export interface Service {
  /** The base URL, for example `http://127.0.0.1:8787` or `https://triage.example.com/api`. */
  url: string;
  /**
   * The setup check, `GET /health`. It runs once, when the first case asks. It resolves to the
   * reason when the service is not ready, and to `undefined` when it is. It never rejects.
   */
  ready(): Promise<string | undefined>;
}

export function connect(url: string): Service {
  if (!(URL.canParse(url) && /^https?:$/.test(new URL(url).protocol))) {
    throw new TypeError(
      `the service URL "${url}" is not an absolute http or https URL, for example http://127.0.0.1:8787`,
    );
  }
  let ready: Promise<string | undefined> | undefined;
  return { url, ready: () => (ready ??= checkHealth(url)) };
}

export function blackboxEval(service: Service, judge?: ModelClient) {
  return defineEval({
    name: 'support-triage-blackbox',
    dataset: tickets,
    task: async (ticket, ctx) => {
      // With no service there is nothing to measure: skip the case, with the reason.
      const problem = await service.ready();
      if (problem) ctx.skip(problem);
      return callTriage(service.url, ticket, ctx);
    },
    scorers: triageScorers(judge),
    ...trialPolicy,
    checks,
  });
}

/** `POST /triage`. A response that is not a triage is an error of the service, never a failed score. */
async function callTriage(baseUrl: string, ticket: string, ctx: TrialContext): Promise<Triage> {
  const url = endpoint(baseUrl, 'triage');
  // The request goes on the trial first, so that a trial that cannot connect has it too.
  ctx.attach('request', { method: 'POST', url, body: { ticket } });
  let response: Response;
  let text: string;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ticket }),
      signal: ctx.signal,
    });
    text = await response.text();
  } catch (cause) {
    throw infrastructureError(`POST ${url}: request or body read failed`, { cause });
  }
  const requestId = response.headers.get('x-request-id');
  // The id is the key to the service's own log line. With a tracing backend, put its trace id here.
  if (requestId) ctx.traceId = requestId;
  ctx.attach('response', { status: response.status, requestId, body: text });
  if (!response.ok)
    throw infrastructureError(`POST ${url}: HTTP ${response.status}: ${clip(text)}`);
  return readTriage(text, url);
}

/** The shape of the response. The scorers judge the values: an unknown category or a priority of 7 fails them. */
function readTriage(text: string, url: string): Triage {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw infrastructureError(`POST ${url}: the response is not JSON: ${clip(text)}`);
  }
  if (isPlainObject(value)) {
    const { category, priority, summary } = value;
    if (
      typeof category === 'string' &&
      typeof priority === 'number' &&
      typeof summary === 'string'
    ) {
      // Strings and a number: the type only says what the scorers read.
      return { category, priority, summary } as Triage;
    }
  }
  throw infrastructureError(`POST ${url}: the response is not a triage: ${clip(text)}`);
}

/** `GET /health`. The reason that the service is not ready, or nothing when it is. */
async function checkHealth(baseUrl: string): Promise<string | undefined> {
  const url = endpoint(baseUrl, 'health');
  const controller = new AbortController();
  // A timer that is not unref'd: `AbortSignal.timeout` would not keep a plain Node.js process alive.
  const timer = setTimeout(() => controller.abort(), SETUP_TIMEOUT_MS);
  try {
    const response = await fetch(url, { signal: controller.signal });
    await response.text();
    return response.ok ? undefined : `setup failed: GET ${url}: HTTP ${response.status}`;
  } catch (error) {
    const reason = controller.signal.aborted
      ? `no answer within ${SETUP_TIMEOUT_MS} ms`
      : describeFailure(error);
    return `setup failed: GET ${url}: ${reason}`;
  } finally {
    clearTimeout(timer);
  }
}

/** `<base>/<path>`, with or without a slash at the end of `base`: a service can sit under a prefix. */
function endpoint(base: string, path: string): string {
  return new URL(path, base.endsWith('/') ? base : `${base}/`).href;
}

/** The message of an error and of its cause: `fetch failed (connect ECONNREFUSED 127.0.0.1:8787)`. */
function describeFailure(error: unknown): string {
  const cause =
    typeof error === 'object' && error !== null && 'cause' in error ? error.cause : undefined;
  return cause === undefined
    ? errorMessage(error)
    : `${errorMessage(error)} (${errorMessage(cause)})`;
}

function clip(text: string): string {
  return text.length > 200 ? `${text.slice(0, 200)}…` : text;
}
