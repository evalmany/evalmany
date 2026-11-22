import { infrastructureError } from '@trialkit/core';
import { describeValue, errorMessage, isPlainObject } from '@trialkit/core/util';

/**
 * The part of `fetch` that this package uses. The global `fetch` fits. `signal` aborts when the
 * request takes longer than `requestTimeoutMs`. `redirect` is always `manual`: the client follows
 * no redirect, so that the data of a run never goes to a host that `host` does not name.
 */
export type Fetch = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body?: string;
    signal: AbortSignal;
    redirect: 'manual';
  },
) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

const KINDS: Record<string, string> = {
  undefined: 'undefined',
  boolean: 'a boolean',
  number: 'a number',
  bigint: 'a bigint',
  symbol: 'a symbol',
  function: 'a function',
  object: 'an object',
};

/**
 * What kind of value this is, in words (`a number`, `an object`, `null`). A message about a token or
 * a host uses it in place of `describeValue`: the text of such a value can be a secret, and a log
 * prints the message. A string is `a string`, or `a blank string` when it has no text but white space.
 */
export function kindOf(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'string') return value.trim() === '' ? 'a blank string' : 'a string';
  return Array.isArray(value) ? 'an array' : (KINDS[typeof value] ?? 'a value');
}

/** A bearer token, or a function that returns one. The client calls the function for each request. */
export type Token = string | (() => string | Promise<string>);

/** What one `runs/log-batch` call takes: https://mlflow.org/docs/latest/api_reference/rest-api.html#log-batch */
export const LIMITS = { metrics: 1000, params: 100, tags: 100, total: 1000 } as const;

/** A param or a tag. */
export interface Entry {
  key: string;
  value: string;
}

export interface Metric {
  key: string;
  value: number;
  /** Milliseconds since the epoch. */
  timestamp: number;
  step: number;
}

export interface Batch {
  metrics?: readonly Metric[];
  params?: readonly Entry[];
  tags?: readonly Entry[];
}

export interface NewRun {
  experimentId: string;
  name: string;
  /** Milliseconds since the epoch. */
  startTime: number;
  tags: readonly Entry[];
}

/** A version of a registered model: the part of it that `loadPrompt` needs. */
export interface ModelVersion {
  /** The version number, from 1. */
  version: number;
  /** The tags of the version. A tag that has no value is not in the map. */
  tags: ReadonlyMap<string, string>;
}

const MAX_BODY_SHOWN = 300;

/**
 * The part of the MLflow REST API that the reporter and `loadPrompt` use, over `fetch`. A reply
 * that is not 2xx throws an `InfrastructureError` with the method, the path, the status and the
 * start of the body. No error text holds the token of the request: it reads `[redacted]` there.
 */
export class MlflowApi {
  readonly #base: string;
  readonly #token: Token | undefined;
  readonly #fetch: () => Fetch;
  readonly #timeoutMs: number;

  /** `fetch` is a function so that a `fetch` that the app replaces later still gets the calls. */
  constructor(base: string, token: Token | undefined, fetch: () => Fetch, timeoutMs: number) {
    this.#base = base;
    this.#token = token;
    this.#fetch = fetch;
    this.#timeoutMs = timeoutMs;
  }

  /** The id of the experiment with this name. Creates the experiment when there is none. */
  async experimentByName(name: string): Promise<string> {
    const found = await this.#findExperiment(name);
    if (found !== undefined) return found;
    try {
      const reply = await this.#send('POST', '/api/2.0/mlflow/experiments/create', { name });
      return required(reply, ['experiment_id'], 'POST /api/2.0/mlflow/experiments/create');
    } catch (error) {
      // Another process can create the experiment between our lookup and our create. Databricks
      // may report this as ALREADY_EXISTS. https://docs.databricks.com/api/experiments/v1/create-experiment
      if (!['RESOURCE_ALREADY_EXISTS', 'ALREADY_EXISTS'].includes(errorCodeOf(error) ?? '')) {
        throw error;
      }
      const raced = await this.#findExperiment(name);
      if (raced === undefined) throw error;
      return raced;
    }
  }

