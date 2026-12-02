import { infrastructureError } from '@trialkit/core';
import { describeValue, errorMessage, isPlainObject } from '@trialkit/core/util';

/**
 * The part of `fetch` that this package uses. The global `fetch` fits. `signal` aborts when the
 * request exceeds `requestTimeoutMs` or ordinary run delivery is abandoned. A dispatched create
 * still waits within its original deadline for an id for cleanup. `redirect` is always `manual`.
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

/** A forward-only entry stream. A boundary retains its encoded entry for the next request. */
export class EntryCursor {
  readonly #values: readonly (Entry | Metric)[];
  readonly #encoder = new TextEncoder();
  #index = 0;
  #encoded: string | undefined;
  #size = 0;

  constructor(values: readonly (Entry | Metric)[]) {
    this.#values = values;
  }

  get remaining(): number {
    return this.#values.length - this.#index;
  }

  peek(): string {
    if (this.#encoded === undefined) {
      this.#encoded = JSON.stringify(this.#values[this.#index]);
      this.#size = this.#encoder.encode(this.#encoded).length;
    }
    return this.#encoded;
  }

  get size(): number {
    this.peek();
    return this.#size;
  }

  advance(): void {
    this.#index++;
    this.#encoded = undefined;
  }
}

export interface Batch {
  metrics?: EntryCursor;
  params?: EntryCursor;
  tags?: EntryCursor;
}

export interface NewRun {
  experimentId: string;
  name: string;
  /** Milliseconds since the epoch. */
  startTime: number;
  tags: EntryCursor;
}

/** A version of a registered model: the part of it that `loadPrompt` needs. */
export interface ModelVersion {
  /** The version number, from 1. */
  version: number;
  /** The tags of the version. A tag that has no value is not in the map. */
  tags: ReadonlyMap<string, string>;
}

interface RequestScope {
  signal: AbortSignal | undefined;
  keepDispatched?: true;
  accepted?: () => void;
  /** Lets the delivery owner shorten the in-flight request without issuing another one. */
  trackDeadline?: (shorten: (timeoutMs: number) => void) => void;
}

const MAX_BODY_SHOWN = 300;
const EXPIRED = Symbol('MLflow request expired');

function checkDeadline(deadline: number): void {
  if (performance.now() >= deadline) throw EXPIRED;
}

