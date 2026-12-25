import { infrastructureError, type Reporter, type TrialkitEvent } from '@trialkit/core';
import { optionNames, rejectUnknownKeys, requireTime } from '@trialkit/core/internal';
import { errorMessage } from '@trialkit/core/util';
import { type Batch, batches, EntryCursor, MlflowApi } from './client.js';
import {
  type Connection,
  type ConnectionSettings,
  checkConnection,
  checkText,
} from './connection.js';
import type {
  HistoryCase,
  HistoryCaseStart,
  HistoryEnd,
  HistoryEvent,
  HistoryStart,
  HistoryTrial,
} from './history.js';
import {
  assessmentsOf,
  completionTags,
  type Judge,
  judgeOf,
  judgeParams,
  type PendingAssessment,
  RateTally,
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

const REPORTER_OPTIONS = optionNames<MlflowReporterOptions>({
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
  /** Empty until creation, and again after a terminal update is acknowledged. */
  mlflowRunId: string;
  startTime: number;
  warningId: string | undefined;
  /** Who made the assessment of an error: the library that ran the eval. */
  source: string;
  /** The MLflow run that `skipExisting` found for this run: it gets no state in the reporter. */
  existing?: { id: string; warningId: string | undefined } | undefined;
  /** The tags of the cases that started and have not completed. */
  caseTags: Map<string, readonly string[]>;
  rates: RateTally;
  judges: Map<string, Judge>;
  assessments: PendingAssessment[];
  signal: AbortSignal | undefined;
  detachIdle?: () => void;
  drainDeadline: number;
  warned: boolean;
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

/** The options of `uploadJsonl`: the reporter options and `skipExisting`. */
export const UPLOAD_OPTIONS: readonly string[] = [...REPORTER_OPTIONS, 'skipExisting'];

/** What the uploader asks of the reporter. */
export interface UploadHooks {
  /** Called with the run id and the MLflow run id of each run that the reporter started. */
  onRun(runId: string, mlflowRunId: string): void;
  /**
   * Turns on `skipExisting`: the reporter searches the experiment for the run first, and calls this
   * instead of creating a run when MLflow has it. The second argument is the MLflow run id, or
   * undefined when it is not safe to show (see `warningId` of `createRun`).
   */
  onExisting?(runId: string, shownMlflowRunId: string | undefined): void;
}

/** The reporter behind `mlflowReporter` and `uploadJsonl`. */
export function createReporter(
  options: MlflowReporterOptions,
  who: string,
  hooks?: UploadHooks,
): { onEvent(event: HistoryEvent | TrialkitEvent, signal?: AbortSignal): Promise<void> } {
  const settings = checkOptions(options, who, hooks !== undefined);
  const api = new MlflowApi(settings.base, settings.token, settings.fetch, settings.timeoutMs);
  const runs = new Map<string, RunState>();
  let cleanupApi: MlflowApi | undefined;
  const cleanupTimeout = Math.min(250, settings.timeoutMs);

  function forget(runId: string, run: RunState): void {
    if (runs.get(runId) === run) runs.delete(runId);
  }

  function warnRunning(run: RunState): void {
    if (run.mlflowRunId && !run.warned) {
      run.warned = true;
      const shown =
        run.warningId === undefined ? 'a run with an unprintable ID' : `run ${run.warningId}`;
      // biome-ignore lint/suspicious/noConsole: warn the app when a remote run may remain open.
      console.warn(`mlflow: ${shown} may remain RUNNING; FAILED was not acknowledged`);
    }
  }

  async function fail(run: RunState, time = Date.now()): Promise<void> {
    if (!run.mlflowRunId) return;
    if (performance.now() >= run.drainDeadline) {
      warnRunning(run);
      return;
    }
    cleanupApi ??= new MlflowApi(settings.base, settings.token, settings.fetch, cleanupTimeout);
    try {
      await cleanupApi.updateRun(run.mlflowRunId, 'FAILED', Math.max(time, run.startTime));
      run.mlflowRunId = '';
    } catch {
      warnRunning(run);
    }
  }

  // Idle runs have no request to drain. An active delivery takes ownership before its first call.
  function watchIdle(runId: string, run: RunState): void {
    const { signal } = run;
    if (!signal) return;
    const abort = () => {
      forget(runId, run);
      void fail(run);
    };
    signal.addEventListener('abort', abort, { once: true });
    run.detachIdle = () => signal.removeEventListener('abort', abort);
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

  async function deliver(
    run: RunState,
    event: HistoryStart | HistoryEnd,
    work: () => Promise<void>,
  ): Promise<void> {
    const { signal } = run;
    let abandonedAt: number | undefined;
    const guarded = async () => {
      try {
        signal?.throwIfAborted();
        await work();
        signal?.throwIfAborted();
      } catch (error) {
        await fail(run, abandonedAt);
        signal?.throwIfAborted();
        throw error;
      }
    };
    if (!signal) {
      await guarded();
    } else {
      // This timer bounds the caller's wait. It does not cancel the request or its token lookup.
      const { promise: expired, resolve } = Promise.withResolvers<false>();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const abort = () => {
        abandonedAt = Date.now();
        const budget = Math.min(settings.timeoutMs + cleanupTimeout, 2_147_483_647);
        run.drainDeadline = performance.now() + budget;
        timer = setTimeout(() => {
          warnRunning(run);
          resolve(false);
        }, budget);
      };
      if (signal.aborted) abort();
      else signal.addEventListener('abort', abort, { once: true });
      try {
        const completed = await Promise.race([guarded().then(() => true), expired]);
        // Abort can arrive after guarded work succeeds but before this waiter resumes.
        if (completed && signal.aborted) {
          await Promise.race([fail(run, abandonedAt), expired]);
        }
        signal.throwIfAborted();
      } finally {
        clearTimeout(timer);
        signal.removeEventListener('abort', abort);
      }
    }
    // This runs in the same step as the last abort check, as for any run: a run that MLflow
    // already has is the one run that gets no state.
    if (event.type === 'RunStarted' && run.existing === undefined) {
      runs.set(event.runId, run);
      watchIdle(event.runId, run);
    }
  }

  async function start(event: HistoryStart, signal: AbortSignal | undefined): Promise<void> {
    signal?.throwIfAborted();
    const run: RunState = {
      mlflowRunId: '',
      warningId: undefined,
      startTime: requireTime(event.time),
      source: `${event.library.name}@${event.library.version}`,
      caseTags: new Map(),
      rates: new RateTally(),
      judges: new Map(),
      assessments: [],
      signal,
      drainDeadline: Number.POSITIVE_INFINITY,
      warned: false,
    };
    await deliver(run, event, async () => {
      const experiment = await experimentId();
      signal?.throwIfAborted();
      if (hooks?.onExisting) {
        run.existing = await api.findRun(experiment, event.runId);
        signal?.throwIfAborted();
        if (run.existing !== undefined) return;
      }
      const tags = new EntryCursor(await runTags(event));
      const params = new EntryCursor(runParams(event));
      signal?.throwIfAborted();
      const created = await api.createRun({
        experimentId: experiment,
        name: settings.runName ?? `${event.evalName} ${event.time}`,
        startTime: run.startTime,
        tags,
        params,
      });
      run.mlflowRunId = created.id;
      run.warningId = created.warningId;
      await log(run, { params, tags });
      signal?.throwIfAborted();
      hooks?.onRun(event.runId, run.mlflowRunId);
    });
    // Later events of a run that MLflow already has find no state and do nothing.
    if (run.existing !== undefined) hooks?.onExisting?.(event.runId, run.existing.warningId);
  }

  async function log(run: RunState, batch: Batch): Promise<void> {
    for (const body of batches(batch, run.mlflowRunId)) {
      run.signal?.throwIfAborted();
      await api.logBatch(body);
    }
  }

  /** Keeps what the run needs from an event. Sends nothing. */
  function collect(run: RunState, event: HistoryCaseStart | HistoryTrial | HistoryCase): void {
    switch (event.type) {
      case 'CaseStarted':
        run.caseTags.set(event.caseId, event.tags);
        return;
      case 'TrialCompleted':
        for (const score of event.scores) {
          const judge = judgeOf(score);
          if (
            judge !== undefined &&
            (judge.model !== undefined ||
              judge.template !== undefined ||
              judge.promptHash !== undefined) &&
            !run.judges.has(score.name)
          ) {
            run.judges.set(score.name, judge);
          }
        }
        if (event.traceId) run.assessments.push(...assessmentsOf(event, event.traceId, run));
        return;
      case 'CaseCompleted':
        run.rates.add(event, run.caseTags.get(event.caseId));
        run.caseTags.delete(event.caseId);
        return;
    }
  }

  async function finish(run: RunState, event: HistoryEnd): Promise<void> {
    await deliver(run, event, async () => {
      const params = await judgeParams(run.judges);
      const metrics = await runMetrics(run.rates, event);
      run.signal?.throwIfAborted();
      await log(run, {
        metrics: new EntryCursor(metrics),
        params: new EntryCursor(params),
        tags: new EntryCursor(completionTags(event)),
      });
      run.signal?.throwIfAborted();
      await api.updateRun(run.mlflowRunId, 'FINISHED', requireTime(event.time));
      run.mlflowRunId = '';
      await assess(run.assessments, run.signal);
    });
  }

  async function assess(
    items: PendingAssessment[],
    signal: AbortSignal | undefined,
  ): Promise<void> {
    const failures: unknown[] = [];
    let unsent = 0;
    for (const [index, { traceId, body }] of items.entries()) {
      signal?.throwIfAborted();
      try {
        const failure = await api.createAssessment(traceId, body);
        if (failure) failures.push(failure);
      } catch (error) {
        failures.push(error);
        unsent = items.length - index - 1;
        break;
      }
    }
    if (failures.length > 0) {
      throw infrastructureError(
        `mlflow: ${failures.length + unsent} of ${items.length} assessments were not sent. The first error: ${errorMessage(failures[0])}`,
        { cause: new AggregateError(failures) },
      );
    }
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
          try {
            (signal ?? run.signal)?.throwIfAborted();
            collect(run, event);
          } catch (error) {
            runs.delete(event.runId);
            run.detachIdle?.();
            await fail(run);
            (signal ?? run.signal)?.throwIfAborted();
            throw error;
          }
          return;
        case 'RunCompleted':
          // Events that come after this one find no state, and do nothing.
          runs.delete(event.runId);
          run.detachIdle?.();
          run.signal = signal ?? run.signal;
          return finish(run, event);
      }
    },
  };
}

/** Checks the options when the reporter is created, so that a mistake never waits for a run. */
function checkOptions(options: MlflowReporterOptions, who: string, upload: boolean): Settings {
  rejectUnknownKeys(who, options, upload ? UPLOAD_OPTIONS : REPORTER_OPTIONS);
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
