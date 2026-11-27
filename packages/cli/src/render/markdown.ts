import { percent } from '@trialkit/core/internal';
import type { EvalSummary, HistorySummary } from '../model/types.js';
import type { TrialRecord, TrialRecordsByRun } from '../read/types.js';
import { type Block, escapeMarkdown, writeMarkdown } from './document.js';
import { bounded, MARKDOWN_BYTES } from './limits.js';
import { PAIRWISE_NOTE } from './pairwise.js';
import { type EvalRows, evalRows, overviewText, sourcePath, TREND_NOTE } from './rows.js';
import { type MarkdownTraceBudget, markdownTraceBudget, traceMarkdown } from './trace.js';

const encoder = new TextEncoder();

/** An eval with its rows. */
interface EvalPart {
  evalSummary: EvalSummary;
  rows: EvalRows;
}

/**
 * GitHub-flavored Markdown, for `$GITHUB_STEP_SUMMARY` or a pull request comment: per eval, a table
 * with the latest completed run of each series, a sparkline, flips, recorded spans and logs.
 */
export function renderMarkdown(summary: HistorySummary, trials?: TrialRecordsByRun): string {
  const evals = summary.evals.map((evalSummary) => ({
    evalSummary,
    rows: evalRows(evalSummary, summary.mark, summary.k),
  }));
  const lines = blockLines([
    { type: 'heading', level: 1, text: 'trialkit report' },
    { type: 'paragraph', text: overviewText(summary).join(' ') },
    ...(evals.length === 0 ? [{ type: 'paragraph' as const, text: 'No runs to report.' }] : []),
  ]);
  lines.push(...tableLines(evals, lines));
  for (const { evalSummary, rows } of evals) {
    const title: Block[] =
      evals.length > 1 ? [{ type: 'heading', level: 3, text: `Details: ${evalSummary.name}` }] : [];
    lines.push(...blockLines([...title, ...detailBlocks(rows)]));
    if (summary.k !== undefined) lines.push(...blockLines(caseEstimateBlocks(evalSummary)));
  }
  const budget = markdownTraceBudget();
  budget.remaining = Math.max(
    0,
    budget.remaining - encoder.encode(`${lines.join('\n')}\n`).byteLength,
  );
  for (const { evalSummary } of evals) {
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

function caseEstimateBlocks({ series }: EvalSummary): Block[] {
  const rows = series.flatMap((item) =>
    (item.passK ?? []).flatMap(({ k, cases }) =>
      cases.map(({ caseId, passAtK, passHatK, reason, trials }) => [
        item.name,
        caseId,
        String(k),
        passAtK === null
          ? `not computed: ${reason}`
          : `${percent(passAtK)} (1 case, ${trials} trials)`,
        passHatK === null
          ? `not computed: ${reason}`
          : `${percent(passHatK)} (1 case, ${trials} trials)`,
      ]),
    ),
  );
  if (rows.length === 0) return [];
  return [
    { type: 'paragraph', text: 'Per-case estimates of the latest completed run:' },
    {
      type: 'table',
      header: ['Series', 'Case', 'k', 'pass@k', 'pass^k'],
      align: ['left', 'left', 'right', 'right', 'right'],
      rows,
    },
  ];
}

/** The lines that `writeMarkdown` writes for the blocks; a blank line ends each block. */
function blockLines(blocks: readonly Block[]): string[] {
  return blocks.length === 0 ? [] : writeMarkdown(blocks).split('\n');
}

/** The rows of an eval after its table, which the size limit can cut. */
function detailBlocks({
  warnings,
  usage,
  metrics,
  pairwise,
  flips,
  incomplete,
}: EvalRows): Block[] {
  return [
    { type: 'paragraph', text: { text: TREND_NOTE, mark: 'em' } },
    ...warnings.map((text): Block => ({ type: 'paragraph', text })),
    ...(usage ? [usage] : []),
    ...(metrics ? [metrics] : []),
    ...(pairwise
      ? [{ type: 'paragraph' as const, text: `Pairwise verdicts. ${PAIRWISE_NOTE}` }, pairwise]
      : []),
    ...(typeof flips === 'string'
      ? [{ type: 'paragraph' as const, text: flips }]
      : [
          lead('Flips', ' since the previous completed run (outcome, passed / counted trials):'),
          flips,
        ]),
    ...(incomplete
      ? [lead('Incomplete runs', ' (no RunCompleted event; not in the trend):'), incomplete]
      : []),
  ];
}

/** A paragraph that starts with its subject in bold. */
function lead(subject: string, rest: string): Block {
  return { type: 'paragraph', text: [{ text: subject, mark: 'strong' }, rest] };
}

/** Give every eval a share when the tables alone would exceed the report limit. */
function tableLines(evals: readonly EvalPart[], prefix: readonly string[]): string[] {
  const tables = evals.map(({ evalSummary, rows }) =>
    blockLines([{ type: 'heading', level: 2, text: evalSummary.name }, rows.latest]),
  );
  const available = Math.max(
    0,
    MARKDOWN_BYTES - encoder.encode(`${prefix.join('\n')}\n`).byteLength - 256,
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
  if (encoder.encode(report).byteLength <= MARKDOWN_BYTES) return report;
  const kept: string[] = [];
  let bytes = 0;
  for (const line of lines) {
    const size = encoder.encode(`${line}\n`).byteLength;
    if (bytes + size > MARKDOWN_BYTES - 160) break;
    kept.push(line);
    bytes += size;
  }
  return `${kept.join('\n').trimEnd()}\n\n${lines.length - kept.length} report line(s) omitted; see source JSONL.\n`;
}

function traceLines(
  { series }: EvalSummary,
  trials: TrialRecordsByRun | undefined,
  budget: MarkdownTraceBudget,
): string[] {
  const lines: string[] = [];
  for (const { runs } of series) {
    for (const run of runs) {
      const source = `Source JSONL for run ${escapeMarkdown(run.runId)}: ${escapeMarkdown(sourcePath(run.file))}`;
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
