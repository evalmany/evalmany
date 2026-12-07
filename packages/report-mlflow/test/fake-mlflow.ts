// An in-memory MLflow tracking server: the part of the REST API that the reporter and `loadPrompt`
// use, behind a `fetch`. It follows the rules of the real server that matter here (the limits of
// `log-batch`, the characters and the length of a key, a param that never changes, a param key once
// in a batch, the checks of the registry on a name, a version and an alias), so a request that the
// real server would refuse fails in a test. Nothing leaves the process.
import type { Fetch } from '../src/client.js';

/** One request that reached the fake. */
export interface Call {
  url: string;
  method: string;
  /** The path without the query. */
  path: string;
  query: Record<string, string>;
  /** The header names are lower case. */
  headers: Record<string, string>;
  body: unknown;
}

export interface FakeExperiment {
  id: string;
  name: string;
  lifecycle: 'active' | 'deleted';
}

export interface FakeRun {
  id: string;
  experimentId: string;
  name: string | undefined;
  status: string;
  startTime: number | undefined;
  endTime: number | undefined;
  tags: Map<string, string>;
  params: Map<string, string>;
  metrics: { key: string; value: number; timestamp: number; step: number }[];
}

export interface FakeAssessment {
  traceId: string;
  assessment: Record<string, unknown>;
}

/** A version of a registered model. A prompt is a registered model whose versions have prompt tags. */
export interface FakeModelVersion {
  /** From 1. */
  version: number;
  description: string | undefined;
  tags: Map<string, string>;
}

export interface FakeModel {
  name: string;
  versions: FakeModelVersion[];
  /** The number of the version that each alias points to. */
  aliases: Map<string, number>;
}

export interface FakeOptions {
  experiments?: readonly { id: string; name: string }[];
  /** The traces that exist. An assessment on another trace gets 404. Default: every trace exists. */
  traces?: Iterable<string>;
  /** A path in front of `/api`, for a server behind a proxy. Default: none. */
  prefix?: string;
  /** The token that the server needs. Default: the server needs none. */
  token?: string;
  /** Whether the server truncates overlong tag and param values. Default: true. */
  truncateLongValues?: boolean;
  /**
   * The registered models, which a prompt is too. A version gets its number from its place in the
   * list, from 1. `aliases` maps an alias to the number of a version. Default: none.
   */
  models?: readonly {
    name: string;
    versions: readonly { description?: string; tags?: Readonly<Record<string, string>> }[];
    aliases?: Readonly<Record<string, number>>;
  }[];
  /** Sees each call first. A `Response` replaces the answer of the server. */
  intercept?: (
    call: Call,
    server: FakeMlflow,
  ) => Response | undefined | Promise<Response | undefined>;
}

export interface FakeMlflow {
  fetch: Fetch;
  calls: Call[];
  experiments: Map<string, FakeExperiment>;
  runs: FakeRun[];
  assessments: FakeAssessment[];
  models: Map<string, FakeModel>;
}

const HTTP_STATUS: Record<string, number> = {
  INVALID_PARAMETER_VALUE: 400,
  RESOURCE_ALREADY_EXISTS: 400,
  ALREADY_EXISTS: 400,
  UNAUTHENTICATED: 401,
  RESOURCE_DOES_NOT_EXIST: 404,
  ENDPOINT_NOT_FOUND: 404,
};

const LIMITS = {
  metrics: 1000,
  params: 100,
  tags: 100,
  total: 1000,
  bytes: 1e6,
  key: 250,
  paramValue: 6000,
  tagValue: 8000,
};
const TIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{1,9})?(Z|[+-]\d\d:\d\d)$/;

type Json = Record<string, unknown>;

class Refusal extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

export function errorReply(code: string, message: string): Response {
  return json(HTTP_STATUS[code] ?? 500, { error_code: code, message });
}

