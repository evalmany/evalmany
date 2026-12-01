import type {
  CaseCompleted,
  CaseStarted,
  Reporter,
  RunCompleted,
  RunStarted,
  TrialCompleted,
} from '@trialkit/core';
import { optionNames, rejectUnknownKeys } from '@trialkit/core/internal';
import { EntryCursor, MlflowApi } from './client.js';
import {
  type Connection,
  type ConnectionSettings,
  checkConnection,
  checkText,
} from './connection.js';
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

/**
 * Where the runs go: one experiment, by its id or by its name. An experiment that has the name is
 * used, and when there is none, the reporter creates it. Give exactly one of the two.
 */
export type MlflowReporterOptions = Connection & {
  /** The name of each MLflow run. Default: `<eval name> <time>`, with the time of the run start. */
  runName?: string | undefined;
} & (
    | { experimentId: string; experimentName?: undefined }
    | { experimentName: string; experimentId?: undefined }
  );

const OPTIONS = optionNames<MlflowReporterOptions>({
  host: true,
  token: true,
  requestTimeoutMs: true,
  fetch: true,
  runName: true,
  experimentId: true,
  experimentName: true,
});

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
  signal: AbortSignal | undefined;
  detach: () => void;
}

interface Settings extends ConnectionSettings {
  runName: string | undefined;
  experiment: { id: string } | { name: string };
}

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
  let cleanupApi: MlflowApi | undefined;

  async function failAbandoned(mlflowRunId: string): Promise<void> {
    cleanupApi ??= new MlflowApi(
      settings.base,
      settings.token,
      settings.fetch,
      Math.min(250, settings.timeoutMs),
    );
    await cleanupApi.updateRun(mlflowRunId, 'FAILED', Date.now()).catch(() => undefined);
  }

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
    signal?: AbortSignal,
  ): Promise<void> {
    try {
      await work();
    } catch (error) {
      runs.get(runId)?.detach();
      runs.delete(runId);
      if (!signal?.aborted)
        await api.updateRun(mlflowRunId, 'FAILED', millis(time)).catch(() => undefined);
      throw error;
    }
  }

  async function start(event: RunStarted, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return;
    let mlflowRunId: string | undefined;
    const abandon = (): void => {
      runs.delete(event.runId);
      if (mlflowRunId !== undefined) void failAbandoned(mlflowRunId);
    };
    const detach = (): void => signal?.removeEventListener('abort', abandon);
    signal?.addEventListener('abort', abandon, { once: true });
    try {
      const experiment = await experimentId();
      if (signal?.aborted) return;
      const tags = new EntryCursor(await runTags(event));
      if (signal?.aborted) return;
      mlflowRunId = await api.createRun({
        experimentId: experiment,
        name: settings.runName ?? `${event.evalName} ${event.time}`,
        startTime: millis(event.time),
        tags,
      });
      if (signal?.aborted) {
        await failAbandoned(mlflowRunId);
        return;
      }
      const run: RunState = {
        mlflowRunId,
        source: `${event.library.name}@${event.library.version}`,
        caseTags: new Map(),
        cases: [],
        judges: new Map(),
        assessments: [],
        signal,
        detach,
      };
      runs.set(event.runId, run);
      await guarded(
        event.runId,
        run.mlflowRunId,
        event.time,
        () => api.logBatch(run.mlflowRunId, { params: new EntryCursor(runParams(event)), tags }),
        signal,
      );
      if (!signal?.aborted) onRun?.(event.runId, run.mlflowRunId);
    } finally {
      if (!runs.has(event.runId)) detach();
    }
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
    try {
      await guarded(
        event.runId,
        run.mlflowRunId,
        event.time,
        async () => {
          await api.logBatch(run.mlflowRunId, {
            metrics: new EntryCursor(runMetrics(run.cases, event)),
            params: new EntryCursor(await judgeParams(run.judges)),
            tags: new EntryCursor(completionTags(event)),
          });
          if (!run.signal?.aborted)
            await api.updateRun(run.mlflowRunId, 'FINISHED', millis(event.time));
        },
        run.signal,
      );
      if (run.signal?.aborted) {
        await failAbandoned(run.mlflowRunId);
        return;
      }
    } finally {
      run.detach();
    }
    // The assessments come last: the run is complete without them, and the app's tracing has had
    // the whole run to send its traces. An error here leaves the run `FINISHED`.
    await api.createAssessments(run.assessments);
  }

  return {
    async onEvent(event, signal) {
      if (event.type === 'RunStarted') return start(event, signal);
      const run = runs.get(event.runId);
      if (run === undefined) return;
      switch (event.type) {
        case 'CaseStarted':
        case 'TrialCompleted':
        case 'CaseCompleted':
          return guarded(
            event.runId,
            run.mlflowRunId,
            event.time,
            () => collect(run, event),
            run.signal,
          );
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
  rejectUnknownKeys(who, options, OPTIONS);
  const given = (options ?? {}) as Partial<Record<string, unknown>>;
  const { experimentId, experimentName, runName } = given;

  if ((experimentId === undefined) === (experimentName === undefined)) {
    throw new TypeError(`${who} needs exactly one of { experimentId } or { experimentName }`);
  }
  const experiment =
    experimentId === undefined
      ? { name: checkText(experimentName, 'experimentName', who) }
      : { id: checkText(experimentId, 'experimentId', who) };
  return {
    ...checkConnection(given, who),
    runName: runName === undefined ? undefined : checkText(runName, 'runName', who),
    experiment,
  };
}
