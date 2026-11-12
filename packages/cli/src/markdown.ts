import { sep } from 'node:path';
import {
  breakTexts,
  caseText,
  changeTexts,
  commitText,
  overviewText,
  plural,
  rateText,
  timeText,
} from './format.js';
import { seriesEarlyStopWarning } from './rates.js';
import {
  bounded,
  escapeMarkdown,
  type MarkdownTraceBudget,
  markdownTraceBudget,
  traceMarkdown,
} from './trace.js';
import type {
  EvalSummary,
  HistorySummary,
  SeriesRun,
  SeriesSummary,
  TrialRecord,
  Trials,
} from './types.js';

import { judgeShareText, metricMeans, numberText, seriesUsage } from './usage.js';
import { label } from './util.js';

export { escapeMarkdown } from './trace.js';

const BLOCKS = '▁▂▃▄▅▆▇█';
/** Per series, the flips that get a table row; one more row counts the rest. */
const MAX_FLIP_ROWS = 20;
const encoder = new TextEncoder();

/**
 * GitHub-flavored Markdown, for `$GITHUB_STEP_SUMMARY` or a pull request comment: per eval, a table
 * with the latest completed run of each series, a sparkline, flips, recorded spans and logs.
 */
export function renderMarkdown(summary: HistorySummary, trials?: Trials): string {
  const lines = ['## trialkit report', '', overviewText(summary).join(' '), ''];
  const budget = markdownTraceBudget();
  if (summary.evals.length === 0) lines.push('No runs to report.', '');
  lines.push(...tableLines(summary, lines));
  for (const evalSummary of summary.evals) {
    if (summary.evals.length > 1)
      lines.push(`#### Details: ${escapeMarkdown(evalSummary.name)}`, '');
    lines.push(...evalDetails(evalSummary));
  }
  budget.remaining = Math.max(
    0,
    budget.remaining - encoder.encode(`${lines.join('\n')}\n`).byteLength,
  );
  for (const evalSummary of summary.evals) {
    lines.push(...traceLines(evalSummary, trials, budget));
  }
  if (budget.omittedSources > 0) {
    lines.push(`${budget.omittedSources} source line(s) omitted; see source JSONL.`, '');
  }
  if (budget.omittedSpans > 0 || budget.omittedLogs > 0) {
    lines.push(
      `${budget.omittedSpans} span(s) and ${budget.omittedLogs} log(s) omitted; see source JSONL.`,
      '',
    );
  }
  return boundedReport(lines);
}

/** Give every eval a share when the tables alone would exceed the report limit. */
function tableLines(summary: HistorySummary, prefix: readonly string[]): string[] {
  const tables = summary.evals.map((evalSummary) => evalLines(evalSummary, summary.mark));
  const available = Math.max(
    0,
    64 * 1024 - encoder.encode(`${prefix.join('\n')}\n`).byteLength - 256,
  );
  const sizes = tables.map((table) => encoder.encode(`${table.join('\n')}\n`).byteLength);
  if (sizes.reduce((sum, size) => sum + size, 0) <= available) {
    return tables.flat();
  }
  const lines: string[] = [];
  let remaining = available;
  for (const [index, table] of tables.entries()) {
    const share = Math.floor(remaining / (tables.length - index));
    const selected = selectTableLines(table, share, sizes[index] ?? 0);
    lines.push(...selected);
    remaining -= encoder.encode(`${selected.join('\n')}\n`).byteLength;
  }
  return lines;
}

/** Keep as many complete table lines as fit within this eval's share. */
function selectTableLines(table: readonly string[], share: number, totalSize: number): string[] {
  const selected: string[] = [];
  let used = 0;
  const reserve = totalSize > share ? 80 : 0;
  let shortened = false;
  for (const [lineIndex, original] of table.entries()) {
    let line = original;
    if (lineIndex === 0 && encoder.encode(`${line}\n`).byteLength > share - 320) {
      const part = bounded(line, Math.max(4, Math.min(1024, share - 320)));
      line = `${part.text}…`;
      shortened = true;
    }
    const size = encoder.encode(`${line}\n`).byteLength;
    if (used + size > share - reserve) break;
    selected.push(line);
    used += size;
  }
  if (selected.length < table.length) {
    selected.push(`${table.length - selected.length} table line(s) omitted; see source JSONL.`, '');
  }
  if (shortened) selected.push('Part of the eval name omitted; see source JSONL.', '');
  return selected;
}

function boundedReport(lines: string[]): string {
  const report = `${lines.join('\n').trimEnd()}\n`;
  const limit = 64 * 1024;
  if (encoder.encode(report).byteLength <= limit) return report;
  const kept: string[] = [];
  let bytes = 0;
  for (const line of lines) {
    const size = encoder.encode(`${line}\n`).byteLength;
    if (bytes + size > limit - 160) break;
    kept.push(line);
    bytes += size;
  }
  return `${kept.join('\n').trimEnd()}\n\n${lines.length - kept.length} report line(s) omitted; see source JSONL.\n`;
}

