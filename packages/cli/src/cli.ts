import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { errorMessage } from '@trialkit/core/util';
import { compareRuns } from './compare.js';
import { idsText, notComparedText, regressionText, renderComparison } from './compare-render.js';
import { CONFIG, type ConfigSelector, configPath, fieldMatch, matchesConfig } from './config.js';
import { evalText, plural } from './format.js';
import { failsCostLimit } from './gate.js';
import { readHistory, readTrials } from './history.js';
import { renderReport } from './report-render.js';
import { groupSeries } from './series.js';
import { summarizeHistory } from './summary.js';
import type {
  CompareOptions,
  Comparison,
  History,
  HistoryRun,
  HistorySummary,
  SummaryOptions,
} from './types.js';
import { numberText } from './usage.js';
import { byStartTime, compareNames, SEPARATOR } from './util.js';
import { hashValue, showApart } from './value.js';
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
  /** The runs that `--base-config` and `--head-config` keep on each side. */
  baseConfig: ConfigSelector[];
  headConfig: ConfigSelector[];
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
  the start time of a run opens its config, its cases and their trials. HTML and Markdown show
  recorded spans and logs within each trial, when present.

  --by <names>       The labels whose values make a series, comma-separated. Default: model,prompt.
                     config is the config hash of a run, and config.<path> a field of the config,
                     for example config.model. An empty value (--by=) gives one series per eval.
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
  eval that have the same values of the --by names. For each series that both sides have, it
  takes the latest completed run of each side and shows the cases that changed outcome, the change
  of the pass rates (overall and per tag) with 95% intervals, and what differs between the runs
  (dataset, trial policy, scorers, judges, config, labels). A config that differs is shown, and it
  does not make the runs not comparable: it is what you compare. It compares a case only when both
  runs ran the same input: a case whose input hash differs is listed as input changed. It also
  lists what it could not compare: a series that only one side has, and two runs that have no case
  that passed or failed in both. When a side has several completed runs of a series and no run has
  a value for a --by name, nothing tells the runs apart, and the command stops with an error.

  --by <names>           The labels whose values pair the runs, comma-separated. Default: model.
                         config is the config hash of a run, and config.<path> a field of the
                         config, for example config.model. An empty value (--by=) pairs the
                         latest completed run of each eval.
  --base-config <match>  Use only the runs of <base> (--base-config) or of <head> (--head-config)
  --head-config <match>  whose config matches: a config hash (sha256: and its first digits, as a
                         report shows it) or <field>=<value>, for example model=gpt-5.2 or
                         responseSchema.title=Ticket. A <value> that is JSON means that JSON
                         value, and any other <value> is a string: x=1 is the number 1, x="1" is
                         the string 1, x=null is null, x=low is the string low. A long text is
                         chosen by its short hash, as a report shows it (x=sha256:8ed18d338ee2…).
                         Repeat an option to require several matches. To compare two configs of
                         one history, give the history as <base> and <head>. With either option,
                         --by ignores config: the two sides differ in config on purpose.
  --eval <name>          Compare only this eval.
  --format <format>      text (default), markdown or json.
  --out <file>           The output file, or - for stdout. Default: stdout.
  --fail-on-regression   Exit with code 1 when an eval regressed. The output says why. An eval
                         regressed when
                         - a case that --gate-flips covers changed from pass to fail or error,
                         - a gated case that passed or failed in base is absent in head,
                         - a case that passed or failed in base ended in error in head,
                         - a set check changed from pass to fail or error,
                         - the 95% interval of the change of the trial pass rate is below 0, or
                         - the head run stopped early or has fewer results than its dataset size.
                         Another case that changed from pass to fail is shown as flipped, and
                         does not fail the gate.
  --gate-flips <tags>    The cases with one of these tags regress when they change from pass to
                         fail or error, or are removed. Comma-separated; repeat for more tags.
                         all: every case. none: no case. Default: regression.
  --no-gate-rate         A fall of the trial pass rate does not make an eval regress.
  --max-cost <usd>       Fail when the head cost exceeds this amount, or a head trial's cost is
                         unknown. A finite number >= 0. Default: no cost gate.
  --allow-missing-base   Exit with code 0, with a notice on stderr, when <base> does not exist or has
                         no run (of the --eval). For the first pull request, which has no history
                         yet. A <head> that has no run still fails.

  Exit codes: 0 the comparison is written, and with --fail-on-regression nothing regressed;
  1 a regression with --fail-on-regression, a side has no completed run (of the --eval and the
  config options), nothing was compared (no eval has a completed run on both sides with a case
  that passed or failed in both runs), a side has several runs that no --by name tells apart, or
  an error occurred. The output is written before a code 1 for a regression or for nothing
  compared.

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
  'max-cost'?: string | undefined;
  'allow-missing-base'?: boolean | undefined;
  'base-config'?: string[] | undefined;
  'head-config'?: string[] | undefined;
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
      'max-cost': { type: 'string' },
      'allow-missing-base': { type: 'boolean' },
      'base-config': { type: 'string', multiple: true },
      'head-config': { type: 'string', multiple: true },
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
    'max-cost',
    'allow-missing-base',
    'base-config',
    'head-config',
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
  const baseConfig = configSelectors('--base-config', values['base-config']);
  const headConfig = configSelectors('--head-config', values['head-config']);
  // The two sides differ in config on purpose, so the hash of the whole config cannot pair runs.
  const configChosen = baseConfig.length + headConfig.length > 0;
  return {
    command: 'compare',
    base,
    head,
    options: { ...byOption(values, configChosen ? [CONFIG] : []), ...gateOptions(values) },
    baseConfig,
    headConfig,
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

/**
 * The names of `--by`, comma-separated: labels, `config` and `config.<path>`. A name that is
 * listed twice counts once. `leftOut` names are dropped.
 */
function byOption({ by }: Values, leftOut: readonly string[] = []): { by?: string[] } {
  if (by === undefined) return {};
  const names = [...new Set(splitList(by))];
  for (const name of names) {
    if (configPath(name)?.includes('')) {
      throw new UsageError(
        `--by "${name}" needs a field name after "config.", for example config.model`,
      );
    }
  }
  return { by: names.filter((name) => !leftOut.includes(name)) };
}

/** `sha256:` and at least one hex digit: a config hash, or the start of one. */
const HASH_START = /^sha256:[0-9a-f]+$/;

/** The selectors of `--base-config` or `--head-config`: each option that was given, in order. */
function configSelectors(flag: string, given: readonly string[] | undefined): ConfigSelector[] {
  return (given ?? []).map((text) => configSelector(flag, text));
}

/**
 * A config hash, `sha256:` and its first hex digits, or `<field>=<value>`. The field is a path of
 * keys, joined by `.`. A report shows a short hash with a `…` at its end, so the `…` may be there.
 * The value is JSON when it is JSON, and a string when it is not (see `fieldMatch`).
 */
function configSelector(flag: string, text: string): ConfigSelector {
  const label = `${flag} ${text}`;
  const prefix = text.endsWith('…') ? text.slice(0, -1) : text;
  if (HASH_START.test(prefix)) return { kind: 'hash', label, prefix };
  const at = text.indexOf('=');
  const path = at > 0 ? text.slice(0, at).split('.') : [];
  if (path.length === 0 || path.includes('')) {
    throw new UsageError(
      `${flag} must be a config hash (sha256: and its first digits) or <field>=<value>, got "${text}". A <value> that is JSON means that JSON value (x=1 is the number 1, x="1" the string 1); any other <value> is a string (x=low).`,
    );
  }
  try {
    return { kind: 'field', label, path, match: fieldMatch(text.slice(at + 1)) };
  } catch (error) {
    throw new UsageError(
      `${label}: the value is JSON that no config can hold (${errorMessage(error)})`,
    );
  }
}

/** The options of the regression rule: `--gate-flips`, which can repeat, and `--no-gate-rate`. */
function gateOptions(values: Values): Pick<CompareOptions, 'gateFlips' | 'gateRate' | 'maxCost'> {
  const flips = values['gate-flips'];
  const text = values['max-cost'];
  const maxCost = text === undefined ? undefined : Number(text);
  if (
    text !== undefined &&
    (text.trim() === '' || maxCost === undefined || !Number.isFinite(maxCost) || maxCost < 0)
  )
    throw new UsageError(`--max-cost must be finite and >= 0, got ${JSON.stringify(text)}`);
  return {
    ...(flips !== undefined && { gateFlips: gateFlipsOption(flips) }),
    ...(values['no-gate-rate'] === true && { gateRate: false }),
    ...(maxCost !== undefined && { maxCost }),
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
  if (!ISO_DATE.test(text) || Number.isNaN(date.getTime()) || rollsOver(text)) {
    throw new UsageError(`--since must be an ISO 8601 date or date-time, got "${text}"`);
  }
  return date;
}

/** True when the month has no such day. V8 reads `2026-02-30` as March 2 and does not refuse it. */
function rollsOver(text: string): boolean {
  const day = text.slice(0, 10);
  return new Date(`${day}T00:00:00Z`).toISOString().slice(0, 10) !== day;
}

function parseLast(text: string): number {
  const last = Number(text);
  if (/^\d+$/.test(text) && Number.isSafeInteger(last) && last >= 1) return last;
  throw new UsageError(`--last must be an integer >= 1, got "${text}"`);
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
  await writeOutput(out, await reportText(summary, format, io), io);
  return 0;
}

/** The report in its format. The HTML and Markdown pages read the trials of their runs. */
async function reportText(summary: HistorySummary, format: ReportFormat, io: Io): Promise<string> {
  if (format === 'json') return toJson(summary);
  const trials = await readTrials(summary, (warning) =>
    io.stderr(`trialkit: warning: ${warning}\n`),
  );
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
      `trialkit: notice: ${noBase}. Nothing was compared, and --allow-missing-base ${options.maxCost === undefined ? 'lets the command exit with code 0' : 'permits the missing base; the cost gate still applies'}.\n`,
    );
  }
  const comparison = compareRuns(baseRuns, headRuns, options);
  warnAboutGateTags(options, [...baseRuns, ...headRuns], io);
  const text = format === 'json' ? toJson(comparison) : renderComparison(comparison, format);
  await writeOutput(out, text, io);
  const costProblems = headCostProblems(headRuns, options);
  if (costProblems.length > 0) return reportCostProblems(costProblems, comparison, io);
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

function reportCostProblems(problems: readonly string[], comparison: Comparison, io: Io): number {
  if (comparison.regressed) io.stderr(regressionMessage(comparison));
  for (const problem of problems) io.stderr(`trialkit: ${problem}\n`);
  return 1;
}

/** A cost limit also applies to head-only series and to the first run without a base. */
function headCostProblems(runs: readonly HistoryRun[], options: CompareOptions): string[] {
  const limit = options.maxCost;
  if (limit === undefined) return [];
  const evals = new Map<string, HistoryRun[]>();
  for (const run of runs) {
    const candidates = evals.get(run.evalName);
    if (candidates) candidates.push(run);
    else evals.set(run.evalName, [run]);
  }
  return [...evals]
    .sort(([a], [b]) => compareNames(a, b))
    .flatMap(([name, candidates]) =>
      groupSeries(candidates, (run) => run, options.by ?? ['model'])
        .sort((a, b) => compareNames(a.key.join(SEPARATOR), b.key.join(SEPARATOR)))
        .flatMap(({ key, items }) => {
          const run = items.sort(byStartTime).findLast((candidate) => candidate.completed);
          if (!run) return [`${evalText(name, key)}: head cost is unknown (no completed run)`];
          if (!failsCostLimit(run.cost, limit)) return [];
          if (run.cost == null)
            return [`${evalText(name, key)}: head cost is unknown (run ${run.runId})`];
          return [
            `${evalText(name, key)}: head cost ${numberText(run.cost)} USD exceeds ${numberText(limit)} USD`,
          ];
        }),
    );
}

/** What `compare` reads from the two paths. */
interface Sides {
  /** The runs of the base that `--eval` and `--base-config` keep. */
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
 * a path that does not exist, except for a base that `--allow-missing-base` allows to be missing,
 * and for a config hash that starts the hashes of several configs.
 */
async function readSides(
  { base, head, evalName, allowMissingBase, baseConfig, headConfig }: CompareArgs,
  io: Io,
): Promise<Sides> {
  const baseExists = existsSync(base);
  if (!(baseExists || allowMissingBase)) throw new UsageError(`${base}: no such file or directory`);
  if (!existsSync(head)) throw new UsageError(`${head}: no such file or directory`);
  const baseRead = baseExists ? readHistory([base]) : NO_HISTORY;
  // To compare two configs of one history, the history is both paths: read it once, warn once.
  const headRead = resolve(base) === resolve(head) ? baseRead : readHistory([head]);
  const [baseHistory, headHistory] = await Promise.all([baseRead, headRead]);
  for (const { warnings } of new Set([baseHistory, headHistory])) {
    for (const warning of warnings) io.stderr(`trialkit: warning: ${warning}\n`);
  }
  const baseRuns = selectRuns(baseHistory.runs, evalName, baseConfig);
  const headRuns = selectRuns(headHistory.runs, evalName, headConfig);
  rejectAmbiguousHashes(base, baseRuns.selected, baseConfig);
  rejectAmbiguousHashes(head, headRuns.selected, headConfig);
  const baseLack = baseExists
    ? noCompletedRun(base, baseRuns, evalName, baseConfig)
    : { text: `${base}: no such file or directory`, noRuns: true };
  const headLack = noCompletedRun(head, headRuns, evalName, headConfig);
  // A base without a run is the first run of a history: `--allow-missing-base` lets it be.
  const noBase = allowMissingBase && baseLack?.noRuns ? baseLack.text : undefined;
  const lacks = [noBase === undefined ? baseLack : undefined, headLack];
  return {
    baseRuns: baseRuns.selected,
    headRuns: headRuns.selected,
    problems: lacks.filter((lack) => lack !== undefined).map(({ text }) => text),
    noBase,
  };
}

/** The runs of one side, and the runs that `--eval` and the config options keep. */
interface Selection {
  all: readonly HistoryRun[];
  /** The runs of the eval of `--eval`; all runs without the option. */
  ofEval: readonly HistoryRun[];
  /** The runs of the eval that have every config that the options name. */
  selected: readonly HistoryRun[];
}

function selectRuns(
  all: readonly HistoryRun[],
  evalName: string | undefined,
  configs: readonly ConfigSelector[],
): Selection {
  const ofEval = evalName === undefined ? all : all.filter((run) => run.evalName === evalName);
  const selected = ofEval.filter((run) => configs.every((config) => matchesConfig(run, config)));
  return { all, ofEval, selected };
}

/** A hash that starts the hashes of several configs names none of them. */
function rejectAmbiguousHashes(
  path: string,
  runs: readonly HistoryRun[],
  configs: readonly ConfigSelector[],
): void {
  const named = configs.find((config) => config.kind === 'hash');
  const hashes = new Set(runs.flatMap(({ configHash }) => (configHash ? [configHash] : [])));
  if (named && hashes.size > 1) {
    const shown = showApart([...hashes].map(hashValue)).join(', ');
    throw new UsageError(
      `${named.label} matches ${plural(hashes.size, 'config')} in ${path}: ${shown}. Give more digits.`,
    );
  }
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

/** Why a side has nothing to compare: no run, no run of the eval, no run of the config, or no completed run. */
function noCompletedRun(
  path: string,
  { all, ofEval, selected }: Selection,
  evalName: string | undefined,
  configs: readonly ConfigSelector[],
): Lack | undefined {
  if (selected.some((run) => run.completed)) return undefined;
  if (all.length === 0) return { text: `no runs in ${path}`, noRuns: true };
  if (evalName !== undefined && ofEval.length === 0) {
    const evals = [...new Set(all.map((run) => run.evalName))].sort(compareNames);
    const text = `no runs of eval "${evalName}" in ${path}; the evals are: ${evals.join(', ')}`;
    return { text, noRuns: true };
  }
  if (selected.length === 0) {
    return { text: noConfigText(path, ofEval, evalName, configs), noRuns: false };
  }
  return { text: `no completed run in ${path}`, noRuns: false };
}

/**
 * `no run of eval "classify" in results matches --base-config model=gpt-5.2; the config hashes are:
 * sha256:0123456789ab…, sha256:9f3c11aa22bb…`
 */
function noConfigText(
  path: string,
  runs: readonly HistoryRun[],
  evalName: string | undefined,
  configs: readonly ConfigSelector[],
): string {
  const hashes = new Set(
    runs.flatMap(({ configHash }) => (configHash === undefined ? [] : [configHash])),
  );
  const known =
    hashes.size === 0
      ? 'no run has a config'
      : `the config hashes are: ${idsText(showApart([...hashes].map(hashValue)))}`;
  const ofEval = evalName === undefined ? '' : ` of eval "${evalName}"`;
  return `no run${ofEval} in ${path} matches ${configs.map(({ label }) => label).join(' ')}; ${known}`;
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
