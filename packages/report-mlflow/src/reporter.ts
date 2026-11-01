import type {
  CaseCompleted,
  CaseStarted,
  Reporter,
  RunCompleted,
  RunStarted,
  TrialCompleted,
} from '@trialkit/core';
import { describeValue } from '@trialkit/core/util';
import { type Fetch, LIMITS, MlflowApi, type Token } from './client.js';
import {
  assessmentsOf,
  type CaseRecord,
  completionTags,
  type Judge,
  judgeOf,
  judgeParams,
  millis,
  type PendingAssessment,
  runMetrics,
  runParams,
  runTags,
} from './mapping.js';

type Connection = {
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
  token?: Token;
  /** The name of each MLflow run. Default: `<eval name> <time>`, with the time of the run start. */
  runName?: string;
  /**
   * The time that one request to the server may take, in milliseconds, from the call of `fetch` to
   * the end of the reply body. A request that takes longer throws, like any request that fails.
   * An integer from 1 to 2147483647. Default: 30000.
   */
  requestTimeoutMs?: number;
  /** Default: the global `fetch`. Give one to add retries, headers or a proxy. */
  fetch?: Fetch;
};

/**
 * Where the runs go: one experiment, by its id or by its name. An experiment that has the name is
 * used, and when there is none, the reporter creates it. Give exactly one of the two.
 */
export type MlflowReporterOptions = Connection &
  (
    | { experimentId: string; experimentName?: never }
    | { experimentName: string; experimentId?: never }
  );

/** What the reporter keeps of one run until the run completes. */
interface RunState {
  mlflowRunId: string;
  /** Who made the assessment of an error: the library that ran the eval. */
  source: string;
  /** The tags of the cases that started and have not completed. */
  caseTags: Map<string, readonly string[]>;
  cases: CaseRecord[];
  judges: Map<string, Judge>;
  assessments: PendingAssessment[];
}

interface Settings {
  base: string;
  token: Token | undefined;
  fetch: () => Fetch;
  runName: string | undefined;
  timeoutMs: number;
  experiment: { id: string } | { name: string };
}

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
/** The longest delay that `setTimeout` takes. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/**
 * Sends each run to MLflow: a run with tags and params when it starts; the metrics, the final
 * status and the assessments of the traced trials when it completes. It keeps its state per run,
 * so one reporter can serve several runs, also at the same time. It uses only ECMAScript and web
 * APIs: it needs `fetch`.
 */
export function mlflowReporter(options: MlflowReporterOptions): Reporter {
  return createReporter(options, 'mlflowReporter');
}

/**
 * The reporter behind `mlflowReporter` and `uploadJsonl`. `onRun` gets the MLflow run id of each
 * run that the reporter started, so that the uploader can tell what it created.
 */
