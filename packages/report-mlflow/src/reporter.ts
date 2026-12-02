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
  completionTags,
  type Judge,
  judgeOf,
  judgeParams,
  millis,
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
  rates: RateTally;
  judges: Map<string, Judge>;
  assessments: PendingAssessment[];
  delivery: RunDelivery;
}

interface RunDelivery {
  signal: AbortSignal | undefined;
  abandoned: Promise<void>;
  created(id: string): void;
  acknowledge(): void;
  fail(time: number): Promise<void>;
  detach(): void;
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
  const cleanupTimeout = Math.min(250, settings.timeoutMs);

  function deliveryFor(runId: string, signal: AbortSignal | undefined): RunDelivery {
    const { promise: abandoned, resolve } = Promise.withResolvers<void>();
    let remoteId: string | undefined;
    let terminal = false;
    let shortenFailure: ((timeoutMs: number) => void) | undefined;
    const fail = async (time: number) => {
      if (runs.get(runId)?.delivery === delivery) runs.delete(runId);
      if (remoteId === undefined || terminal) return;
      terminal = true;
      let client = api;
      if (signal?.aborted) {
        cleanupApi ??= new MlflowApi(settings.base, settings.token, settings.fetch, cleanupTimeout);
        client = cleanupApi;
      }
      try {
        const scope =
          signal !== undefined && !signal.aborted
            ? {
                signal: undefined,
                trackDeadline(shorten: (timeoutMs: number) => void) {
                  shortenFailure = shorten;
                },
              }
            : undefined;
        await client.updateRun(remoteId, 'FAILED', time, scope).catch(() => undefined);
      } finally {
        shortenFailure = undefined;
      }
    };
    const abandon = () => {
      resolve();
      if (shortenFailure !== undefined) {
        shortenFailure(cleanupTimeout);
      } else {
        void fail(Date.now());
      }
    };
    const delivery: RunDelivery = {
      signal,
      abandoned,
      created(id) {
        remoteId = id;
        if (signal?.aborted) void fail(Date.now());
      },
      acknowledge() {
        terminal = true;
      },
      fail,
      detach: () => signal?.removeEventListener('abort', abandon),
    };
    signal?.addEventListener('abort', abandon, { once: true });
    return delivery;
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

  async function guarded(
    delivery: RunDelivery,
    time: string,
    work: () => void | Promise<void>,
  ): Promise<void> {
    try {
      delivery.signal?.throwIfAborted();
      await work();
    } catch (error) {
      if (delivery.signal?.aborted) return;
      try {
        await delivery.fail(millis(time));
      } finally {
        delivery.detach();
      }
      if (!delivery.signal?.aborted) throw error;
    }
  }

  async function start(event: RunStarted, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return;
    const delivery = deliveryFor(event.runId, signal);
    try {
      await Promise.race([prepare(event, delivery), delivery.abandoned]);
    } catch (error) {
      if (!signal?.aborted) throw error;
    } finally {
      if (runs.get(event.runId)?.delivery !== delivery) delivery.detach();
    }
  }

  async function prepare(event: RunStarted, delivery: RunDelivery): Promise<void> {
    const { signal } = delivery;
    const experiment = await experimentId();
    if (signal?.aborted) return;
    const tags = new EntryCursor(await runTags(event));
    if (signal?.aborted) return;
    const mlflowRunId = await api.createRun(
      {
        experimentId: experiment,
        name: settings.runName ?? `${event.evalName} ${event.time}`,
        startTime: millis(event.time),
        tags,
      },
      signal,
    );
    delivery.created(mlflowRunId);
    if (signal?.aborted) return;
    const run: RunState = {
      mlflowRunId,
      source: `${event.library.name}@${event.library.version}`,
      caseTags: new Map(),
      rates: new RateTally(),
      judges: new Map(),
      assessments: [],
      delivery,
    };
    runs.set(event.runId, run);
    await guarded(delivery, event.time, async () => {
      await api.logBatch(mlflowRunId, { params: new EntryCursor(runParams(event)), tags }, signal);
      if (!signal?.aborted) onRun?.(event.runId, mlflowRunId);
    });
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
        run.rates.add(event, run.caseTags.get(event.caseId));
        run.caseTags.delete(event.caseId);
        return;
    }
  }

  async function finish(run: RunState, event: RunCompleted): Promise<void> {
    const { delivery, mlflowRunId } = run;
    const { signal } = delivery;
    try {
      await guarded(delivery, event.time, async () => {
        const params = await judgeParams(run.judges);
        signal?.throwIfAborted();
        await api.logBatch(
          mlflowRunId,
          {
            metrics: new EntryCursor(runMetrics(run.rates, event)),
            params: new EntryCursor(params),
            tags: new EntryCursor(completionTags(event)),
          },
          signal,
        );
        await api.updateRun(mlflowRunId, 'FINISHED', millis(event.time), {
          signal,
          accepted: delivery.acknowledge,
        });
        // Assessments come last. Failure here cannot undo acknowledged completion.
        await api.createAssessments(run.assessments, signal);
      });
    } finally {
      delivery.detach();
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
          return guarded(run.delivery, event.time, () => collect(run, event));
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
