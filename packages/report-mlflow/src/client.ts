import { infrastructureError } from '@trialkit/core';
import { describeValue, errorMessage, isPlainObject } from '@trialkit/core/util';

/**
 * The part of `fetch` that this package uses. The global `fetch` fits. `signal` aborts when the
 * request takes longer than `requestTimeoutMs`.
 */
export type Fetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string; signal: AbortSignal },
) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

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
 * start of the body.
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
    return modelVersionOf(await this.#send('GET', path), `GET ${path}`);
  }

  /**
   * The version of a registered model that an alias points to:
   * https://mlflow.org/docs/latest/api_reference/rest-api.html#get-model-version-by-alias
   */
  async modelVersionByAlias(name: string, alias: string): Promise<ModelVersion> {
    const path = `/api/2.0/mlflow/registered-models/alias?name=${encodeURIComponent(name)}&alias=${encodeURIComponent(alias)}`;
    return modelVersionOf(await this.#send('GET', path), `GET ${path}`);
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
        if (!hasStatus(error)) {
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

  async #send(method: 'GET' | 'POST', path: string, body?: unknown): Promise<unknown> {
    const authorization = await this.#authorization();
    const headers: Record<string, string> = {
      accept: 'application/json',
      ...(authorization !== undefined && { authorization }),
      ...(body !== undefined && { 'content-type': 'application/json' }),
    };

    let reply: { ok: boolean; status: number; text: string };
    try {
      reply = await this.#exchange(method, path, headers, body);
    } catch (cause) {
      throw infrastructureError(`mlflow: ${method} ${path} failed: ${errorMessage(cause)}`, {
        cause,
      });
    }
    if (!reply.ok) throw httpFailure(method, path, reply.status, reply.text);
    return parseReply(method, path, reply.text);
  }

  /**
   * One request, from the call of `fetch` to the end of the reply body, within the time limit. The
   * timer is a ref'd `setTimeout`: `AbortSignal.timeout` does not keep a plain Node.js or Bun
   * process alive. The limit also holds for a `fetch` that ignores the signal.
   */
  async #exchange(
    method: string,
    path: string,
    headers: Record<string, string>,
    body: unknown,
  ): Promise<{ ok: boolean; status: number; text: string }> {
    const controller = new AbortController();
    const { promise: timedOut, reject } = Promise.withResolvers<never>();
    const timer = setTimeout(() => {
      controller.abort();
      reject(new Error(`no reply within ${this.#timeoutMs} ms`));
    }, this.#timeoutMs);
    const exchange = async () => {
      const response = await this.#fetch()(`${this.#base}${path}`, {
        method,
        headers,
        signal: controller.signal,
        ...(body !== undefined && { body: JSON.stringify(body) }),
      });
      return { ok: response.ok, status: response.status, text: await response.text() };
    };
    try {
      return await Promise.race([exchange(), timedOut]);
    } finally {
      clearTimeout(timer);
    }
  }

  async #authorization(): Promise<string | undefined> {
    const token = typeof this.#token === 'function' ? await this.#token() : this.#token;
    if (token === undefined) return undefined;
    if (typeof token !== 'string' || token.trim() === '') {
      throw new TypeError(
        `mlflow: the token must be a non-empty string, got ${describeValue(token)}`,
      );
    }
    return `Bearer ${token}`;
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

interface HttpFailure extends Error {
  status: number;
  /** The `error_code` of the JSON body, for example `RESOURCE_DOES_NOT_EXIST`. */
  errorCode: string | undefined;
}

function httpFailure(method: string, path: string, status: number, text: string): HttpFailure {
  const flat = text.replace(/\s+/g, ' ').trim();
  const shown = flat.length > MAX_BODY_SHOWN ? `${flat.slice(0, MAX_BODY_SHOWN)}…` : flat;
  const message = `mlflow: ${method} ${path} returned ${status}: ${shown === '' ? '(no body)' : shown}`;
  let errorCode: string | undefined;
  try {
    const code = pick(JSON.parse(text), ['error_code']);
    if (typeof code === 'string') errorCode = code;
  } catch {
    // The body is not JSON, for example the page of a proxy. There is no error code.
  }
  return Object.assign(infrastructureError(message), { status, errorCode });
}

/** True for the failure of a request that got an answer from the server, with any HTTP status. */
function hasStatus(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    typeof (error as Partial<HttpFailure>).status === 'number'
  );
}

/** The `error_code` of an HTTP failure, or undefined for any other thrown value. */
function errorCodeOf(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const { errorCode } = error as Partial<HttpFailure>;
  return typeof errorCode === 'string' ? errorCode : undefined;
}

function parseReply(method: string, path: string, text: string): unknown {
  if (text.trim() === '') return {};
  try {
    return JSON.parse(text);
  } catch {
    const shown = text.length > MAX_BODY_SHOWN ? `${text.slice(0, MAX_BODY_SHOWN)}…` : text;
    throw infrastructureError(
      `mlflow: ${method} ${path} replied with text that is not JSON: ${shown}`,
    );
  }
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
function modelVersionOf(reply: unknown, call: string): ModelVersion {
  const text = required(reply, ['model_version', 'version'], call);
  const version = /^[1-9]\d*$/.test(text) ? Number(text) : Number.NaN;
  if (!Number.isSafeInteger(version)) {
    throw infrastructureError(
      `mlflow: the reply of ${call} has the version ${describeValue(text)}, which is no version number`,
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