export function createReporter(
  options: MlflowReporterOptions,
  who: string,
  onRun?: (runId: string, mlflowRunId: string) => void,
): Reporter {
  const settings = checkOptions(options, who);
  const api = new MlflowApi(settings.base, settings.token, settings.fetch, settings.timeoutMs);
  const runs = new Map<string, RunState>();

  // One lookup serves every run. A lookup that failed is not kept: the next run tries again.
  let byName: Promise<string> | undefined;
  const experimentId = (): Promise<string> => {
    const { experiment } = settings;
    if ('id' in experiment) return Promise.resolve(experiment.id);
    byName ??= api.experimentByName(experiment.name).catch((error: unknown) => {
      byName = undefined;
      throw error;
    });
    return byName;
  };

  /**
   * Ends the run as failed and forgets it when `work` throws, so that no run stays `RUNNING` for
   * ever and no state stays behind. The reporter gets no more events of a run after an error.
   */
  async function guarded(
    runId: string,
    mlflowRunId: string,
    time: string,
    work: () => void | Promise<void>,
  ): Promise<void> {
    try {
      await work();
    } catch (error) {
      runs.delete(runId);
      await api.updateRun(mlflowRunId, 'FAILED', millis(time)).catch(() => undefined);
      throw error;
    }
  }

  async function start(event: RunStarted): Promise<void> {
    const tags = runTags(event);
    const mlflowRunId = await api.createRun({
      experimentId: await experimentId(),
      name: settings.runName ?? `${event.evalName} ${event.time}`,
      startTime: millis(event.time),
      tags: tags.slice(0, LIMITS.tags),
    });
    await guarded(event.runId, mlflowRunId, event.time, () =>
      api.logBatch(mlflowRunId, { params: runParams(event), tags: tags.slice(LIMITS.tags) }),
    );
    runs.set(event.runId, {
      mlflowRunId,
      source: `${event.library.name}@${event.library.version}`,
      caseTags: new Map(),
      cases: [],
      judges: new Map(),
      assessments: [],
    });
    onRun?.(event.runId, mlflowRunId);
  }

  /** Keeps what the run needs from an event. Sends nothing. */
  function collect(run: RunState, event: CaseStarted | TrialCompleted | CaseCompleted): void {
    switch (event.type) {
      case 'CaseStarted':
        run.caseTags.set(event.caseId, event.tags);
        return;
      case 'TrialCompleted':
        for (const score of event.scores) {
          const judge = judgeOf(score);
          if (judge && !run.judges.has(score.name)) run.judges.set(score.name, judge);
        }
        if (event.traceId) run.assessments.push(...assessmentsOf(event, event.traceId, run));
        return;
      case 'CaseCompleted':
        run.cases.push({
          outcome: event.outcome,
          passes: event.passes,
          failures: event.failures,
          tags: run.caseTags.get(event.caseId) ?? [],
        });
        run.caseTags.delete(event.caseId);
        return;
    }
  }

  async function finish(run: RunState, event: RunCompleted): Promise<void> {
    await guarded(event.runId, run.mlflowRunId, event.time, async () => {
      await api.logBatch(run.mlflowRunId, {
        metrics: runMetrics(run.cases, event),
        params: judgeParams(run.judges),
        tags: completionTags(event),
      });
      await api.updateRun(run.mlflowRunId, 'FINISHED', millis(event.time));
    });
    // The assessments come last: the run is complete without them, and the app's tracing has had
    // the whole run to send its traces. An error here leaves the run `FINISHED`.
    await api.createAssessments(run.assessments);
  }

  return {
    async onEvent(event) {
      if (event.type === 'RunStarted') return start(event);
      const run = runs.get(event.runId);
      if (run === undefined) return;
      switch (event.type) {
        case 'CaseStarted':
        case 'TrialCompleted':
        case 'CaseCompleted':
          return guarded(event.runId, run.mlflowRunId, event.time, () => collect(run, event));
        case 'RunCompleted':
          // Events that come after this one find no state, and do nothing.
          runs.delete(event.runId);
          return finish(run, event);
      }
    },
  };
}

/** Checks the options when the reporter is created, so that a mistake never waits for a run. */
function checkOptions(options: MlflowReporterOptions, who: string): Settings {
  const given = (options ?? {}) as Partial<Record<string, unknown>>;
  const {
    host,
    experimentId,
    experimentName,
    token,
    runName,
    fetch: customFetch,
    requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  } = given;

  if ((experimentId === undefined) === (experimentName === undefined)) {
    throw new TypeError(`${who} needs exactly one of { experimentId } or { experimentName }`);
  }
  const experiment =
    experimentId === undefined
      ? { name: checkText(experimentName, 'experimentName', who) }
      : { id: checkText(experimentId, 'experimentId', who) };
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
    runName: runName === undefined ? undefined : checkText(runName, 'runName', who),
    timeoutMs: requestTimeoutMs,
    experiment,
  };
}

function isText(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

function checkText(value: unknown, option: string, who: string): string {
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
  return host.replace(/\/+$/, '');
}