  /** Returns the id of the run. */
  async createRun({ experimentId, name, startTime, tags }: NewRun): Promise<string> {
    const reply = await this.#send('POST', '/api/2.0/mlflow/runs/create', {
      experiment_id: experimentId,
      run_name: name,
      start_time: startTime,
      tags,
    });
    return required(reply, ['run', 'info', 'run_id'], 'POST /api/2.0/mlflow/runs/create');
  }

  /** Logs the metrics, params and tags in as many calls as the limits of MLflow need. */
  async logBatch(runId: string, batch: Batch): Promise<void> {
    for (const part of batches(batch)) {
      await this.#send('POST', '/api/2.0/mlflow/runs/log-batch', { run_id: runId, ...part });
    }
  }

  async updateRun(runId: string, status: 'FINISHED' | 'FAILED', endTime: number): Promise<void> {
    await this.#send('POST', '/api/2.0/mlflow/runs/update', {
      run_id: runId,
      status,
      end_time: endTime,
    });
  }

  /**
   * The version of a registered model that has this number. MLflow keeps a prompt as a registered
   * model, so this reads a prompt too:
   * https://mlflow.org/docs/latest/api_reference/rest-api.html#get-modelversion
   */
  async modelVersion(name: string, version: number): Promise<ModelVersion> {
    const path = `/api/2.0/mlflow/model-versions/get?name=${encodeURIComponent(name)}&version=${version}`;
    const { reply, token } = await this.#call('GET', path);
    return modelVersionOf(reply, `GET ${path}`, token);
  }

  /**
   * The version of a registered model that an alias points to:
   * https://mlflow.org/docs/latest/api_reference/rest-api.html#get-model-version-by-alias
   */
  async modelVersionByAlias(name: string, alias: string): Promise<ModelVersion> {
    const path = `/api/2.0/mlflow/registered-models/alias?name=${encodeURIComponent(name)}&alias=${encodeURIComponent(alias)}`;
    const { reply, token } = await this.#call('GET', path);
    return modelVersionOf(reply, `GET ${path}`, token);
  }

  /**
   * Sends the assessments one after the other. When the server answers an assessment with an error
   * (for example 404, because the trace belongs to another backend), the others still go out. When
   * there is no answer (the server is not reachable, or the request timed out), the rest would
   * wait as long, so the loop stops. At the end, one error says how many were not sent.
   */
  async createAssessments(items: readonly { traceId: string; body: unknown }[]): Promise<void> {
    const failures: unknown[] = [];
    let unsent = 0;
    for (const [index, { traceId, body }] of items.entries()) {
      try {
        const path = `/api/3.0/mlflow/traces/${encodeURIComponent(traceId)}/assessments`;
        await this.#send('POST', path, body);
      } catch (error) {
        failures.push(error);
        // The server answered a failure that is in `answers`: the others still go out.
        if (!(error instanceof Error && answers.has(error))) {
          unsent = items.length - index - 1;
          break;
        }
      }
    }
    if (failures.length === 0) return;
    const failed = failures.length + unsent;
    throw infrastructureError(
      `mlflow: ${failed} of ${items.length} assessments were not sent. The first error: ${errorMessage(failures[0])}`,
      { cause: new AggregateError(failures) },
    );
  }

  /** The id of the active experiment with this name, or undefined when there is none. */
  async #findExperiment(name: string): Promise<string | undefined> {
    const path = `/api/2.0/mlflow/experiments/get-by-name?experiment_name=${encodeURIComponent(name)}`;
    let reply: unknown;
    try {
      reply = await this.#send('GET', path);
    } catch (error) {
      if (errorCodeOf(error) === 'RESOURCE_DOES_NOT_EXIST') return undefined;
      throw error;
    }
    // The endpoint also returns an experiment that was deleted, and a new run cannot go into it.
    if (pick(reply, ['experiment', 'lifecycle_stage']) === 'deleted') {
      throw new Error(
        `mlflow: experiment ${describeValue(name)} is deleted; restore it or use another name`,
      );
    }
    return required(reply, ['experiment', 'experiment_id'], `GET ${path}`);
  }

  /** The JSON of the reply to one request. */
  async #send(method: 'GET' | 'POST', path: string, body?: unknown): Promise<unknown> {
    return (await this.#call(method, path, body)).reply;
  }

  /**
   * One request. The time limit covers the token function and `fetch`, to the end of the reply
   * body. Every text of an error that comes from the server or from `fetch` goes through `redact`
   * with the token of this request, so no message, `cause` or error code holds the token. The
   * token goes back too, for the errors that the caller makes from the reply.
   */
  async #call(
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
  ): Promise<{ reply: unknown; token: string | undefined }> {
    // The timer is a ref'd `setTimeout`: `AbortSignal.timeout` does not keep a plain Node.js or Bun
    // process alive. The limit also holds for a token function or a `fetch` that ignores it.
    const controller = new AbortController();
    const limit = new Error(`no reply within ${this.#timeoutMs} ms`);
    const { promise: timedOut, reject } = Promise.withResolvers<never>();
    const timer = setTimeout(() => {
      controller.abort();
      reject(limit);
    }, this.#timeoutMs);

    let token: string | undefined;
    let tokenKnown = false;
    let reply: { ok: boolean; status: number; text: string };
    try {
      token = await Promise.race([this.#tokenValue(), timedOut]);
      tokenKnown = true;
      reply = await Promise.race([
        this.#exchange(method, path, token, body, controller.signal),
        timedOut,
      ]);
    } catch (error) {
      // An error of the token function is its own: it is no failure of the request.
      if (!tokenKnown && error !== limit) throw error;
      // With a token, the cause is a redacted copy: the original can hold the token in its message,
      // its stack or its own fields, and a log prints the cause too.
      const cause = token === undefined ? error : redactedCause(error, token);
      throw infrastructureError(`mlflow: ${method} ${path} failed: ${errorMessage(cause)}`, {
        cause,
      });
    } finally {
      clearTimeout(timer);
    }
    if (!reply.ok) throw httpFailure(method, path, reply.status, reply.text, token);
    return { reply: parseReply(method, path, reply.text, token), token };
  }

  /** One call of `fetch`, to the end of the reply body. */
  async #exchange(
    method: string,
    path: string,
    token: string | undefined,
    body: unknown,
    signal: AbortSignal,
  ): Promise<{ ok: boolean; status: number; text: string }> {
    const response = await this.#fetch()(`${this.#base}${path}`, {
      method,
      headers: {
        accept: 'application/json',
        ...(token !== undefined && { authorization: `Bearer ${token}` }),
        ...(body !== undefined && { 'content-type': 'application/json' }),
      },
      signal,
      redirect: 'manual',
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    return { ok: response.ok, status: response.status, text: await response.text() };
  }

  /** The token of one request: the value of the function for this request, or the literal token. */
  async #tokenValue(): Promise<string | undefined> {
    const token = typeof this.#token === 'function' ? await this.#token() : this.#token;
    if (token === undefined) return undefined;
    if (typeof token !== 'string' || token.trim() === '') {
      throw new TypeError(`mlflow: the token must be a non-empty string, got ${kindOf(token)}`);
    }
    return token;
  }
}

