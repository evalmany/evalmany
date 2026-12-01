import { existsSync } from 'node:fs';
import { summarizeHistory, summaryRuns } from '../model/summary.js';
import type { HistorySummary, SummaryOptions } from '../model/types.js';
import { readHistory, readTrials } from '../read/history.js';
import type { HistoryRun } from '../read/types.js';
import { renderReport } from '../render/report.js';
import { type ReportArgs, type ReportFormat, UsageError } from './args.js';
import { type Io, toJson, warn, writeOutput } from './output.js';

/** `trialkit report`. Returns the exit code: 1 when no run is left to report. */
export async function report({ paths, options, format, out }: ReportArgs, io: Io): Promise<number> {
  for (const path of paths) {
    if (!existsSync(path)) throw new UsageError(`${path}: no such file or directory`);
  }
  const { runs, warnings, files } = await readHistory(paths);
  for (const warning of warnings) warn(io, warning);
  const summary = summarizeHistory(runs, options);
  if (summary.evals.length === 0) {
    io.stderr(`trialkit: ${nothingToReport(runs, paths, options)}\n`);
    return 1;
  }
  await writeOutput(
    out,
    await reportText(summary, format, io),
    io,
    files?.map(({ file }) => file),
  );
  return 0;
}

/** The report in its format. The HTML and Markdown pages read the trials of their runs. */
async function reportText(summary: HistorySummary, format: ReportFormat, io: Io): Promise<string> {
  if (format === 'json') return toJson(summary);
  const trials = await readTrials(summaryRuns(summary), (warning) => warn(io, warning));
  return renderReport(summary, format, trials);
}

function nothingToReport(
  runs: readonly HistoryRun[],
  paths: readonly string[],
  { evalName }: SummaryOptions,
): string {
  if (runs.length === 0) return `no runs in ${paths.join(', ')}`;
  const evals = [...new Set(runs.map((run) => run.evalName))];
  if (evalName !== undefined && !evals.includes(evalName)) {
    return `no runs of eval "${evalName}"; the evals are: ${evals.join(', ')}`;
  }
  return 'no runs match --since';
}
