import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { parseArgs } from 'node:util';
import { readHistory } from './history.js';
import { renderHtml } from './html.js';
import { renderMarkdown } from './markdown.js';
import { summarizeHistory } from './summary.js';
import type { HistoryRun, HistorySummary, SummaryOptions } from './types.js';

/** Where `main` writes. */
export interface Io {
  stdout(text: string): void;
  stderr(text: string): void;
}

type Format = 'html' | 'markdown' | 'json';

interface ReportArgs {
  paths: string[];
  options: SummaryOptions;
  format: Format;
  /** A file, or `-` for stdout. */
  out: string;
}

const FORMATS: readonly string[] = ['html', 'markdown', 'json'] satisfies Format[];
const DEFAULT_HTML_FILE = 'trialkit-report.html';
const ISO_DATE = /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/;

export const USAGE = `Usage: trialkit report <paths...> [options]

Reads the JSON Lines files of eval runs (each file path, and the .jsonl files under each
directory) and writes a report: per eval and series, the pass rate over time, histograms of case
consistency and scores, the latest run, and the cases that changed outcome.

Options:
  --by <labels>      The labels whose values make a series, comma-separated. Default: model,prompt.
                     An empty value (--by=) gives one series per eval.
  --mark <labels>    The labels whose changes inside a series are marked, comma-separated.
                     Default: prompt, when --by does not contain prompt. --mark= marks nothing.
  --eval <name>      Report only this eval.
  --since <date>     Use only the runs that started at or after this ISO 8601 date or time.
  --last <n>         Per series, use only the latest n runs.
  --format <format>  html (default), markdown or json.
  --out <file>       The output file, or - for stdout.
                     Default: ${DEFAULT_HTML_FILE} for html, stdout for markdown and json.
  -h, --help         Show this help.

Exit codes: 0 the report is written; 1 there are no runs to report, or an error occurred;
2 the arguments are not valid.
`;

/** An argument problem: exit code 2. */
class UsageError extends Error {}

const processIo: Io = {
  stdout: (text) => {
    process.stdout.write(text);
  },
  stderr: (text) => {
    process.stderr.write(text);
  },
};

/** Runs the command line with the arguments after the program name. Returns the exit code. */
export async function main(argv: readonly string[], io: Io = processIo): Promise<number> {
  try {
    const args = parse(argv);
    if (args === 'help') {
      io.stdout(USAGE);
      return 0;
    }
    return await report(args, io);
  } catch (error) {
    if (error instanceof UsageError || isParseArgsError(error)) {
      io.stderr(
        `trialkit: ${error.message}\n${argv.length === 0 ? `\n${USAGE}` : 'Run "trialkit --help" for usage.\n'}`,
      );
      return 2;
    }
    io.stderr(`trialkit: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

function parse(argv: readonly string[]): ReportArgs | 'help' {
  const { values, positionals } = parseArgs({
    args: [...argv],
    allowPositionals: true,
    strict: true,
    options: {
      by: { type: 'string' },
      mark: { type: 'string' },
      eval: { type: 'string' },
      since: { type: 'string' },
      last: { type: 'string' },
      format: { type: 'string' },
      out: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) return 'help';
  const [command, ...paths] = positionals;
  if (command === undefined) throw new UsageError('missing command');
  if (command !== 'report') throw new UsageError(`unknown command "${command}"`);
  if (paths.length === 0) throw new UsageError('report needs at least one path');
  const format = values.format ?? 'html';
  if (!FORMATS.includes(format)) {
    throw new UsageError(`--format must be html, markdown or json, got "${format}"`);
  }
  return {
    paths,
    format: format as Format,
    out: values.out ?? (format === 'html' ? DEFAULT_HTML_FILE : '-'),
    options: {
      ...(values.by !== undefined && { by: [...new Set(splitList(values.by))] }),
      ...(values.mark !== undefined && { mark: [...new Set(splitList(values.mark))] }),
      ...(values.eval !== undefined && { evalName: values.eval }),
      ...(values.since !== undefined && { since: parseSince(values.since) }),
      ...(values.last !== undefined && { last: parseLast(values.last) }),
    },
  };
}

function splitList(text: string): string[] {
  return text
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item !== '');
}

function parseSince(text: string): Date {
  const date = new Date(text);
  if (!ISO_DATE.test(text) || Number.isNaN(date.getTime())) {
    throw new UsageError(`--since must be an ISO 8601 date or date-time, got "${text}"`);
  }
  return date;
}

function parseLast(text: string): number {
  const last = Number(text);
  if (!/^\d+$/.test(text) || !Number.isSafeInteger(last) || last < 1) {
    throw new UsageError(`--last must be an integer >= 1, got "${text}"`);
  }
  return last;
}

async function report({ paths, options, format, out }: ReportArgs, io: Io): Promise<number> {
  for (const path of paths) {
    if (!existsSync(path)) throw new UsageError(`${path}: no such file or directory`);
  }
  const { runs, warnings } = await readHistory(paths);
  for (const warning of warnings) io.stderr(`trialkit: warning: ${warning}\n`);
  const summary = summarizeHistory(runs, options);
  if (summary.evals.length === 0) {
    io.stderr(`trialkit: ${nothingToReport(runs, paths, options)}\n`);
    return 1;
  }
  const text = render(summary, format);
  if (out === '-') {
    io.stdout(text);
    return 0;
  }
  await mkdir(dirname(out), { recursive: true });
  await writeFile(out, text);
  io.stderr(`trialkit: wrote ${out}\n`);
  return 0;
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

function render(summary: HistorySummary, format: Format): string {
  if (format === 'html') return renderHtml(summary);
  if (format === 'markdown') return renderMarkdown(summary);
  return `${JSON.stringify(summary, null, 2)}\n`;
}

/** The errors that `parseArgs` throws for unknown options and missing values. */
function isParseArgsError(error: unknown): error is Error {
  return (
    error instanceof TypeError &&
    String((error as NodeJS.ErrnoException).code).startsWith('ERR_PARSE_ARGS_')
  );
}
