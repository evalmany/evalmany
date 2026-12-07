import { rejectUnknownKeys } from '@trialkit/core/internal';
import { type ReadRun, readRuns } from '@trialkit/core/node';
import { describeValue, errorMessage } from '@trialkit/core/util';
import { decodeHistory } from '../history.js';
import { createReporter, type MlflowReporterOptions, UPLOAD_OPTIONS } from '../reporter.js';

/** The options of `mlflowReporter`, and `skipExisting`. */
export type UploadOptions = MlflowReporterOptions & {
  /**
   * Search the experiment for each run before the upload creates it, and skip a run that MLflow
   * already has (the tag `trialkit.run_id` equals its run id). It needs the permission to search
   * runs. A search that fails rejects the upload. Default: false.
   */
  skipExisting?: boolean | undefined;
};

export interface UploadResult {
  /** The runs that were sent, in the order of the files. */
  runs: { runId: string; mlflowRunId: string }[];
  /** The files, and the runs in files, that were not sent, each with the reason. */
  skipped: { file: string; reason: string }[];
}

/**
 * Sends the runs in finished JSON Lines files to MLflow, through the same mapping as
 * `mlflowReporter`: each file, and the `.jsonl` files under each directory, recursively (see
 * `readRuns` of `@trialkit/core/node`). A run that did not finish is skipped. So is a file that has
 * a line that is not a valid trialkit event, because a run could miss that line. A path that does
 * not exist, a wrong option and a failed request reject.
 *
 * Sending a file twice makes two MLflow runs, unless `skipExisting` is true: then the second
 * upload skips each run that MLflow has.
 */
export async function uploadJsonl(
  paths: readonly string[],
  options: UploadOptions,
): Promise<UploadResult> {
  const result: UploadResult = { runs: [], skipped: [] };
  rejectUnknownKeys('uploadJsonl', options, UPLOAD_OPTIONS);
  const { skipExisting = false } = options;
  if (typeof skipExisting !== 'boolean') {
    throw new TypeError(
      `uploadJsonl: skipExisting must be true or false, got ${describeValue(skipExisting)}`,
    );
  }
  // The MLflow runs that exist already, by run id. The value is undefined when it is not safe to show.
  const existing = new Map<string, string | undefined>();
  // The reporter comes first, so that a wrong option rejects before the upload reads a file.
  const reporter = createReporter(options, 'uploadJsonl', {
    onRun: (runId, mlflowRunId) => {
      result.runs.push({ runId, mlflowRunId });
    },
    ...(skipExisting && {
      onExisting: (runId: string, shownMlflowRunId: string | undefined) => {
        existing.set(runId, shownMlflowRunId);
      },
    }),
  });
  if (!(Array.isArray(paths) && paths.every((path) => typeof path === 'string' && path !== ''))) {
    throw new TypeError(
      `uploadJsonl: paths must be an array of non-empty strings, got ${describeValue(paths)}`,
    );
  }

  for await (const { file, runs, problems } of readRuns(paths)) {
    // A run in this file could miss the line that the reader left out, and its metrics would be wrong.
    const damaged = problems.find(({ line }) => line !== undefined);
    if (damaged) {
      result.skipped.push({ file, reason: `line ${damaged.line}: ${damaged.reason}` });
      continue;
    }
    for (const { reason } of problems) result.skipped.push({ file, reason });
    for (const run of runs) {
      const reason = await send(reporter, file, run, existing);
      if (reason !== undefined) result.skipped.push({ file, reason });
    }
  }
  return result;
}

async function send(
  reporter: ReturnType<typeof createReporter>,
  file: string,
  run: ReadRun,
  existing: Map<string, string | undefined>,
): Promise<string | undefined> {
  if (!run.complete) return `run ${run.runId} did not finish: it has no RunCompleted event`;
  const events = decodeHistory(run.events);
  if (typeof events === 'string') return `run ${run.runId}: ${events}`;
  try {
    for (const event of events) await reporter.onEvent(event);
  } catch (error) {
    const reason = errorMessage(error);
    throw new Error(`uploadJsonl: ${file}: ${reason}`, { cause: error });
  }
  if (!existing.has(run.runId)) return undefined;
  const found = existing.get(run.runId);
  existing.delete(run.runId);
  // Only the two ids go into the text, and `found` is not set when the server's id is unsafe.
  const shown = found === undefined ? 'a run with an unprintable ID' : `run ${found}`;
  const reason = `run ${run.runId} is already in MLflow as ${shown} (skipExisting)`;
  // biome-ignore lint/suspicious/noConsole: tell the app which runs the upload left out.
  console.info(reason);
  return reason;
}