function traceLines(
  { series }: EvalSummary,
  trials: Trials | undefined,
  budget: MarkdownTraceBudget,
): string[] {
  const lines: string[] = [];
  for (const { runs } of series) {
    for (const run of runs) {
      const source = `Source JSONL for run ${escapeMarkdown(run.runId)}: ${escapeMarkdown(run.file.split(sep).join('/'))}`;
      const sourceBytes = encoder.encode(`${source}\n\n`).byteLength;
      if (sourceBytes + 128 <= budget.remaining) {
        lines.push(source, '');
        budget.remaining -= sourceBytes;
      } else {
        budget.omittedSources++;
      }
      for (const [caseId, records] of trials?.get(run.runId) ?? []) {
        for (const trial of records) {
          appendTrialTrace(lines, run.runId, caseId, trial, budget);
        }
      }
    }
  }
  return lines;
}

function appendTrialTrace(
  lines: string[],
  runId: string,
  caseId: string,
  trial: TrialRecord,
  budget: MarkdownTraceBudget,
): void {
  if (!(trial.spans?.length || trial.logs?.length)) return;
  const run = escapeMarkdown(Array.from(runId).slice(0, 300).join(''));
  const id = escapeMarkdown(Array.from(caseId).slice(0, 300).join(''));
  const heading = `**Trace and logs** in run ${run}, case ${id}, trial ${trial.trial}${trial.outcome === undefined ? ' (No trial completion recorded)' : ''}:`;
  const headingBytes = encoder.encode(`${heading}\n\n\n`).byteLength;
  if (headingBytes + 128 > budget.remaining) {
    budget.omittedSpans += trial.spans?.length ?? 0;
    budget.omittedLogs += trial.logs?.length ?? 0;
    return;
  }
  budget.remaining -= headingBytes;
  const trace = traceMarkdown(trial, budget);
  if (trace.length > 0) lines.push(heading, '', ...trace, '');
}

function evalLines({ name, series }: EvalSummary, mark: readonly string[]): string[] {
  const changes = series.map((s) => changesText(s.runs.filter((run) => run.completed)));
  // The column is there when a series of the eval has a change in the window.
  const changeColumn = (cells: string[]) => (changes.some((text) => text !== '') ? cells : []);
  return [
    `### ${escapeMarkdown(name)}`,
    '',
    row([
      'Series',
      ...mark.map(escapeMarkdown),
      'Runs',
      'Case pass rate (95% CI)',
      'Trial pass rate (95% CI)',
      'Trend',
      'Error trials',
      'Latest run (UTC)',
      ...changeColumn(['Changes in the window']),
    ]),
    row([
      ':--',
      ...mark.map(() => ':--'),
      '--:',
      '--:',
      '--:',
      ':--',
      '--:',
      ':--',
      ...changeColumn([':--']),
    ]),
    ...series.map((s, index) => seriesRow(s, mark, changeColumn([changes[index] || '–']))),
    '',
  ];
}

function evalDetails({ series }: EvalSummary): string[] {
  return [
    `_Trend: the trial pass rate of each completed run in the window, oldest first, on a fixed scale from ${BLOCKS.charAt(0)} 0% to ${BLOCKS.charAt(BLOCKS.length - 1)} 100%, so rows compare._`,
    '',
    ...series.flatMap(({ name: seriesName, runs }) => {
      const warning = seriesEarlyStopWarning(runs);
      return warning ? [`${escapeMarkdown(seriesName)}: ${warning}`, ''] : [];
    }),
    ...usageLines(series),
    ...metricLines(series),
    ...flipLines(series),
    ...incompleteLines(series),
  ];
}

function usageLines(series: readonly SeriesSummary[]): string[] {
  const usages = series.map(({ name, runs }) => ({ name, usage: seriesUsage(runs) }));
  const columns = [
    {
      heading: 'Tokens in',
      value: (entry: (typeof usages)[number]) => entry.usage.tokens?.input ?? null,
    },
    {
      heading: 'Tokens out',
      value: (entry: (typeof usages)[number]) => entry.usage.tokens?.output ?? null,
    },
    {
      heading: 'Cached',
      value: (entry: (typeof usages)[number]) => entry.usage.tokens?.cached ?? null,
    },
    {
      heading: 'Reasoning',
      value: (entry: (typeof usages)[number]) => entry.usage.tokens?.reasoning ?? null,
    },
    {
      heading: 'Cost (USD)',
      value: (entry: (typeof usages)[number]) => entry.usage.cost ?? null,
    },
    {
      heading: 'Judge share',
      value: (entry: (typeof usages)[number]) => judgeShareText(entry.usage),
    },
  ].filter((column) => usages.some((entry) => column.value(entry) !== null));
  if (columns.length === 0) return [];
  return [
    row(['Series', ...columns.map(({ heading }) => heading)]),
    row([':--', ...columns.map(() => '--:')]),
    ...usages.map((entry) =>
      row([
        escapeMarkdown(entry.name),
        ...columns.map((column) => {
          const value = column.value(entry);
          if (value === null) return 'unknown';
          return typeof value === 'number' ? numberText(value) : value;
        }),
      ]),
    ),
    '',
  ];
}

