import { type ReadRun, readRuns } from '@trialkit/core/node';
import { describeValue, errorMessage } from '@trialkit/core/util';
import { decodeHistory } from '../history.js';
import { createReporter, type MlflowReporterOptions } from '../reporter.js';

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
 * Sending a file twice makes two MLflow runs.
 */
export async function uploadJsonl(
  paths: readonly string[],
  options: MlflowReporterOptions,
): Promise<UploadResult> {
  const result: UploadResult = { runs: [], skipped: [] };
  // The reporter comes first, so that a wrong option rejects before the upload reads a file.
  const reporter = createReporter(options, 'uploadJsonl', (runId, mlflowRunId) => {
    result.runs.push({ runId, mlflowRunId });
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
      const reason = await send(reporter, file, run);
      if (reason !== undefined) result.skipped.push({ file, reason });
    }
  }
  return result;
}

async function send(
  reporter: ReturnType<typeof createReporter>,
  file: string,
  run: ReadRun,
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
  return undefined;
}