export function fakeMlflow(options: FakeOptions = {}): FakeMlflow {
  const server: FakeMlflow = {
    fetch: async (url, init) => {
      const parsed = new URL(url);
      // A path outside the prefix reaches no endpoint.
      const prefix = options.prefix ?? '';
      const inside = parsed.pathname.startsWith(`${prefix}/api/`);
      const call: Call = {
        url,
        method: init.method,
        path: inside ? parsed.pathname.slice(prefix.length) : `outside:${parsed.pathname}`,
        query: Object.fromEntries(parsed.searchParams),
        headers: Object.fromEntries(
          Object.entries(init.headers).map(([name, value]) => [name.toLowerCase(), value]),
        ),
        body: init.body === undefined ? undefined : JSON.parse(init.body),
      };
      server.calls.push(call);
      const replaced = await options.intercept?.(call, server);
      if (replaced) return replaced;
      try {
        const size = new TextEncoder().encode(init.body).length;
        if (
          ['/api/2.0/mlflow/runs/create', '/api/2.0/mlflow/runs/log-batch'].includes(call.path) &&
          size > LIMITS.bytes
        ) {
          throw new Refusal(
            'INVALID_PARAMETER_VALUE',
            `A batch has at most ${LIMITS.bytes} bytes, got ${size}`,
          );
        }
        return json(200, handle(server, options, call));
      } catch (error) {
        if (error instanceof Refusal) return errorReply(error.code, error.message);
        throw error;
      }
    },
    calls: [],
    experiments: new Map(
      (options.experiments ?? []).map(({ id, name }) => [id, { id, name, lifecycle: 'active' }]),
    ),
    runs: [],
    assessments: [],
    models: new Map(
      (options.models ?? []).map(({ name, versions, aliases = {} }) => [
        name,
        {
          name,
          versions: versions.map(({ description, tags = {} }, index) => ({
            version: index + 1,
            description,
            tags: new Map(Object.entries(tags)),
          })),
          aliases: new Map(Object.entries(aliases)),
        },
      ]),
    ),
  };
  return server;
}

function handle(server: FakeMlflow, options: FakeOptions, call: Call): unknown {
  const { authorization } = call.headers;
  if (options.token !== undefined && authorization !== `Bearer ${options.token}`) {
    throw new Refusal('UNAUTHENTICATED', 'the token is missing or wrong');
  }
  if (call.method === 'POST' && call.headers['content-type'] !== 'application/json') {
    throw new Refusal('INVALID_PARAMETER_VALUE', 'a POST needs the content type application/json');
  }
  const body = (call.body ?? {}) as Json;
  switch (`${call.method} ${call.path}`) {
    case 'GET /api/2.0/mlflow/experiments/get-by-name':
      return getExperimentByName(server, call.query);
    case 'POST /api/2.0/mlflow/experiments/create':
      return createExperiment(server, body);
    case 'POST /api/2.0/mlflow/runs/create':
      return createRun(server, body, options.truncateLongValues ?? true);
    case 'POST /api/2.0/mlflow/runs/log-batch':
      return logBatch(server, body, options.truncateLongValues ?? true);
    case 'POST /api/2.0/mlflow/runs/update':
      return updateRun(server, body);
    case 'POST /api/2.0/mlflow/runs/search':
      return searchRuns(server, body);
    case 'GET /api/2.0/mlflow/model-versions/get':
      return getModelVersion(server, call.query);
    case 'GET /api/2.0/mlflow/registered-models/alias':
      return getModelVersionByAlias(server, call.query);
  }
  const assessment = /^\/api\/3\.0\/mlflow\/traces\/([^/]+)\/assessments$/.exec(call.path);
  if (call.method === 'POST' && assessment?.[1] !== undefined) {
    const traces = options.traces === undefined ? undefined : new Set(options.traces);
    return createAssessment(server, traces, decodeURIComponent(assessment[1]), body);
  }
  throw new Refusal('ENDPOINT_NOT_FOUND', `no endpoint ${call.method} ${call.path}`);
}

function getExperimentByName(
  server: FakeMlflow,
  { experiment_name: name }: Record<string, string>,
) {
  const found = [...server.experiments.values()].find((experiment) => experiment.name === name);
  if (!found) {
    throw new Refusal('RESOURCE_DOES_NOT_EXIST', `Could not find experiment with name '${name}'`);
  }
  return {
    experiment: {
      experiment_id: found.id,
      name: found.name,
      lifecycle_stage: found.lifecycle,
    },
  };
}

function createExperiment(server: FakeMlflow, { name }: Json) {
  if (typeof name !== 'string' || name.trim() === '') {
    throw new Refusal('INVALID_PARAMETER_VALUE', `Invalid experiment name: '${name}'`);
  }
  if ([...server.experiments.values()].some((experiment) => experiment.name === name)) {
    throw new Refusal('RESOURCE_ALREADY_EXISTS', `Experiment '${name}' already exists.`);
  }
  const id = String(100 + server.experiments.size);
  server.experiments.set(id, { id, name, lifecycle: 'active' });
  return { experiment_id: id };
}

