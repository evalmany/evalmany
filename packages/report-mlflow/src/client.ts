import { infrastructureError } from '@trialkit/core';
import { describeValue, errorMessage, isPlainObject } from '@trialkit/core/util';

/**
 * The part of `fetch` that this package uses. The global `fetch` fits. `signal` aborts when the
 * request exceeds `requestTimeoutMs`. `redirect` is always `manual`.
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
const MAX_REQUEST_BYTES = 1_000_000;
const EMPTY_RUN_ENVELOPE_BYTES = '{"run_id":""}'.length;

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
  #prepared?: Map<number, { text: string; size: number }>;

  constructor(values: readonly (Entry | Metric)[]) {
    this.#values = values;
  }

  get remaining(): number {
    return this.#values.length - this.#index;
  }

  peek(): string {
    if (this.#encoded === undefined) {
      const prepared = this.#prepared?.get(this.#index);
      this.#encoded = prepared?.text ?? JSON.stringify(this.#values[this.#index]);
      this.#size = prepared?.size ?? this.#encoder.encode(this.#encoded).length;
    }
    return this.#encoded;
  }

  get size(): number {
    this.peek();
    return this.#size;
  }

  /** Check entries that must fit a batch before the server assigns a run ID. */
  prepare(kind: 'params' | 'tags'): void {
    const overhead = EMPTY_RUN_ENVELOPE_BYTES + firstEntryOverhead(kind);
    for (let index = this.#index; index < this.#values.length; index++) {
      if (index === this.#index && this.#encoded !== undefined) {
        requireBatchEntryFits(overhead + this.#size);
        continue;
      }
      const text = JSON.stringify(this.#values[index]);
      const size = this.#encoder.encode(text).length;
      requireBatchEntryFits(overhead + size);
      this.#prepared ??= new Map();
      this.#prepared.set(index, { text, size });
    }
  }

  advance(): void {
    this.#prepared?.delete(this.#index);
    this.#index++;
    this.#encoded = undefined;
  }
}

export interface Batch {
  metrics?: EntryCursor;
  params?: EntryCursor;
  tags?: EntryCursor;
}

/** The comma, quoted property name, colon and two array brackets. */
function firstEntryOverhead(kind: keyof Batch): number {
  return kind.length + ',"":[]'.length;
}

export interface NewRun {
  experimentId: string;
  name: string;
  /** Milliseconds since the epoch. */
  startTime: number;
  tags: EntryCursor;
  params?: EntryCursor;
}

/** A version of a registered model: the part of it that `loadPrompt` needs. */
export interface ModelVersion {
  /** The version number, from 1. */
  version: number;
  /** The tags of the version. A tag that has no value is not in the map. */
  tags: ReadonlyMap<string, string>;
}

const MAX_BODY_SHOWN = 300;
/** How much of an error body the client reads to show it: the first 65,536 characters. */
const MAX_BODY_READ = 65_536;
const EXPIRED = Symbol('MLflow request expired');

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
  async createRun({
    experimentId,
    name,
    startTime,
    tags,
    params,
  }: NewRun): Promise<{ id: string; warningId: string | undefined }> {
    const prefix = `${JSON.stringify({
      experiment_id: experimentId,
      run_name: name,
      start_time: startTime,
    }).slice(0, -1)},"tags":[`;
    let bytes = new TextEncoder().encode(prefix).length + 2;
    if (bytes > MAX_REQUEST_BYTES) {
      throw new RangeError(
        `mlflow: runs/create envelope requires ${bytes} bytes, limit is 1000000; shorten run_name or experiment_id`,
      );
    }
    const selected: string[] = [];
    while (tags.remaining > 0 && selected.length < LIMITS.tags) {
      const text = tags.peek();
      const size = tags.size + (selected.length > 0 ? 1 : 0);
      if (bytes + size > MAX_REQUEST_BYTES) break;
      selected.push(text);
      tags.advance();
      bytes += size;
    }
    tags.prepare('tags');
    params?.prepare('params');
    const path = '/api/2.0/mlflow/runs/create';
    const { reply, token } = await this.#call('POST', path, `${prefix}${selected.join(',')}]}`);
    const id = required(reply, ['run', 'info', 'run_id'], `POST ${path}`);
    return { id, warningId: printableId(id, token) };
  }

  /**
   * The run in this experiment that has this `trialkit.run_id` tag, or undefined. With several
   * matches, the one that started first. Only active runs count. The reply must agree with the
   * search: a run of another experiment or with another tag value is an error, not a match.
   * https://mlflow.org/docs/latest/api_reference/rest-api.html#search-runs
   */
  async findRun(
    experimentId: string,
    trialkitRunId: string,
  ): Promise<{ id: string; warningId: string | undefined } | undefined> {
    const path = '/api/2.0/mlflow/runs/search';
    const call = `POST ${path}`;
    const { reply, token } = await this.#call(
      'POST',
      path,
      JSON.stringify({
        experiment_ids: [experimentId],
        filter: `tags.\`trialkit.run_id\` = '${filterText(trialkitRunId)}'`,
        run_view_type: 'ACTIVE_ONLY',
        max_results: 1,
        order_by: ['attributes.start_time ASC'],
      }),
      { blankReply: false },
    );
    if (!isPlainObject(reply)) {
      throw infrastructureError(`mlflow: the reply of ${call} is not a JSON object`);
    }
    const { runs } = reply;
    // The server leaves out an empty list.
    if (!('runs' in reply) || (Array.isArray(runs) && runs.length === 0)) return undefined;
    if (!Array.isArray(runs)) {
      throw infrastructureError(`mlflow: the reply of ${call} has "runs" that is not a list`);
    }
    const [hit] = runs as unknown[];
    const id = required(hit, ['info', 'run_id'], call);
    const contradiction = searchContradiction(hit, experimentId, trialkitRunId);
    if (contradiction !== undefined) {
      throw infrastructureError(
        `mlflow: the reply of ${call} has a run that does not match the search: ${contradiction}; check the server`,
      );
    }
    return { id, warningId: printableId(id, token) };
  }

  async logBatch(body: string): Promise<void> {
    await this.#call('POST', '/api/2.0/mlflow/runs/log-batch', body);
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

  async createAssessment(traceId: string, body: unknown): Promise<Error | undefined> {
    const path = `/api/3.0/mlflow/traces/${encodeURIComponent(traceId)}/assessments`;
    try {
      await this.#send('POST', path, body);
    } catch (error) {
      // The reporter can continue after an HTTP refusal, but not a broken exchange.
      if (error instanceof Error && answers.has(error)) return error;
      throw error;
    }
    return undefined;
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
    const encoded = body === undefined ? undefined : JSON.stringify(body);
    return (await this.#call(method, path, encoded)).reply;
  }

  /** One request budget, including token lookup and the whole response body. */
  async #call(
    method: 'GET' | 'POST',
    path: string,
    body?: string,
    { blankReply = true }: { blankReply?: boolean } = {},
  ): Promise<{ reply: unknown; token: string | undefined }> {
    const timeoutMs = this.#timeoutMs;
    const deadline = performance.now() + timeoutMs;
    // The timer is a ref'd `setTimeout`: `AbortSignal.timeout` does not keep a plain Node.js or Bun
    // process alive. The limit also holds for a token function or a `fetch` that ignores it.
    const controller = new AbortController();
    const { promise: timeout, reject } = Promise.withResolvers<never>();
    const timer = setTimeout(() => reject(EXPIRED), timeoutMs);
    const checkDeadline = () => {
      if (controller.signal.aborted || performance.now() >= deadline) throw EXPIRED;
    };
    const exchange = async () => {
      let token = this.#token;
      try {
        if (typeof token === 'function') {
          const value = await token();
          if (typeof value !== 'string' || value.trim() === '') {
            throw new TypeError(
              `mlflow: the token must be a non-empty string, got ${kindOf(value)}`,
            );
          }
          token = value;
        }
      } finally {
        checkDeadline();
      }
      try {
        const fetch = this.#fetch();
        checkDeadline();
        const response = await fetch(`${this.#base}${path}`, {
          method,
          headers: {
            accept: 'application/json',
            ...(token !== undefined && { authorization: `Bearer ${token}` }),
            ...(body !== undefined && { 'content-type': 'application/json' }),
          },
          signal: controller.signal,
          redirect: 'manual',
          ...(body !== undefined && { body }),
        });
        checkDeadline();
        const text = await response.text();
        checkDeadline();
        return { ok: response.ok, status: response.status, text, token };
      } catch (error) {
        checkDeadline();
        // Never retain the transport error: it can hold the authenticated request.
        throw infrastructureError(
          `mlflow: ${method} ${path} failed: ${redact(errorMessage(error), token)}`,
        );
      }
    };

    let response: Awaited<ReturnType<typeof exchange>>;
    try {
      response = await Promise.race([exchange(), timeout]);
    } catch (error) {
      if (error !== EXPIRED) throw error;
      controller.abort();
      throw infrastructureError(
        `mlflow: ${method} ${path} failed: no reply within ${timeoutMs} ms`,
      );
    } finally {
      clearTimeout(timer);
    }
    // Parsing and formatting diagnostics are not part of the exchange budget.
    const { ok, status, text, token } = response;
    if (!ok) throw httpFailure(method, path, status, text, token);
    return { reply: parseReply(method, path, text, token, blankReply), token };
  }
}

