import { existsSync } from 'node:fs';
import { summarizeHistory, summaryRuns } from '../model/summary.js';
import { summarizeTags } from '../model/tags.js';
import type { HistorySummary, SummaryOptions } from '../model/types.js';
import { readHistory, readTrials } from '../read/history.js';
import type { HistoryRun } from '../read/types.js';
import { MARKDOWN_BYTES } from '../render/limits.js';
import { renderReport } from '../render/report.js';
import { renderTags } from '../render/tags.js';
import { byStartTime } from '../util.js';
import { type ReportArgs, type ReportFormat, UsageError } from './args.js';
import { openReport } from './open-report.js';
import { type Io, toJson, warn, writeOutput } from './output.js';
import { rerunHint } from './rerun.js';

/** `evalmany report`. Returns the exit code: 1 when no run is left to report. */
export async function report(args: ReportArgs, io: Io): Promise<number> {
  const { paths, options, out } = args;
  for (const path of paths) {
    if (!existsSync(path)) throw new UsageError(`${path}: no such file or directory`);
  }
  const { runs, warnings, files } = await readHistory(paths);
  for (const warning of warnings) warn(io, warning);
  const summary = summarizeHistory(runs, options);
  if (summary.evals.length === 0) {
    io.stderr(`evalmany: ${nothingToReport(runs, paths, options)}\n`);
    return 1;
  }
  const inputs = files?.map(({ file }) => file);
  if (args.tags !== undefined) return writeTags(args.tags, args.format, out, summary, io, inputs);
  await writeReport(out, summary, args.format, io, inputs);
  if (args.open) await openReport(out);
  return 0;
}

/** `report --tags`: the table of each series, or exit code 1 when no case has a matching tag. */
async function writeTags(
  prefix: string,
  format: 'text' | 'markdown' | 'json',
  out: string,
  summary: HistorySummary,
  io: Io,
  inputs: string[] | undefined,
): Promise<number> {
  const tags = summarizeTags(summary, prefix);
  if (tags.series.length === 0) {
    const completed = summaryRuns(summary).some((run) => run.completed);
    io.stderr(
      `evalmany: ${completed ? `no case has a tag starting with ${JSON.stringify(prefix)}` : 'no completed run in the selected runs'}\n`,
    );
    return 1;
  }
  await writeOutput(out, format === 'json' ? toJson(tags) : renderTags(tags, format), io, inputs);
  return 0;
}

async function writeReport(
  out: string,
  summary: HistorySummary,
  format: ReportFormat,
  io: Io,
  inputs: string[] | undefined,
): Promise<void> {
  const text = await reportText(summary, format, io);
  const hint = format === 'markdown' ? reportHint(summary) : '';
  const footer = hint && out === '-' ? markdownHint(hint) : '';
  const inline =
    footer !== '' && Buffer.byteLength(text) + Buffer.byteLength(footer) <= MARKDOWN_BYTES;
  await writeOutput(out, inline ? text + footer : text, io, inputs);
  if (hint && !inline) {
    if (out === '-') io.stderr(hint);
    else io.stdout(hint);
  }
}

function reportHint(summary: HistorySummary): string {
  let latest: HistoryRun | undefined;
  for (const run of summaryRuns(summary)) {
    if (!latest || byStartTime(run, latest) > 0) latest = run;
  }
  return latest ? rerunHint(latest.cases) : '';
}

function markdownHint(hint: string): string {
  const lines = hint.trimEnd().split('\n');
  const command = lines.pop();
  return `\n${lines.join('\n\n')}\n\n    ${command}\n`;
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