function metricLines(series: readonly SeriesSummary[]): string[] {
  const rows = series.flatMap(({ name, runs }) => {
    const metrics = metricMeans(runs.filter((run) => run.completed));
    const values = Object.entries(metrics);
    if (values.length === 0) return [];
    return [
      row([
        escapeMarkdown(name),
        escapeMarkdown(
          values.map(([metric, value]) => `${metric}: ${numberText(value)}`).join('; '),
        ),
      ]),
    ];
  });
  return rows.length ? [row(['Series', 'Metric means']), row([':--', ':--']), ...rows, ''] : [];
}

function seriesRow(series: SeriesSummary, mark: readonly string[], changes: string[]): string {
  const completed = series.runs.filter((run) => run.completed);
  const incomplete = series.runs.length - completed.length;
  const runs = `${completed.length}${incomplete > 0 ? ` (+${incomplete} incomplete)` : ''}`;
  const latest = completed.at(-1);
  if (!latest) {
    const empty = mark.map(() => '–');
    return row([
      escapeMarkdown(series.name),
      ...empty,
      runs,
      '–',
      '–',
      '',
      '–',
      'no completed run',
      ...changes,
    ]);
  }
  return row([
    escapeMarkdown(series.name),
    ...mark.map((name) => escapeMarkdown(label(latest.labels, name) || '-')),
    runs,
    rateText(latest.casePassRate),
    rateText(latest.trialPassRate),
    `\`${sparkline(completed)}\``,
    String(latest.errors),
    latestText(latest),
    ...changes,
  ]);
}

/** `policy changed: trials 3 → 5 at 2026-10-31 14:40; prompt changed to p@2 at …`, or empty. */
function changesText(runs: readonly SeriesRun[]): string {
  const changes = runs.flatMap((run) =>
    changeTexts(run).map((change) => `${escapeMarkdown(change)} at ${timeText(run.time)}`),
  );
  return changes.join('; ');
}

/** One block per run, from ▁ (0%) to █ (100%); `·` for a run without a counted trial. */
function sparkline(runs: readonly SeriesRun[]): string {
  return runs
    .map(({ trialPassRate }) =>
      trialPassRate ? BLOCKS.charAt(Math.round(trialPassRate.rate * (BLOCKS.length - 1))) : '·',
    )
    .join('');
}

/** The start time and commit, and a warning when the run does not compare with the run before. */
function latestText(run: SeriesRun): string {
  const commit = label(run.labels, 'commit') ? ` · ${escapeMarkdown(commitText(run.labels))}` : '';
  const breaks = breakTexts(run).map((text) => ` · ⚠ ${escapeMarkdown(text)}`);
  return `${timeText(run.time)}${commit}${breaks.join('')}`;
}

function flipLines(series: readonly SeriesSummary[]): string[] {
  const compared = series.filter((s) => s.flips !== null);
  if (compared.length === 0) return [];
  const rows = compared.flatMap(({ name, flips }) => {
    const cases = flips?.cases ?? [];
    const shown = cases
      .slice(0, MAX_FLIP_ROWS)
      .map((flip) =>
        row([
          escapeMarkdown(name),
          escapeMarkdown(flip.caseId),
          caseText(flip.previous),
          caseText(flip.latest),
        ]),
      );
    const more = cases.length - shown.length;
    return more > 0 ? [...shown, row([escapeMarkdown(name), `… ${more} more`, '', ''])] : shown;
  });
  if (rows.length === 0) return ['No flips since the previous completed run of each series.', ''];
  return [
    '**Flips** since the previous completed run (outcome, passed / counted trials):',
    '',
    '| Series | Case | Previous | Latest |',
    '| :-- | :-- | :-- | :-- |',
    ...rows,
    '',
  ];
}

function incompleteLines(series: readonly SeriesSummary[]): string[] {
  const items = series.flatMap(({ name, runs }) =>
    runs
      .filter((run) => !run.completed)
      .map(
        (run) =>
          `- ${escapeMarkdown(name)}: run ${escapeMarkdown(run.runId)}, started ${timeText(run.time)} UTC, ${run.cases.length} of ${plural(run.dataset.size, 'case')} completed`,
      ),
  );
  if (items.length === 0) return [];
  return ['**Incomplete runs** (no RunCompleted event; not in the trend):', '', ...items, ''];
}

function row(cells: readonly string[]): string {
  return `| ${cells.join(' | ')} |`;
}