function requireBatchEntryFits(bytes: number): void {
  if (bytes > MAX_REQUEST_BYTES) {
    throw new RangeError(
      `mlflow: log-batch entry requires ${bytes} bytes, limit is 1000000; shorten its value or run_id`,
    );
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
      const extra = cursor.size + (next.length === 0 ? firstEntryOverhead(kind) : 1);
      if (bytes + extra > MAX_REQUEST_BYTES) {
        if (total === 0) requireBatchEntryFits(bytes + extra);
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
  const shown = shownBody(text, token);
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

/**
 * A cut can leave a token prefix. Each UTF-8 byte can become three percent-encoded characters,
 * and each of those can take six characters in a JSON escape.
 */
function shownBody(text: string, token: string | undefined): string {
  const cut = text.length > MAX_BODY_READ;
  let safe = redact(cut ? text.slice(0, MAX_BODY_READ) : text, token);
  if (cut && token !== undefined) {
    const tail = 18 * new TextEncoder().encode(token).length;
    safe = safe.slice(0, Math.max(0, safe.length - tail));
  }
  const flat = safe.replace(/\s+/g, ' ').trim();
  return cut || flat.length > MAX_BODY_SHOWN ? `${flat.slice(0, MAX_BODY_SHOWN)}…` : flat;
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
  blankReply = true,
): unknown {
  if (blankReply && text.trim() === '') return {};
  try {
    return JSON.parse(text);
  } catch {
    throw infrastructureError(
      `mlflow: ${method} ${path} replied with text that is not JSON: ${shownBody(text, token)}`,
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

/** The id of a run that the server returned, when it is safe to show: the id is no token. */
function printableId(id: string, token: string | undefined): string | undefined {
  const printable =
    id.length <= 64 &&
    !/[^A-Za-z0-9_-]/.test(id) &&
    (token === undefined || !id.includes(token.trim()));
  return printable ? id : undefined;
}

/** What a search hit says that the search did not ask for, or undefined when it agrees. */
function searchContradiction(
  hit: unknown,
  experimentId: string,
  trialkitRunId: string,
): string | undefined {
  if (pick(hit, ['info', 'experiment_id']) !== experimentId) {
    return 'its experiment is not the one searched';
  }
  const lifecycle = pick(hit, ['info', 'lifecycle_stage']);
  if (lifecycle !== undefined && lifecycle !== 'active') return 'it is not an active run';
  const tags = pick(hit, ['data', 'tags']);
  if (!Array.isArray(tags)) return 'it lists no tags';
  const values = tags
    .filter((entry) => pick(entry, ['key']) === 'trialkit.run_id')
    .map((entry) => pick(entry, ['value']));
  // A server that lists a tag twice must agree with itself.
  return values.length > 0 && values.every((value) => value === trialkitRunId)
    ? undefined
    : 'its trialkit.run_id tag differs';
}

/**
 * The run id as the text of a filter string. MLflow documents no escape for a quote, a backslash
 * or a control character there, so a run id with one cannot be searched.
 */
function filterText(runId: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: a control character is what it refuses.
  if (/['\\\u0000-\u001f\u007f]/.test(runId)) {
    throw new RangeError(
      `mlflow: skipExisting cannot search for the run id ${describeValue(runId)}: a run id with a quote, a backslash or a control character does not fit an MLflow filter; upload without skipExisting`,
    );
  }
  return runId;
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
