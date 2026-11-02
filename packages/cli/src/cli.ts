import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { parseArgs } from 'node:util';
import { errorMessage } from '@trialkit/core/util';
import { compareRuns } from './compare.js';
import { notComparedText, regressionText, renderComparison } from './compare-render.js';
import { evalText, plural } from './format.js';
import { readHistory, readTrials } from './history.js';
import { renderReport } from './report-render.js';
import { summarizeHistory } from './summary.js';
import type {
  CompareOptions,
  Comparison,
  History,
  HistoryRun,
  HistorySummary,
  SummaryOptions,
} from './types.js';
import { compareNames } from './util.js';
import { VERSION } from './version.js';

/** Where `main` writes. */
export interface Io {
  stdout(text: string): void;
  stderr(text: string): void;
}

type ReportFormat = 'html' | 'markdown' | 'json';
type CompareFormat = 'text' | 'markdown' | 'json';

interface ReportArgs {
  command: 'report';
  paths: string[];
  options: SummaryOptions;
  format: ReportFormat;
  /** A file, or `-` for stdout. */
  out: string;
}

interface CompareArgs {
  command: 'compare';
  base: string;
  head: string;
  options: CompareOptions;
  evalName: string | undefined;
  format: CompareFormat;
  /** A file, or `-` for stdout. */
  out: string;
  failOnRegression: boolean;
  allowMissingBase: boolean;
}

const REPORT_FORMATS: readonly string[] = ['html', 'markdown', 'json'] satisfies ReportFormat[];
const COMPARE_FORMATS: readonly string[] = ['text', 'markdown', 'json'] satisfies CompareFormat[];
const DEFAULT_HTML_FILE = 'trialkit-report.html';
const ISO_DATE = /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/;

