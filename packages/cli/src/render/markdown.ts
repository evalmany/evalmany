import { percent } from '@evalmany/core/internal';
import type { EvalSummary, HistorySummary, PassKCase } from '../model/types.js';
import type { TrialRecord, TrialRecordsByRun } from '../read/types.js';
import { firstCodePoints } from '../util.js';
import { type Block, escapeMarkdown, markdownRow, writeMarkdown } from './document.js';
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
  const evals = summary.evals;
  const lines = new ReportLines();
  appendBlocks(lines, [
    { type: 'heading', level: 1, text: 'evalmany report' },
    { type: 'paragraph', text: overviewText(summary).join(' ') },
    ...(evals.length === 0 ? [{ type: 'paragraph' as const, text: 'No runs to report.' }] : []),
  ]);
  appendTables(lines, summary);
  for (const evalSummary of evals) {
    const rows = evalRows(evalSummary, summary.mark, summary.k);
    appendBlocks(lines, detailBlocks(rows, evals.length > 1 ? evalSummary.name : undefined));
    if (summary.k !== undefined) appendCaseEstimates(lines, evalSummary);
  }
  const budget = markdownTraceBudget();
  budget.remaining = Math.max(0, budget.remaining - lines.bytes);
  for (const evalSummary of evals) {
    for (const line of traceLines(evalSummary, trials, budget)) lines.add(line);
  }
  if (budget.omittedSources > 0) {
    lines.add(`${budget.omittedSources} source line(s) omitted; see source JSONL.`);
    lines.add('');
  }
  if (budget.omittedSpans > 0 || budget.omittedLogs > 0) {
    lines.add(
      `${budget.omittedSpans} span(s) and ${budget.omittedLogs} log(s) omitted; see source JSONL.`,
    );
    lines.add('');
  }
  return lines.finish();
}

function appendCaseEstimates(lines: ReportLines, { series }: EvalSummary): void {
  const count = series.reduce(
    (total, item) => total + (item.passK ?? []).reduce((sum, row) => sum + row.cases.length, 0),
    0,
  );
  if (count === 0) return;
  appendBlocks(lines, [
    { type: 'paragraph', text: 'Per-case estimates of the latest completed run:' },
  ]);
  lines.add(markdownRow(['Series', 'Case', 'k', 'pass@k', 'pass^k']));
  lines.add(markdownRow([':--', ':--', '--:', '--:', '--:']));
  for (const item of series) {
    for (const { k, cases } of item.passK ?? []) {
      appendEstimateRows(lines, item.name, k, cases);
    }
  }
  lines.add('');
}

function appendEstimateRows(
  lines: ReportLines,
  series: string,
  k: number,
  cases: readonly PassKCase[],
): void {
  for (let index = 0; index < cases.length; index++) {
    if (lines.overflow) {
      lines.skip(cases.length - index);
      break;
    }
    const value = cases[index];
    if (!value) continue;
    const { caseId, passAtK, passHatK, reason, trials } = value;
    lines.add(
      markdownRow([
        series,
        caseId,
        String(k),
        passAtK === null
          ? `not computed: ${reason}`
          : `${percent(passAtK)} (1 case, ${trials} trials)`,
        passHatK === null
          ? `not computed: ${reason}`
          : `${percent(passHatK)} (1 case, ${trials} trials)`,
      ]),
    );
  }
}

/** Append blocks one line at a time; count lines that are already beyond the final cut. */
function appendBlocks(lines: ReportLines, blocks: Iterable<Block>): void {
  let first = true;
  for (const block of blocks) {
    if (!first) lines.add('');
    first = false;
    appendBlock(lines, block);
  }
  if (!first) lines.add('');
}

function appendBlock(lines: ReportLines, block: Block): void {
  if (lines.overflow) {
    lines.skip(blockLineCount(block));
    return;
  }
  if (block.type === 'table') {
    appendTableBlock(lines, block);
    return;
  }
  if (block.type === 'list' && block.items.length > 0) {
    for (const item of block.items) {
      if (lines.overflow) lines.skip(1);
      else lines.add(blockLines([{ type: 'list', items: [item] }])[0] ?? '');
    }
    return;
  }
  lines.add(blockLines([block])[0] ?? '');
}

function blockLineCount(block: Block): number {
  if (block.type === 'table') return 2 + block.rows.length;
  if (block.type === 'list') return Math.max(1, block.items.length);
  return 1;
}

function appendTableBlock(lines: ReportLines, block: Extract<Block, { type: 'table' }>): void {
  lines.add(markdownRow(block.header));
  lines.add(markdownRow(block.align.map((align) => (align === 'right' ? '--:' : ':--'))));
  const rows = block.rows[Symbol.iterator]();
  for (let index = 0; index < block.rows.length; index++) {
    if (lines.overflow) {
      lines.skip(block.rows.length - index);
      break;
    }
    const row = rows.next();
    if (row.done) break;
    lines.add(markdownRow(row.value));
  }
}

/** The lines that `writeMarkdown` writes for the blocks; a blank line ends each block. */
function blockLines(blocks: readonly Block[]): string[] {
  return blocks.length === 0 ? [] : writeMarkdown(blocks).split('\n');
}