function requestFailure(method: string, path: string, error: unknown, token: string | undefined) {
  // The original error can hold the token in its message, stack or own fields.
  const cause = token === undefined ? error : redactedCause(error, token);
  return infrastructureError(`mlflow: ${method} ${path} failed: ${errorMessage(cause)}`, { cause });
}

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

  /** Creates the run and leaves tags that did not fit in the cursor for initial log batches. */
  async createRun(
    { experimentId, name, startTime, tags }: NewRun,
    signal?: AbortSignal,
  ): Promise<string> {
    signal?.throwIfAborted();
    const prefix = `${JSON.stringify({
      experiment_id: experimentId,
      run_name: name,
      start_time: startTime,
    }).slice(0, -1)},"tags":[`;
    let bytes = new TextEncoder().encode(prefix).length + 2;
    if (bytes > 1_000_000) {
      throw new RangeError(
        `mlflow: runs/create envelope requires ${bytes} bytes, limit is 1000000; shorten run_name or experiment_id`,
      );
    }
    const selected: string[] = [];
    while (tags.remaining > 0 && selected.length < LIMITS.tags) {
      const text = tags.peek();
      const size = tags.size + (selected.length > 0 ? 1 : 0);
      if (bytes + size > 1_000_000) break;
      selected.push(text);
      tags.advance();
      bytes += size;
    }
    const { reply } = await this.#call(
      'POST',
      '/api/2.0/mlflow/runs/create',
      `${prefix}${selected.join(',')}]}`,
      { signal, keepDispatched: true },
    );
    return required(reply, ['run', 'info', 'run_id'], 'POST /api/2.0/mlflow/runs/create');
  }

  /** Logs the metrics, params and tags in as many calls as the limits of MLflow need. */
  async logBatch(runId: string, batch: Batch, signal?: AbortSignal): Promise<void> {
    const bodies = batches(batch, runId);
    const scope = { signal };
    for (;;) {
      signal?.throwIfAborted();
      const next = bodies.next();
      if (next.done) return;
      await this.#call('POST', '/api/2.0/mlflow/runs/log-batch', next.value, scope);
    }
  }

  async updateRun(
    runId: string,
    status: 'FINISHED' | 'FAILED',
    endTime: number,
    scope?: RequestScope,
  ): Promise<void> {
    await this.#send(
      'POST',
      '/api/2.0/mlflow/runs/update',
      { run_id: runId, status, end_time: endTime },
      scope,
    );
  }

  /**
   * The version of a registered model that has this number. MLflow keeps a prompt as a registered
   * model, so this reads a prompt too:
   * https://mlflow.org/docs/latest/api_reference/rest-api.html#get-modelversion
   */
  async modelVersion(name: string, version: number): Promise<ModelVersion> {
    const path = `/api/2.0/mlflow/model-versions/get?name=${encodeURIComponent(name)}&version=${version}`;
    const { reply, token } = await this.#call('GET', path);
    return modelVersionOf(reply, `GET ${path}`, token, name, version);
  }

  /**
   * The version of a registered model that an alias points to:
   * https://mlflow.org/docs/latest/api_reference/rest-api.html#get-model-version-by-alias
   */
  async modelVersionByAlias(name: string, alias: string): Promise<ModelVersion> {
    const path = `/api/2.0/mlflow/registered-models/alias?name=${encodeURIComponent(name)}&alias=${encodeURIComponent(alias)}`;
    const { reply, token } = await this.#call('GET', path);
    return modelVersionOf(reply, `GET ${path}`, token, name);
  }

  /**
   * Sends the assessments one after the other. When the server answers an assessment with an error
   * (for example 404, because the trace belongs to another backend), the others still go out. When
   * there is no answer (the server is not reachable, or the request timed out), the rest would
   * wait as long, so the loop stops. At the end, one error says how many were not sent.
   */
  async createAssessments(
    items: readonly { traceId: string; body: unknown }[],
    signal?: AbortSignal,
  ): Promise<void> {
    const scope = { signal };
    const failures: unknown[] = [];
    let unsent = 0;
    for (const [index, { traceId, body }] of items.entries()) {
      signal?.throwIfAborted();
      try {
        const path = `/api/3.0/mlflow/traces/${encodeURIComponent(traceId)}/assessments`;
        await this.#send('POST', path, body, scope);
      } catch (error) {
        signal?.throwIfAborted();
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
  async #send(
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
    scope?: RequestScope,
  ): Promise<unknown> {
    scope?.signal?.throwIfAborted();
    const encoded = body === undefined ? undefined : JSON.stringify(body);
    return (await this.#call(method, path, encoded, scope)).reply;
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
    body?: string,
    scope?: RequestScope,
  ): Promise<{ reply: unknown; token: string | undefined }> {
    const signal = scope?.signal;
    signal?.throwIfAborted();
    let timeoutMs = this.#timeoutMs;
    let deadline = performance.now() + timeoutMs;
    // The timer is a ref'd `setTimeout`: `AbortSignal.timeout` does not keep a plain Node.js or Bun
    // process alive. The limit also holds for a token function or a `fetch` that ignores it.
    const controller = new AbortController();
    const { promise: stopped, reject } = Promise.withResolvers<never>();
    const expire = () => {
      controller.abort();
      reject(EXPIRED);
    };
    let timer: ReturnType<typeof setTimeout> | undefined = setTimeout(expire, timeoutMs);
    let dispatched = false;
    const abort = () => {
      if (dispatched && scope?.keepDispatched) return;
      controller.abort();
      reject(signal?.reason);
    };
    signal?.addEventListener('abort', abort, { once: true });

    let token: string | undefined;
    let response: { ok: boolean; status: number; text: string };
    try {
      scope?.trackDeadline?.((capMs) => {
        if (timer === undefined) return;
        const cap = performance.now() + capMs;
        if (cap >= deadline) return;
        deadline = cap;
        timeoutMs = capMs;
        clearTimeout(timer);
        timer = setTimeout(expire, capMs);
      });
      token = await Promise.race([this.#tokenValue(), stopped]);
      signal?.throwIfAborted();
      checkDeadline(deadline);
      dispatched = true;
      response = await Promise.race([
        this.#exchange(method, path, token, body, controller.signal),
        stopped,
      ]);
      checkDeadline(deadline);
    } catch (error) {
      if (!(scope?.keepDispatched && dispatched)) signal?.throwIfAborted();
      if (error === EXPIRED || performance.now() >= deadline) {
        controller.abort();
        const timeout = new Error(`no reply within ${timeoutMs} ms`);
        throw requestFailure(method, path, timeout, token);
      }
      // A timely token error is the app's.
      if (!dispatched) throw error;
      throw requestFailure(method, path, error, token);
    } finally {
      const pending = timer;
      timer = undefined;
      clearTimeout(pending);
      signal?.removeEventListener('abort', abort);
    }

    // A complete reply ends the transport deadline. Local diagnostics must keep its status.
    if (!scope?.keepDispatched) signal?.throwIfAborted();
    if (!response.ok) throw httpFailure(method, path, response.status, response.text, token);
    const reply = parseReply(method, path, response.text, token);
    scope?.accepted?.();
    return { reply, token };
  }

  /** One call of `fetch`, to the end of the reply body. */
  async #exchange(
    method: string,
    path: string,
    token: string | undefined,
    body: string | undefined,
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
      ...(body !== undefined && { body }),
    });
    return { ok: response.ok, status: response.status, text: await response.text() };
  }

  /** The token of one request: the value of the function for this request, or the literal token. */
  async #tokenValue(): Promise<string | undefined> {
    if (this.#token === undefined) return undefined;
    const token = typeof this.#token === 'function' ? await this.#token() : this.#token;
    if (typeof token !== 'string' || token.trim() === '') {
      throw new TypeError(`mlflow: the token must be a non-empty string, got ${kindOf(token)}`);
    }
    return token;
  }
}

/** Emits bounded encoded requests in order, retaining only the next batch and boundary entries. */
export function* batches({ metrics, params, tags }: Batch, runId: string): Generator<string> {
  const envelope = JSON.stringify({ run_id: runId });
  const envelopeBytes = new TextEncoder().encode(envelope).length;
  let bytes = 0;
  let total = 0;
  const take = (kind: keyof Batch, cursor: EntryCursor | undefined, limit: number): string[] => {
    const next: string[] = [];
    while (
      cursor !== undefined &&
      cursor.remaining > 0 &&
      next.length < limit &&
      total < LIMITS.total
    ) {
      const text = cursor.peek();
      const extra = cursor.size + (next.length === 0 ? kind.length + 6 : 1);
      if (bytes + extra > 1_000_000) {
        if (total === 0) {
          throw new RangeError(
            `mlflow: log-batch entry requires ${bytes + extra} bytes, limit is 1000000; shorten its value or run_id`,
          );
        }
        break;
      }
      next.push(text);
      cursor.advance();
      bytes += extra;
      total++;
    }
    return next;
  };
  while ((metrics?.remaining ?? 0) + (params?.remaining ?? 0) + (tags?.remaining ?? 0) > 0) {
    bytes = envelopeBytes;
    total = 0;
    const nextParams = take('params', params, LIMITS.params);
    const nextTags = take('tags', tags, LIMITS.tags);
    const nextMetrics = take('metrics', metrics, LIMITS.metrics);
    yield `${envelope.slice(0, -1)}${nextMetrics.length > 0 ? `,"metrics":[${nextMetrics.join(',')}]` : ''}${nextParams.length > 0 ? `,"params":[${nextParams.join(',')}]` : ''}${nextTags.length > 0 ? `,"tags":[${nextTags.join(',')}]` : ''}}`;
  }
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

/** Matches literal and percent-encoded characters without decoding unrelated server text. */
function tokenPattern(token: string): string {
  const encoder = new TextEncoder();
  return Array.from(token, (character) => {
    const literal = character.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');
    const encoded = Array.from(encoder.encode(character), (byte) =>
      `%${byte.toString(16).padStart(2, '0')}`.replace(
        /[a-f]/g,
        (hex) => `[${hex}${hex.toUpperCase()}]`,
      ),
    ).join('');
    return `(?:${encoded}|${literal}${character === ' ' ? '|\\+' : ''})`;
  }).join('');
}

/**
 * Redacts plain text and decoded JSON strings before clipping. Scan string literals rather than
 * the whole document so that malformed bodies and JSON inside transport errors are safe too.
 */
function redact(text: string, token: string | undefined): string {
  if (token === undefined) return text;
  const trimmed = token.trim();
  const pattern = tokenPattern(token);
  const secret = new RegExp(
    token === trimmed ? pattern : `${pattern}|${tokenPattern(trimmed)}`,
    'g',
  );
  const safe = text.replace(/"(?:[^"\\]|\\[\s\S])*("|\\?$)/g, (quoted: string, end: string) => {
    const closed = end === '"';
    let decoded: string;
    try {
      decoded = JSON.parse(closed ? quoted : `${quoted}"`) as string;
    } catch {
      // An invalid escape must not hide a valid escaped credential elsewhere in this string.
      decoded = quoted
        .slice(1, closed ? -1 : undefined)
        .replace(
          /\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4})/g,
          (escaped) => JSON.parse(`"${escaped}"`) as string,
        );
    }
    const redacted = decoded.replaceAll(secret, '[redacted]');
    if (redacted === decoded) return quoted;
    const encoded = JSON.stringify(redacted);
    return closed ? encoded : encoded.slice(0, -1);
  });
  return safe.replaceAll(secret, '[redacted]');
}