export const USAGE = `Usage: trialkit <command> [options]
       trialkit --version

Commands:
  report <paths...>      Show how the results change over time.
  compare <base> <head>  Show what changed between two sets of results.

trialkit report <paths...> [options]

  Reads the JSON Lines files of eval runs (each file path, and the .jsonl files under each
  directory) and writes a report: per eval and series, the pass rate over time, histograms of case
  consistency and scores, the latest run, and the cases that changed outcome. In the HTML report,
  the start time of a run opens its cases and their trials.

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

  Exit codes: 0 the report is written; 1 there are no runs to report, or an error occurred.

trialkit compare <base> <head> [options]

  <base> and <head> are each a JSON Lines file or a directory of them. A series is the runs of one
  eval that have the same values of the --by labels. For each series that both sides have, it
  takes the latest completed run of each side and shows the cases that changed outcome, the change
  of the pass rates (overall and per tag) with 95% intervals, and what differs between the runs
  (dataset, trial policy, scorers, judges, labels). It compares a case only when both runs ran the
  same input: a case whose input hash differs is listed as input changed. It also lists what it
  could not compare: a series that only one side has, and two runs that have no case that passed
  or failed in both. When a side has several completed runs of a series and no run has a value for
  a --by label, nothing tells the runs apart, and the command stops with an error.

  --by <labels>          The labels whose values pair the runs, comma-separated. Default: model.
                         An empty value (--by=) pairs the latest completed run of each eval.
  --eval <name>          Compare only this eval.
  --format <format>      text (default), markdown or json.
  --out <file>           The output file, or - for stdout. Default: stdout.
  --fail-on-regression   Exit with code 1 when an eval regressed. The output says why. An eval
                         regressed when
                         - a case that --gate-flips covers changed from pass to fail or error,
                         - a case that passed or failed in base ended in error in head,
                         - a set check changed from pass to fail or error,
                         - the 95% interval of the change of the trial pass rate is below 0, or
                         - the head run stopped early.
                         Another case that changed from pass to fail is shown as flipped, and
                         does not fail the gate.
  --gate-flips <tags>    The cases with one of these tags regress when they change from pass to
                         fail or error. Comma-separated; repeat the option for more tags.
                         all: every case. none: no case. Default: regression.
  --no-gate-rate         A fall of the trial pass rate does not make an eval regress.
  --allow-missing-base   Exit with code 0, with a notice on stderr, when <base> does not exist or has
                         no run (of the --eval). For the first pull request, which has no history
                         yet. A <head> that has no run still fails.

  Exit codes: 0 the comparison is written, and with --fail-on-regression nothing regressed;
  1 a regression with --fail-on-regression, a side has no completed run, nothing was compared (no
  eval has a completed run on both sides with a case that passed or failed in both runs), a side
  has several runs that no --by label tells apart, or an error occurred. The output is written
  before a code 1 for a regression or for nothing compared.

Both commands: -h, --help shows this help. Exit code 2: the arguments are not valid.
trialkit --version prints the version and exits with code 0.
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
    if (args === 'version') {
      io.stdout(`${VERSION}\n`);
      return 0;
    }
    return await (args.command === 'report' ? report(args, io) : compare(args, io));
  } catch (error) {
    if (error instanceof UsageError || isParseArgsError(error)) {
      io.stderr(
        `trialkit: ${error.message}\n${argv.length === 0 ? `\n${USAGE}` : 'Run "trialkit --help" for usage.\n'}`,
      );
      return 2;
    }
    io.stderr(`trialkit: ${errorMessage(error)}\n`);
    return 1;
  }
}

/** The options that `parseArgs` reads, by their long names. */
interface Values {
  by?: string | undefined;
  mark?: string | undefined;
  eval?: string | undefined;
  since?: string | undefined;
  last?: string | undefined;
  format?: string | undefined;
  out?: string | undefined;
  'fail-on-regression'?: boolean | undefined;
  'gate-flips'?: string[] | undefined;
  'no-gate-rate'?: boolean | undefined;
  'allow-missing-base'?: boolean | undefined;
  help?: boolean | undefined;
  version?: boolean | undefined;
}

function parse(argv: readonly string[]): ReportArgs | CompareArgs | 'help' | 'version' {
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
      'fail-on-regression': { type: 'boolean' },
      'gate-flips': { type: 'string', multiple: true },
      'no-gate-rate': { type: 'boolean' },
      'allow-missing-base': { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
      version: { type: 'boolean' },
    },
  });
  if (values.help) return 'help';
  if (values.version) return 'version';
  const [command, ...paths] = positionals;
  if (command === undefined) throw new UsageError('missing command');
  if (command === 'report') return parseReport(values, paths);
  if (command === 'compare') return parseCompare(values, paths);
  throw new UsageError(`unknown command "${command}"`);
}

function parseReport(values: Values, paths: string[]): ReportArgs {
  rejectOptions('report', 'compare', values, [
    'fail-on-regression',
    'gate-flips',
    'no-gate-rate',
    'allow-missing-base',
  ]);
  if (paths.length === 0) throw new UsageError('report needs at least one path');
  const format = values.format ?? 'html';
  if (!REPORT_FORMATS.includes(format)) {
    throw new UsageError(`--format must be html, markdown or json, got "${format}"`);
  }
  return {
    command: 'report',
    paths,
    format: format as ReportFormat,
    out: values.out ?? (format === 'html' ? DEFAULT_HTML_FILE : '-'),
    options: {
      ...byOption(values),
      ...(values.mark !== undefined && { mark: [...new Set(splitList(values.mark))] }),
      ...(values.eval !== undefined && { evalName: values.eval }),
      ...(values.since !== undefined && { since: parseSince(values.since) }),
      ...(values.last !== undefined && { last: parseLast(values.last) }),
    },
  };
}

function parseCompare(values: Values, paths: string[]): CompareArgs {
  rejectOptions('compare', 'report', values, ['mark', 'since', 'last']);
  const [base, head, ...extra] = paths;
  if (base === undefined || head === undefined || extra.length > 0) {
    throw new UsageError('compare needs two paths: a base and a head');
  }
  const format = values.format ?? 'text';
  if (!COMPARE_FORMATS.includes(format)) {
    throw new UsageError(`--format must be text, markdown or json, got "${format}"`);
  }
  return {
    command: 'compare',
    base,
    head,
    options: { ...byOption(values), ...gateOptions(values) },
    evalName: values.eval,
    format: format as CompareFormat,
    out: values.out ?? '-',
    failOnRegression: values['fail-on-regression'] === true,
    allowMissingBase: values['allow-missing-base'] === true,
  };
}

/** An option of the other command does nothing here, so it is a mistake. */
function rejectOptions(
  command: string,
  owner: string,
  values: Values,
  names: readonly (keyof Values)[],
): void {
  const name = names.find((option) => values[option] !== undefined);
  if (name) throw new UsageError(`--${name} is an option of ${owner}, not of ${command}`);
}

/** The labels of `--by`, comma-separated. A label that is listed twice counts once. */
function byOption({ by }: Values): { by?: string[] } {
  return by === undefined ? {} : { by: [...new Set(splitList(by))] };
}

/** The options of the regression rule: `--gate-flips`, which can repeat, and `--no-gate-rate`. */
function gateOptions(values: Values): Pick<CompareOptions, 'gateFlips' | 'gateRate'> {
  const flips = values['gate-flips'];
  return {
    ...(flips !== undefined && { gateFlips: gateFlipsOption(flips) }),
    ...(values['no-gate-rate'] === true && { gateRate: false }),
  };
}

/**
 * The tags of `--gate-flips`, or `all` or `none`, which stand alone. Each option holds a list of
 * tags, comma-separated as in `--by`, and the option can repeat. A tag that is listed twice counts
 * once.
 */
function gateFlipsOption(given: readonly string[]): 'all' | 'none' | string[] {
  const tags = [...new Set(given.flatMap(listedTags))];
  const keyword = tags.find((tag) => tag === 'all' || tag === 'none');
  if (keyword === undefined) return tags;
  if (tags.length > 1) {
    const shown = tags.map((tag) => `"${tag}"`).join(', ');
    throw new UsageError(
      `--gate-flips "${keyword}" cannot be combined with other values, got ${shown}`,
    );
  }
  return keyword === 'all' ? 'all' : 'none';
}

/** The tags of one `--gate-flips`, comma-separated. The value needs at least one. */
function listedTags(value: string): string[] {
  const tags = splitList(value);
  if (tags.length === 0) {
    throw new UsageError(`--gate-flips needs a tag, "all" or "none", got "${value}"`);
  }
  return tags;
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
  await writeOutput(out, await reportText(summary, format), io);
  return 0;
}

/** The report in its format. The HTML page gets the trials of its runs, which it lists per run. */
async function reportText(summary: HistorySummary, format: ReportFormat): Promise<string> {
  if (format === 'json') return toJson(summary);
  if (format === 'markdown') return renderReport(summary, 'markdown');
  return renderReport(summary, 'html', await readTrials(summary));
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

function toJson(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

async function compare(args: CompareArgs, io: Io): Promise<number> {
  const { base, head, options, format, out, failOnRegression } = args;
  const { baseRuns, headRuns, problems, noBase } = await readSides(args, io);
  if (problems.length > 0) {
    for (const problem of problems) io.stderr(`trialkit: ${problem}\n`);
    return 1;
  }
  if (noBase !== undefined) {
    io.stderr(
      `trialkit: notice: ${noBase}. Nothing was compared, and --allow-missing-base lets the command exit with code 0.\n`,
    );
  }
  const comparison = compareRuns(baseRuns, headRuns, options);
  warnAboutGateTags(options, [...baseRuns, ...headRuns], io);
  const text = format === 'json' ? toJson(comparison) : renderComparison(comparison, format);
  await writeOutput(out, text, io);
  if (comparison.evals.length === 0 && noBase === undefined) {
    const lines = comparison.notCompared.map((series) => `- ${notComparedText(series)}\n`);
    io.stderr(
      `trialkit: nothing was compared: no eval has a completed run in both ${base} and ${head} with a case that passed or failed in both runs:\n${lines.join('')}`,
    );
    return 1;
  }
  if (failOnRegression && comparison.regressed) {
    io.stderr(regressionMessage(comparison));
    return 1;
  }
  return 0;
}

/** What `compare` reads from the two paths. */
interface Sides {
  /** The runs of the base, of the `--eval` only when it is set. */
  baseRuns: readonly HistoryRun[];
  headRuns: readonly HistoryRun[];
  /** Why the command cannot go on: a side has no completed run. */
  problems: string[];
  /** Set when `--allow-missing-base` lets the command go on without a base: why the base has no run. */
  noBase: string | undefined;
}

const NO_HISTORY: History = { runs: [], warnings: [] };

/**
 * Reads the runs of both sides, with the warnings of the files on stderr. Throws a `UsageError` for
 * a path that does not exist, except for a base that `--allow-missing-base` allows to be missing.
 */
async function readSides(
  { base, head, evalName, allowMissingBase }: CompareArgs,
  io: Io,
): Promise<Sides> {
  const baseExists = existsSync(base);
  if (!(baseExists || allowMissingBase)) throw new UsageError(`${base}: no such file or directory`);
  if (!existsSync(head)) throw new UsageError(`${head}: no such file or directory`);
  const [baseHistory, headHistory] = await Promise.all([
    baseExists ? readHistory([base]) : NO_HISTORY,
    readHistory([head]),
  ]);
  for (const { warnings } of [baseHistory, headHistory]) {
    for (const warning of warnings) io.stderr(`trialkit: warning: ${warning}\n`);
  }
  const select = (runs: readonly HistoryRun[]) =>
    evalName === undefined ? runs : runs.filter((run) => run.evalName === evalName);
  const baseRuns = select(baseHistory.runs);
  const headRuns = select(headHistory.runs);
  const baseLack = baseExists
    ? noCompletedRun(base, baseHistory.runs, baseRuns, evalName)
    : { text: `${base}: no such file or directory`, noRuns: true };
  const headLack = noCompletedRun(head, headHistory.runs, headRuns, evalName);
  // A base without a run is the first run of a history: `--allow-missing-base` lets it be.
  const noBase = allowMissingBase && baseLack?.noRuns ? baseLack.text : undefined;
  const lacks = [noBase === undefined ? baseLack : undefined, headLack];
  return {
    baseRuns,
    headRuns,
    problems: lacks.filter((lack) => lack !== undefined).map(({ text }) => text),
    noBase,
  };
}

/** `trialkit: regression in 2 evals:`, and a line for each of them with its reasons. */
function regressionMessage({ evals, gate }: Comparison): string {
  const regressed = evals.filter(({ regression }) => regression);
  const lines = regressed.map(
    (comparison) =>
      `- ${evalText(comparison.name, comparison.key)}: ${regressionText(comparison, gate)}\n`,
  );
  return `trialkit: regression in ${plural(regressed.length, 'eval')}:\n${lines.join('')}`;
}

/**
 * A tag of `--gate-flips` that no case has would leave the gate open without a sign, for example
 * after a typo. The default tag gets no warning: a dataset need not use it.
 */
function warnAboutGateTags(
  { gateFlips }: CompareOptions,
  runs: readonly HistoryRun[],
  io: Io,
): void {
  if (typeof gateFlips !== 'object') return;
  const known = new Set(runs.flatMap((run) => run.cases.flatMap((record) => record.tags)));
  for (const tag of gateFlips.filter((candidate) => !known.has(candidate))) {
    io.stderr(
      `trialkit: warning: --gate-flips "${tag}": no case in the base or head results has this tag\n`,
    );
  }
}

/** Why a side has nothing to compare. `noRuns`: it has no run, or no run of the eval. */
interface Lack {
  text: string;
  noRuns: boolean;
}

/** Why a side has nothing to compare: no run, no run of the eval, or no completed run. */
function noCompletedRun(
  path: string,
  all: readonly HistoryRun[],
  selected: readonly HistoryRun[],
  evalName: string | undefined,
): Lack | undefined {
  if (selected.some((run) => run.completed)) return undefined;
  if (all.length === 0) return { text: `no runs in ${path}`, noRuns: true };
  if (evalName !== undefined && selected.length === 0) {
    const evals = [...new Set(all.map((run) => run.evalName))].sort(compareNames);
    const text = `no runs of eval "${evalName}" in ${path}; the evals are: ${evals.join(', ')}`;
    return { text, noRuns: true };
  }
  return { text: `no completed run in ${path}`, noRuns: false };
}

async function writeOutput(out: string, text: string, io: Io): Promise<void> {
  if (out === '-') {
    io.stdout(text);
    return;
  }
  await mkdir(dirname(out), { recursive: true });
  await writeFile(out, text);
  io.stderr(`trialkit: wrote ${out}\n`);
}

/** The errors that `parseArgs` throws for unknown options and missing values. */
function isParseArgsError(error: unknown): error is Error {
  return (
    error instanceof TypeError &&
    String((error as NodeJS.ErrnoException).code).startsWith('ERR_PARSE_ARGS_')
  );
}