/** The rows of an eval after its table, which the size limit can cut. */
function* detailBlocks(
  { warnings, usage, metrics, pairwise, flips, incomplete }: EvalRows,
  name: string | undefined,
): Iterable<Block> {
  if (name !== undefined) yield { type: 'heading', level: 3, text: `Details: ${name}` };
  yield { type: 'paragraph', text: { text: TREND_NOTE, mark: 'em' } };
  for (const text of warnings) yield { type: 'paragraph', text };
  if (usage) yield usage;
  if (metrics) yield metrics;
  if (pairwise) {
    yield { type: 'paragraph', text: `Pairwise verdicts. ${PAIRWISE_NOTE}` };
    yield pairwise;
  }
  if (typeof flips === 'string') {
    yield { type: 'paragraph', text: flips };
  } else {
    yield lead('Flips', ' since the previous completed run (outcome, passed / counted trials):');
    yield flips;
  }
  if (incomplete) {
    yield lead('Incomplete runs', ' (no RunCompleted event; not in the trend):');
    yield incomplete;
  }
}

/** A paragraph that starts with its subject in bold. */
function lead(subject: string, rest: string): Block {
  return { type: 'paragraph', text: [{ text: subject, mark: 'strong' }, rest] };
}

/** Give every eval a share without retaining table lines that cannot fit. */
function appendTables(output: ReportLines, summary: HistorySummary): void {
  const evals = summary.evals;
  const partOf = (evalSummary: EvalSummary): EvalPart => ({
    evalSummary,
    rows: evalRows(evalSummary, summary.mark, summary.k),
  });
  const available = Math.max(0, MARKDOWN_BYTES - output.bytes - 256);
  let total = 0;
  for (const item of evals) {
    total += tableSize(partOf(item), available);
    if (total > available) break;
  }
  if (total <= available) {
    for (const item of evals) for (const line of tableLines(partOf(item))) output.add(line);
    return;
  }
  let remaining = available;
  for (const [index, item] of evals.entries()) {
    const part = partOf(item);
    const share = Math.floor(remaining / (evals.length - index));
    remaining -= appendTableShare(output, part, share, tableSize(part, share) > share);
  }
}

function appendTableShare(
  output: ReportLines,
  part: EvalPart,
  share: number,
  needsNotice: boolean,
): number {
  const reserve = needsNotice ? 80 : 0;
  let used = 0;
  let selected = 0;
  let shortened = false;
  for (const original of tableLines(part)) {
    let line = original;
    if (selected === 0 && Buffer.byteLength(`${line}\n`, 'utf8') > share - 320) {
      line = `${bounded(line, Math.max(4, Math.min(1024, share - 320))).text}…`;
      shortened = true;
    }
    const size = Buffer.byteLength(line, 'utf8') + 1;
    if (used + size > share - reserve) break;
    output.add(line);
    selected++;
    used += size;
  }
  const totalLines = part.rows.latest.rows.length + 5;
  if (selected < totalLines) {
    const notice = `${totalLines - selected} table line(s) omitted; see source JSONL.`;
    output.add(notice);
    output.add('');
    used += Buffer.byteLength(notice, 'utf8') + 2;
  }
  if (shortened) {
    const notice = 'Part of the eval name omitted; see source JSONL.';
    output.add(notice);
    output.add('');
    used += Buffer.byteLength(notice, 'utf8') + 2;
  }
  return used;
}

function* tableLines({ evalSummary, rows }: EvalPart): Iterable<string> {
  yield `### ${escapeMarkdown(evalSummary.name)}`;
  yield '';
  yield markdownRow(rows.latest.header);
  yield markdownRow(rows.latest.align.map((align) => (align === 'right' ? '--:' : ':--')));
  for (const row of rows.latest.rows) yield markdownRow(row);
  yield '';
}

function tableSize(part: EvalPart, limit: number): number {
  let bytes = 0;
  for (const line of tableLines(part)) {
    bytes += Buffer.byteLength(line, 'utf8') + 1;
    if (bytes > limit) return limit + 1;
  }
  return bytes;
}

class ReportLines {
  readonly lines: string[] = [];
  bytes = 0;
  count = 0;
  overflow = false;
  private tail: string | undefined;

  add(line: string): void {
    this.count++;
    if (this.overflow) return;
    const previous = this.bytes;
    const size = Buffer.byteLength(line, 'utf8') + 1;
    this.bytes = Math.min(MARKDOWN_BYTES + 1, previous + size);
    const trimmed = line.trimEnd();
    if (trimmed && previous + Buffer.byteLength(trimmed, 'utf8') + 1 > MARKDOWN_BYTES)
      this.overflow = true;
    if (previous + size <= MARKDOWN_BYTES) this.lines.push(line);
    else if (!this.overflow && trimmed) this.tail = trimmed;
  }

  skip(count: number): void {
    this.count += count;
  }

  finish(): string {
    if (!this.overflow) {
      const all = this.tail === undefined ? this.lines : [...this.lines, this.tail];
      return `${all.join('\n').trimEnd()}\n`;
    }
    const kept: string[] = [];
    let bytes = 0;
    for (const line of this.lines) {
      const size = Buffer.byteLength(line, 'utf8') + 1;
      if (bytes + size > MARKDOWN_BYTES - 160) break;
      kept.push(line);
      bytes += size;
    }
    return `${kept.join('\n').trimEnd()}\n\n${this.count - kept.length} report line(s) omitted; see source JSONL.\n`;
  }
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
  const run = escapeMarkdown(firstCodePoints(runId, 300).text);
  const id = escapeMarkdown(firstCodePoints(caseId, 300).text);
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