/**
 * Splits what one run logs into calls that stay inside the limits of MLflow, and keeps the order
 * of each kind. A call is far below the limit of 1 MB: a metric takes about 100 bytes.
 */
export function batches({ metrics = [], params = [], tags = [] }: Batch): Batch[] {
  const rest = { metrics: [...metrics], params: [...params], tags: [...tags] };
  const parts: Batch[] = [];
  while (rest.metrics.length + rest.params.length + rest.tags.length > 0) {
    const nextParams = rest.params.splice(0, LIMITS.params);
    const nextTags = rest.tags.splice(0, LIMITS.tags);
    const room = Math.min(LIMITS.metrics, LIMITS.total - nextParams.length - nextTags.length);
    const nextMetrics = rest.metrics.splice(0, room);
    parts.push({
      ...(nextMetrics.length > 0 && { metrics: nextMetrics }),
      ...(nextParams.length > 0 && { params: nextParams }),
      ...(nextTags.length > 0 && { tags: nextTags }),
    });
  }
  return parts;
}

/**
 * The `error_code` that the server sent (or `undefined`) for each failure that it answered, with
 * any HTTP status. A failure that got no answer is not in it. The client decides from this map
 * (create an experiment that is missing, send the next assessment), and the error shows only its
 * message, which has the token redacted.
 */