/**
 * Copies the root error and up to three cause links, with redacted messages.
 * The original can hold the token in its message, its stack or its own fields, and a log prints
 * all of them. The copy keeps what a reader needs: the texts.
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
function modelVersionOf(
  reply: unknown,
  call: string,
  token: string | undefined,
  name: string,
  requestedVersion?: number,
): ModelVersion {
  const text = required(reply, ['model_version', 'version'], call);
  const version = /^[1-9]\d*$/.test(text) ? Number(text) : Number.NaN;
  if (!Number.isSafeInteger(version)) {
    // The version is text of the server, so it goes through `redact` before `describeValue` cuts it.
    throw infrastructureError(
      `mlflow: the reply of ${call} has the version ${describeValue(redact(text, token))}, which is no version number`,
    );
  }
  const actual = pick(reply, ['model_version', 'name']);
  if (actual !== undefined && actual !== name) {
    const shown =
      typeof actual === 'string' ? describeValue(redact(actual, token)) : kindOf(actual);
    throw infrastructureError(
      `mlflow: the reply of ${call} returned model_version.name ${shown}, expected ${describeValue(name)}; check the server or name`,
    );
  }
  if (requestedVersion !== undefined && version !== requestedVersion) {
    throw infrastructureError(
      `mlflow: the reply of ${call} returned model_version.version ${version}, expected ${requestedVersion}; check the server or version`,
    );
  }
  return { version, tags: modelTags(pick(reply, ['model_version', 'tags'])) };
}

function modelTags(listed: unknown): Map<string, string> {
  const tags = new Map<string, string>();
  for (const tag of Array.isArray(listed) ? listed : []) {
    if (!isPlainObject(tag)) continue;
    const { key, value } = tag;
    if (typeof key === 'string' && typeof value === 'string') tags.set(key, value);
  }
  return tags;
}
