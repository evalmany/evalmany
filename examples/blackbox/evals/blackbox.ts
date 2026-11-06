// The black-box eval of the note router. Importing this file runs nothing. The task calls the
// service over HTTP (`POST /route`), as the client of a user does, so it needs only the URL. It does
// not import the service.
//
//   - The environment is configuration: `connect(url)`. The Vitest file reads `BLACKBOX_URL`.
//   - A setup step that fails skips every case with the reason, and the run fails. The task calls
//     `ctx.skip`. The suite sets `partialChecks: 'fail'` (`runOptions`), so a set check that covers
//     skipped cases fails. Without that, a service that is down shows as a page of skipped tests.
//   - A status other than 2xx, a body that is not JSON, and a body that is not a route are errors of
//     the service (`infrastructureError`). A wrong queue, urgency or title fails a scorer.
//   - Each trial records the request and the response, and the request id as its trace link.
import {
  type Dataset,
  defineEval,
  infrastructureError,
  rate,
  type TrialContext,
  tag,
} from '@trialkit/core';
import { errorMessage, isPlainObject } from '@trialkit/core/util';
import { exact, numeric } from '@trialkit/scorers';
import dataset from './notes.json' with { type: 'json' };

/** A service that is up answers its health check in milliseconds. The limit is the deadline. */
export const SETUP_TIMEOUT_MS = 10_000;

/**
 * The setup check allows {@link SETUP_TIMEOUT_MS}. The trial limit is longer, so a service that
 * does not answer skips the cases instead of ending the trial on the trial clock. `partialChecks:
 * 'fail'` makes a set check fail when those cases were skipped.
 */
export const runOptions = {
  partialChecks: 'fail',
  trialTimeoutMs: 20_000,
} as const;

/** The JSON a client reads. The scorers judge the values; the parser only checks the shape. */
export interface Route {
  queue: string;
  urgency: number;
  title: string;
}

export type Expected = Route;

export const notes = dataset as Dataset<string, Expected>;

/** The service under test. */
export interface Service {
  /** The base URL, for example `http://127.0.0.1:8787` or `https://router.example.com/api`. */
  url: string;
  /**
   * The setup check, `GET /health`. It runs once, when the first case asks. It resolves to the
   * reason when the service is not ready, and to `undefined` when it is. It never rejects.
   */
  ready(): Promise<string | undefined>;
}

/** Throws a `TypeError` when `url` is not an absolute `http` or `https` URL. */
export function connect(url: string): Service {
  if (!(URL.canParse(url) && /^https?:$/.test(new URL(url).protocol))) {
    throw new TypeError(
      `the service URL "${url}" is not an absolute http or https URL, for example http://127.0.0.1:8787`,
    );
  }
  let ready: Promise<string | undefined> | undefined;
  return { url, ready: () => (ready ??= checkHealth(url)) };
}

const queueScore = exact({
  name: 'queue',
  output: (route: Route) => route.queue,
  expected: (expected: Expected) => expected.queue,
});

const urgencyScore = numeric({
  name: 'urgency',
  output: (route: Route) => route.urgency,
  expected: (expected: Expected) => expected.urgency,
});

const titleScore = exact({
  name: 'title',
  output: (route: Route) => route.title,
  expected: (expected: Expected) => expected.title,
});

/** Every case tagged `regression` must pass. The service is deterministic, so one trial is enough. */
export const checks = [rate({ name: 'regressions', where: tag('regression') }).atLeast(1)];

/** The task of the eval: one health check, then `POST /route`. A failed check skips the case. */
export function httpTask(service: Service) {
  return async (note: string, ctx: TrialContext): Promise<Route> => {
    const problem = await service.ready();
    if (problem) ctx.skip(problem);
    return callRoute(service.url, note, ctx);
  };
}

export function blackboxEval(service: Service) {
  return defineEval({
    name: 'note-router',
    dataset: notes,
    task: httpTask(service),
    scorers: [queueScore, urgencyScore, titleScore],
    trials: 1,
    verdict: 'all',
    checks,
  });
}

/** `POST /route`. A response that is not a route is an error of the service, never a failed score. */
async function callRoute(baseUrl: string, note: string, ctx: TrialContext): Promise<Route> {
  const url = endpoint(baseUrl, 'route');
  // The request goes on the trial first, so that a trial that cannot connect has it too.
  ctx.attach('request', { method: 'POST', url, body: { note } });
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ note }),
    signal: ctx.signal,
  });
  const text = await response.text();
  const requestId = response.headers.get('x-request-id');
  // The id is the key to the service's own log line. With a tracing backend, put its trace id here.
  if (requestId) ctx.traceId = requestId;
  ctx.attach('response', { status: response.status, requestId, body: text });
  if (!response.ok) {
    throw infrastructureError(`POST ${url}: HTTP ${response.status}: ${clip(text)}`);
  }
  return readRoute(text, url);
}

/** The shape of the response. The scorers judge the values: an unknown queue or an urgency of 9 fails them. */
function readRoute(text: string, url: string): Route {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw infrastructureError(`POST ${url}: the response is not JSON: ${clip(text)}`);
  }
  if (isPlainObject(value)) {
    const { queue, urgency, title } = value;
    if (typeof queue === 'string' && typeof urgency === 'number' && typeof title === 'string') {
      return { queue, urgency, title };
    }
  }
  throw infrastructureError(`POST ${url}: the response is not a route: ${clip(text)}`);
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