const answers = new WeakMap<Error, string | undefined>();

/** `text` is the body as the server sent it; the message has the token redacted. */
function httpFailure(
  method: string,
  path: string,
  status: number,
  text: string,
  token: string | undefined,
): Error {
  const flat = redact(text, token).replace(/\s+/g, ' ').trim();
  const shown = flat.length > MAX_BODY_SHOWN ? `${flat.slice(0, MAX_BODY_SHOWN)}…` : flat;
  const message = `mlflow: ${method} ${path} returned ${status}: ${shown === '' ? '(no body)' : shown}`;
  let sent: string | undefined;
  try {
    const code = pick(JSON.parse(text), ['error_code']);
    if (typeof code === 'string') sent = code;
  } catch {
    // The body is not JSON, for example the page of a proxy. There is no error code.
  }
  const failure = infrastructureError(message);
  answers.set(failure, sent);
  return failure;
}

/** The `error_code` of an HTTP failure as the server sent it, or undefined for any other value. */
function errorCodeOf(error: unknown): string | undefined {
  return error instanceof Error ? answers.get(error) : undefined;
}

function parseReply(
  method: string,
  path: string,
  text: string,
  token: string | undefined,
): unknown {
  if (text.trim() === '') return {};
  try {
    return JSON.parse(text);
  } catch {
    const safe = redact(text, token);
    const shown = safe.length > MAX_BODY_SHOWN ? `${safe.slice(0, MAX_BODY_SHOWN)}…` : safe;
    throw infrastructureError(
      `mlflow: ${method} ${path} replied with text that is not JSON: ${shown}`,
    );
  }
}

/**
 * The text with each occurrence of the token (and of the token without the white space around it)
 * replaced by `[redacted]`. A server or a `fetch` can echo the header that it got. Call it before
 * any cut of the text, so that a cut cannot leave the start of a token.
 */
function redact(text: string, token: string | undefined): string {
  if (token === undefined) return text;
  const trimmed = token.trim();
  return text.replaceAll(token, '[redacted]').replaceAll(trimmed, '[redacted]');
}

/**
 * A copy of a thrown value and of its chain of causes (the first 3 levels, as core records them)
 * as new errors with redacted messages. The original can hold the token in its message, its stack
 * or its own fields, and a log prints all of them. The copy keeps what a reader needs: the texts.
 */
function redactedCause(value: unknown, token: string, depth = 0): Error {
  const message = redact(errorMessage(value), token);
  if (
    depth < 3 &&
    typeof value === 'object' &&
    value !== null &&
    'cause' in value &&
    value.cause !== undefined
  ) {
    return new Error(message, { cause: redactedCause(value.cause, token, depth + 1) });
  }
  return new Error(message);
}

/** The value at the path in a JSON reply, or undefined. */
function pick(reply: unknown, path: readonly string[]): unknown {
  let value = reply;
  for (const key of path) value = isPlainObject(value) ? value[key] : undefined;
  return value;
}

/** The string at the path in a reply. Throws when the reply has none. */
function required(reply: unknown, path: readonly string[], call: string): string {
  const value = pick(reply, path);
  if (typeof value === 'string' && value !== '') return value;
  throw infrastructureError(`mlflow: the reply of ${call} has no "${path.join('.')}"`);
}

/** The number and the tags of the `model_version` in a reply. Throws when it has no valid number. */
function modelVersionOf(reply: unknown, call: string, token: string | undefined): ModelVersion {
  const text = required(reply, ['model_version', 'version'], call);
  const version = /^[1-9]\d*$/.test(text) ? Number(text) : Number.NaN;
  if (!Number.isSafeInteger(version)) {
    // The version is text of the server, so it goes through `redact` before `describeValue` cuts it.
    throw infrastructureError(
      `mlflow: the reply of ${call} has the version ${describeValue(redact(text, token))}, which is no version number`,
    );
  }
  const listed = pick(reply, ['model_version', 'tags']);
  const tags = new Map<string, string>();
  for (const tag of Array.isArray(listed) ? listed : []) {
    if (!isPlainObject(tag)) continue;
    const { key, value } = tag;
    if (typeof key === 'string' && typeof value === 'string') tags.set(key, value);
  }
  return { version, tags };
}