function createRun(server: FakeMlflow, body: Json, truncate: boolean) {
  const { experiment_id, run_name, start_time } = body;
  const experiment = server.experiments.get(String(experiment_id));
  if (!experiment) {
    throw new Refusal('RESOURCE_DOES_NOT_EXIST', `No experiment with id ${experiment_id}`);
  }
  if (experiment.lifecycle !== 'active') {
    throw new Refusal(
      'INVALID_PARAMETER_VALUE',
      'Could not create run under non-active experiment',
    );
  }
  const run: FakeRun = {
    id: `run-${server.runs.length + 1}`,
    experimentId: experiment.id,
    name: typeof run_name === 'string' ? run_name : undefined,
    status: 'RUNNING',
    startTime: typeof start_time === 'number' ? start_time : undefined,
    endTime: undefined,
    tags: new Map(),
    params: new Map(),
    metrics: [],
  };
  const tags = array(body, 'tags');
  if (tags.length > LIMITS.tags) {
    throw new Refusal('INVALID_PARAMETER_VALUE', `A run starts with at most ${LIMITS.tags} tags`);
  }
  for (const [index, tag] of tags.entries()) {
    const { key, value } = entry(tag, `tags[${index}]`, LIMITS.tagValue, truncate);
    run.tags.set(key, value);
  }
  server.runs.push(run);
  return { run: { info: { run_id: run.id, experiment_id: run.experimentId, status: run.status } } };
}

function logBatch(server: FakeMlflow, body: Json, truncate: boolean) {
  const { run_id } = body;
  const run = findRun(server, run_id);
  const metrics = array(body, 'metrics');
  const params = array(body, 'params');
  const tags = array(body, 'tags');
  const total = metrics.length + params.length + tags.length;
  for (const [what, count, limit] of [
    ['metrics', metrics.length, LIMITS.metrics],
    ['params', params.length, LIMITS.params],
    ['tags', tags.length, LIMITS.tags],
    ['metrics, params and tags', total, LIMITS.total],
  ] as const) {
    if (count > limit) {
      throw new Refusal(
        'INVALID_PARAMETER_VALUE',
        `A batch has at most ${limit} ${what}, got ${count}`,
      );
    }
  }
  // Check everything first: the real server too refuses a bad batch.
  const metricEntries = metrics.map((metric, index) => checkedMetric(metric, `metrics[${index}]`));
  const paramEntries = params.map((param, index) =>
    entry(param, `params[${index}]`, LIMITS.paramValue, truncate),
  );
  const tagEntries = tags.map((tag, index) =>
    entry(tag, `tags[${index}]`, LIMITS.tagValue, truncate),
  );
  // `_validate_param_keys_unique` in `mlflow/utils/validation.py`, called by `log_batch` of the SQL store.
  const paramKeys = new Set<string>();
  for (const { key } of paramEntries) {
    if (paramKeys.has(key)) {
      throw new Refusal(
        'INVALID_PARAMETER_VALUE',
        `Duplicate parameter keys have been submitted: '${key}'. Please ensure all parameter keys are unique.`,
      );
    }
    paramKeys.add(key);
  }
  for (const { key, value } of paramEntries) {
    const old = run.params.get(key);
    if (old !== undefined && old !== value) {
      throw new Refusal(
        'INVALID_PARAMETER_VALUE',
        `Changing param values is not allowed. Param with key='${key}' was already logged with value='${old}'`,
      );
    }
  }
  run.metrics.push(...metricEntries);
  for (const { key, value } of paramEntries) run.params.set(key, value);
  for (const { key, value } of tagEntries) run.tags.set(key, value);
  return {};
}

function updateRun(server: FakeMlflow, { run_id, status, end_time }: Json) {
  const run = findRun(server, run_id);
  if (!['RUNNING', 'SCHEDULED', 'FINISHED', 'FAILED', 'KILLED'].includes(String(status))) {
    throw new Refusal('INVALID_PARAMETER_VALUE', `Invalid run status ${status}`);
  }
  run.status = String(status);
  if (typeof end_time === 'number') run.endTime = end_time;
  return { run_info: { run_id: run.id, status: run.status } };
}

const SEARCH_FILTER = /^tags\.`([^`]+)` = '([^']*)'$/;

/**
 * The part of `runs/search` that the uploader uses: one tag equality in the documented filter
 * syntax, the active runs of the listed experiments, and the order by start time. Like the proto
 * JSON of the real server, the reply has no `runs` field when nothing matches.
 */
function searchRuns(server: FakeMlflow, body: Json) {
  const ids = array(body, 'experiment_ids');
  if (ids.length === 0) {
    throw new Refusal('INVALID_PARAMETER_VALUE', 'experiment_ids must list an experiment');
  }
  const { filter, run_view_type: view, max_results: limit } = body;
  const match = SEARCH_FILTER.exec(String(filter ?? ''));
  if (!match) {
    throw new Refusal('INVALID_PARAMETER_VALUE', `Invalid filter '${filter}'`);
  }
  if (view !== 'ACTIVE_ONLY') {
    throw new Refusal('INVALID_PARAMETER_VALUE', 'the fake searches ACTIVE_ONLY runs');
  }
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 50_000) {
    throw new Refusal('INVALID_PARAMETER_VALUE', `Invalid max_results ${limit}`);
  }
  const order = array(body, 'order_by');
  if (order.length > 1 || (order.length === 1 && order[0] !== 'attributes.start_time ASC')) {
    throw new Refusal('INVALID_PARAMETER_VALUE', 'the fake orders by attributes.start_time ASC');
  }
  const [, key, value] = match;
  const found = server.runs
    .filter((run) => ids.includes(run.experimentId) && run.tags.get(key ?? '') === value)
    .sort((a, b) => (a.startTime ?? 0) - (b.startTime ?? 0))
    .slice(0, limit);
  return found.length === 0
    ? {}
    : {
        runs: found.map((run) => ({
          info: { run_id: run.id, experiment_id: run.experimentId, status: run.status },
          data: { tags: [...run.tags].map(([name, text]) => ({ key: name, value: text })) },
        })),
      };
}

/** The first line of the check of the handlers: a parameter that the query lacks, or has empty. */
function parameter(query: Record<string, string>, name: string): string {
  const value = query[name];
  if (value === undefined || value === '') {
    throw new Refusal(
      'INVALID_PARAMETER_VALUE',
      `Missing value for required parameter '${name}'. See the API docs for more information about request parameters.`,
    );
  }
  return value;
}

/** `_validate_model_name` of `mlflow/utils/validation.py`, without its check of paths. */
function modelName(query: Record<string, string>): string {
  const name = parameter(query, 'name');
  if (name.trim() === '') {
    throw new Refusal('INVALID_PARAMETER_VALUE', "Missing value for required parameter 'name'.");
  }
  if (name.includes('/') || name.includes(':')) {
    throw new Refusal(
      'INVALID_PARAMETER_VALUE',
      `Invalid model name '${name}'. Names cannot contain '/' or ':'.`,
    );
  }
  return name;
}

function findModel(server: FakeMlflow, name: string): FakeModel {
  const model = server.models.get(name);
  if (!model) {
    throw new Refusal('RESOURCE_DOES_NOT_EXIST', `Registered Model with name=${name} not found`);
  }
  return model;
}

function getModelVersion(server: FakeMlflow, query: Record<string, string>) {
  const name = modelName(query);
  const text = parameter(query, 'version');
  // `_validate_model_version`: Python's `int()`.
  if (!/^\s*[+-]?\d+\s*$/.test(text)) {
    throw new Refusal(
      'INVALID_PARAMETER_VALUE',
      `Parameter 'version' must be an integer, got '${text}'.`,
    );
  }
  const number = Number(text);
  const version = server.models.get(name)?.versions.find((found) => found.version === number);
  if (!version) {
    throw new Refusal(
      'RESOURCE_DOES_NOT_EXIST',
      `Model Version (name=${name}, version=${number}) not found`,
    );
  }
  return { model_version: modelVersionJson(findModel(server, name), version) };
}

function getModelVersionByAlias(server: FakeMlflow, query: Record<string, string>) {
  const name = modelName(query);
  const alias = parameter(query, 'alias');
  // `_validate_alias_name`: `[\w\-]*` in Python.
  if (!/^[\p{L}\p{N}_-]*$/u.test(alias)) {
    throw new Refusal(
      'INVALID_PARAMETER_VALUE',
      `Invalid alias name: '${alias}'. Names may only contain alphanumerics, underscores (_), and dashes (-).`,
    );
  }
  const model = findModel(server, name);
  if (alias.toLowerCase() === 'latest') {
    // The reserved alias is the highest version.
    const latest = model.versions.at(-1);
    if (!latest) {
      throw new Refusal('RESOURCE_DOES_NOT_EXIST', `Latest version not found for model ${name}.`);
    }
    return { model_version: modelVersionJson(model, latest) };
  }
  const number = model.aliases.get(alias);
  // The real server answers an alias that does not exist with 400, not with 404.
  const version = model.versions.find((found) => found.version === number);
  if (!version) {
    throw new Refusal('INVALID_PARAMETER_VALUE', `Registered model alias ${alias} not found.`);
  }
  return { model_version: modelVersionJson(model, version) };
}

/**
 * A model version as MLflow 3.17.2 writes it (checked against a real server): a version is text,
 * the empty strings of an unset description, run and link are there, and an empty list is left out.
 */
function modelVersionJson(model: FakeModel, { version, description, tags }: FakeModelVersion) {
  const aliases = [...model.aliases].filter(([, number]) => number === version);
  return {
    name: model.name,
    version: String(version),
    creation_timestamp: 1_730_000_000_000,
    last_updated_timestamp: 1_730_000_000_000,
    current_stage: 'None',
    description: description ?? '',
    source: tags.has('mlflow.prompt.is_prompt') ? 'dummy-source' : 's3://bucket/model',
    run_id: '',
    status: 'READY',
    ...(tags.size > 0 && { tags: [...tags].map(([key, value]) => ({ key, value })) }),
    run_link: '',
    ...(aliases.length > 0 && { aliases: aliases.map(([alias]) => alias) }),
  };
}

function createAssessment(
  server: FakeMlflow,
  traces: Set<string> | undefined,
  traceId: string,
  { assessment: sent }: Json,
) {
  if (traces && !traces.has(traceId)) {
    throw new Refusal(
      'RESOURCE_DOES_NOT_EXIST',
      `Trace with ID '${traceId}' not found. It may have been deleted.`,
    );
  }
  const assessment = object(sent, 'assessment');
  const { assessment_name: name, source, feedback } = assessment;
  if (typeof name !== 'string' || name === '') {
    throw new Refusal('INVALID_PARAMETER_VALUE', `Invalid assessment name ${JSON.stringify(name)}`);
  }
  checkSource(object(source, 'assessment.source'));
  checkFeedback(object(feedback, 'assessment.feedback'));
  checkMetadataAndTimes(assessment, traceId);
  server.assessments.push({ traceId, assessment });
  return { assessment: { ...assessment, assessment_id: `a-${server.assessments.length}` } };
}

function checkSource({ source_type, source_id }: Json): void {
  if (!['HUMAN', 'LLM_JUDGE', 'CODE'].includes(String(source_type))) {
    throw new Refusal('INVALID_PARAMETER_VALUE', `Invalid source type ${source_type}`);
  }
  if (typeof source_id !== 'string' || source_id === '') {
    throw new Refusal('INVALID_PARAMETER_VALUE', 'The source needs a source_id');
  }
}

/** A feedback has a value of a simple type, or no value and an error. */
function checkFeedback({ value, error }: Json): void {
  if (value === undefined || value === null) {
    const { error_code } = object(error, 'assessment.feedback.error');
    if (typeof error_code !== 'string') {
      throw new Refusal('INVALID_PARAMETER_VALUE', 'A feedback without a value needs an error');
    }
  } else if (!['number', 'string', 'boolean'].includes(typeof value)) {
    throw new Refusal(
      'INVALID_PARAMETER_VALUE',
      'The value of a feedback is a number, text or boolean',
    );
  }
}

function checkMetadataAndTimes(assessment: Json, traceId: string): void {
  const { metadata, trace_id } = assessment;
  for (const [key, value] of Object.entries(object(metadata ?? {}, 'metadata'))) {
    if (typeof value !== 'string') {
      throw new Refusal('INVALID_PARAMETER_VALUE', `The metadata ${key} is not a string`);
    }
  }
  for (const field of ['create_time', 'last_update_time']) {
    const time = assessment[field];
    if (time != null && !(typeof time === 'string' && TIME.test(time))) {
      throw new Refusal('INVALID_PARAMETER_VALUE', `${field} is no RFC 3339 time: ${time}`);
    }
  }
  if (trace_id != null && trace_id !== traceId) {
    throw new Refusal('INVALID_PARAMETER_VALUE', 'The trace id of the body and of the path differ');
  }
}

function findRun(server: FakeMlflow, id: unknown): FakeRun {
  const run = server.runs.find((candidate) => candidate.id === id);
  if (!run) throw new Refusal('RESOURCE_DOES_NOT_EXIST', `Run '${id}' not found`);
  return run;
}

function array(body: Json, name: string): unknown[] {
  const value = body[name];
  if (value == null) return [];
  if (Array.isArray(value)) return value;
  throw new Refusal('INVALID_PARAMETER_VALUE', `${name} is not a list`);
}

function object(value: unknown, path: string): Json {
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) return value as Json;
  throw new Refusal('INVALID_PARAMETER_VALUE', `${path} is missing or is not an object`);
}

function entry(
  value: unknown,
  path: string,
  limit: number,
  truncate: boolean,
): { key: string; value: string } {
  const { key, value: text } = object(value, path);
  if (typeof key !== 'string')
    throw new Refusal('INVALID_PARAMETER_VALUE', `${path}.key is no text`);
  checkKey(key, `${path}.key`);
  if (typeof text !== 'string') {
    throw new Refusal('INVALID_PARAMETER_VALUE', `${path}.value is no text`);
  }
  const chars = Array.from(text);
  if (chars.length > limit && !truncate)
    throw new Refusal('INVALID_PARAMETER_VALUE', `${path}.value exceeds ${limit} characters`);
  return { key, value: chars.length > limit ? chars.slice(0, limit).join('') : text };
}

function checkedMetric(value: unknown, path: string) {
  const { key, value: number, timestamp, step } = object(value, path);
  if (typeof key !== 'string')
    throw new Refusal('INVALID_PARAMETER_VALUE', `${path}.key is no text`);
  checkKey(key, `${path}.key`);
  if (typeof number !== 'number' || !Number.isFinite(number)) {
    throw new Refusal('INVALID_PARAMETER_VALUE', `${path}.value is no finite number`);
  }
  if (typeof timestamp !== 'number' || !Number.isInteger(timestamp) || timestamp < 0) {
    throw new Refusal('INVALID_PARAMETER_VALUE', `${path}.timestamp is no time in milliseconds`);
  }
  if (typeof step !== 'number' || !Number.isInteger(step)) {
    throw new Refusal('INVALID_PARAMETER_VALUE', `${path}.step is no integer`);
  }
  return { key, value: number, timestamp, step };
}

/** The rule of MLflow for the key of a metric, a param and a tag (`mlflow/utils/validation.py`). */
function checkKey(key: string, path: string): void {
  const segments = key.split('/');
  const resolvesElsewhere =
    key.startsWith('/') ||
    segments.some((segment, i) => segment === '' && i > 0) ||
    segments.includes('.') ||
    segments.includes('..');
  if (
    Array.from(key).length > LIMITS.key ||
    !/^[\p{L}\p{N}_/.\- :]*$/u.test(key) ||
    resolvesElsewhere
  ) {
    throw new Refusal(
      'INVALID_PARAMETER_VALUE',
      `Invalid value ${JSON.stringify(key)} for ${path}`,
    );
  }
}

/** The run's metrics as the server shows them: the last value of each key. */
export function latestMetrics(run: FakeRun): Record<string, number> {
  return Object.fromEntries(run.metrics.map(({ key, value }) => [key, value]));
}

/**
 * A version of a prompt for the `models` option, with the tags that MLflow gives it: see
 * `create_prompt_version` in `mlflow/store/model_registry/abstract_store.py`. A chat prompt keeps
 * its messages as JSON text.
 */
export function promptVersion(
  template: string | readonly Record<string, unknown>[],
  description?: string,
) {
  const chat = typeof template !== 'string';
  return {
    ...(description !== undefined && { description }),
    tags: {
      'mlflow.prompt.is_prompt': 'true',
      'mlflow.prompt.text': chat ? JSON.stringify(template) : template,
      _mlflow_prompt_type: chat ? 'chat' : 'text',
    },
  };
}
