import { parseArgs } from 'node:util';
import { parseTime } from '@trialkit/core/internal';
import { errorMessage } from '@trialkit/core/util';
import {
  type ConfigSelector,
  configPath,
  configSelectors as parseConfigSelectors,
} from '../model/config.js';
import type { CompareOptions, SummaryOptions } from '../model/types.js';

export type ReportFormat = 'html' | 'markdown' | 'json';
type TagsFormat = 'text' | 'markdown' | 'json';
type CompareFormat = 'text' | 'markdown' | 'json';

interface ReportBase {
  command: 'report';
  paths: string[];
  options: SummaryOptions;
  /** A file, or `-` for stdout. */
  out: string;
  open: boolean;
}

/** The history report, or with `tags` the table of the cases of each tag that starts with it. */
export type ReportArgs =
  | (ReportBase & { tags?: undefined; format: ReportFormat })
  | (ReportBase & { tags: string; format: TagsFormat });

export interface WhyArgs {
  command: 'why';
  caseId: string;
  paths: string[];
  evalName: string | undefined;
  runId: string | undefined;
  format: 'text' | 'json';
}

export interface CompareArgs {
  command: 'compare';
  base: string;
  head: string;
  options: Omit<CompareOptions, 'baseConfig' | 'headConfig'>;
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
const TAGS_FORMATS: readonly string[] = ['text', 'markdown', 'json'] satisfies TagsFormat[];
const COMPARE_FORMATS: readonly string[] = ['text', 'markdown', 'json'] satisfies CompareFormat[];
const DEFAULT_HTML_FILE = 'trialkit-report.html';

export const USAGE = `Usage: trialkit <command> [options]
       trialkit --version

Commands:
  init                   Create an eval, scripts and a pull-request workflow.
  doctor                 Check the setup and say what to fix.
  cases from-traces      Draft cases from trace exports.
  cases generate         Draft cases from source documents with a model.
  report <paths...>      Show how the results change over time.
  why <case> [paths...]  Explain the latest result of one case.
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
  --since <date>     Use only the runs that started at or after this ISO 8601 date (UTC) or
                     date-time with Z or an offset, as 2026-11-01T10:00:00Z.
  --last <n>         Per series, use only the latest n runs.
  --k <list>         Comma-separated positive integers for pass@k and pass^k.
  --format <format>  html (default), markdown or json.
  --out <file>       The output file, or - for stdout.
                     Default: ${DEFAULT_HTML_FILE} for html, stdout for markdown and json.
  --open             Open the HTML file after writing it.
  --tags <prefix>    Instead of the history, show for each series its latest completed run, by tag:
                     for each tag that starts with the prefix, the cases, the decided cases (pass or
                     fail), the errors, and the pass rate, fail rate and trial fail rate with 95%
                     intervals. For tags such as rt: (the fail rate is the attack success rate).
                     --format is text (default), markdown or json. --mark, --k and --open are
                     refused with --tags (exit code 2).

  Exit codes: 0 the report is written; 1 there are no runs to report, or an error occurred.

trialkit why <case> [paths...] [options]

  Show the recorded case outcome, verdict rule, trials, scores, errors, and attachment names.
  Reads eval-results unless paths are given.

  --eval <name>      Search only this eval.
  --run <id>         Search only this run id.
  --format <format>  text (default) or json.

trialkit compare <base> <head> [options]

  <base> and <head> are each a JSON Lines file or a directory of them. A series is the runs of one
  eval that have the same values of the --by names. For each series that both sides have, it
  takes the latest completed base run and the newest head run and shows the cases that changed outcome, the change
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
                         latest base and head runs of each eval.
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
  --k <list>             Comma-separated positive integers for pass@k and pass^k.
  --format <format>      text (default), markdown or json.
  --out <file>           The output file, or - for stdout. Default: stdout.
  --fail-on-regression   Exit with code 1 when a series fails its gate. The output names
                         quality regressions, errors, coverage and cost separately:
                         - a covered pass-to-fail flip, a failed set-check change,
                           or a paired case-mean 95% interval below 0 is quality,
                         - any errored head case or check is an error, not quality,
                         - a missing or lost verdict, low baseline coverage, a partial
                           or stopped head, or no comparable case is coverage.
                         Other pass-to-fail flips are listed but do not fail the gate.
  --gate-flips <tags>    Cases with one of these tags gate on pass-to-fail changes or a lost
                         base verdict. Comma-separated; repeat for more tags.
                         all: every case. none: no case. Default: regression.
  --no-gate-rate         Disable the paired case-mean rate condition, not coverage.
  --max-cost <usd>       Fail when the latest completed head run's cost exceeds this amount or
                         is unknown. A finite number >= 0. Default: no cost gate.
  --allow-missing-base   Exit with code 0, with a notice on stderr, when <base> does not exist or has
                         no run (of the --eval). For the first pull request, which has no history
                         yet. A <head> that has no run still fails.
  --allow-removed <eval> Permit a deliberately removed eval with no head runs; repeatable.
  --min-coverage <n>     Minimum compared fraction of baseline verdict cases, in (0, 1]. Default: 0.8.
  --allow-dataset-change Accept changed inputs and removed cases, but never lost verdicts or zero comparisons.

  Exit codes: 0 the comparison is written, and with --fail-on-regression no gate failed;
  1 a gate failed with --fail-on-regression, a side has no completed run (of the --eval and the
  config options), nothing was compared (no eval has a completed run on both sides with a case
  that passed or failed in both runs), a side has several runs that no --by name tells apart, or
  an error occurred. The output is written before a code 1 for a failed gate or for nothing
  compared.

All commands: -h, --help shows this help. Exit code 2: the arguments are not valid.
trialkit --version prints the version and exits with code 0.
`;

/** An argument problem: exit code 2. */
export class UsageError extends Error {}

/** The options that `parseArgs` reads, by their long names. */
interface Values {
  by?: string | undefined;
  mark?: string | undefined;
  eval?: string | undefined;
  since?: string | undefined;
  last?: string | undefined;
  tags?: string | undefined;
  k?: string | undefined;
  format?: string | undefined;
  out?: string | undefined;
  open?: boolean | undefined;
  run?: string | undefined;
  'fail-on-regression'?: boolean | undefined;
  'gate-flips'?: string[] | undefined;
  'no-gate-rate'?: boolean | undefined;
  'max-cost'?: string | undefined;
  'min-coverage'?: string | undefined;
  'allow-dataset-change'?: boolean | undefined;
  'allow-missing-base'?: boolean | undefined;
  'allow-removed'?: string[] | undefined;
  'base-config'?: string[] | undefined;
  'head-config'?: string[] | undefined;
  help?: boolean | undefined;
  version?: boolean | undefined;
}

/** The command and its options, or a request for the help or the version. Throws a `UsageError`. */
export function parse(
  argv: readonly string[],
): ReportArgs | CompareArgs | WhyArgs | 'help' | 'version' {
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
      tags: { type: 'string' },
      k: { type: 'string' },
      format: { type: 'string' },
      out: { type: 'string' },
      open: { type: 'boolean' },
      run: { type: 'string' },
      'fail-on-regression': { type: 'boolean' },
      'gate-flips': { type: 'string', multiple: true },
      'no-gate-rate': { type: 'boolean' },
      'max-cost': { type: 'string' },
      'min-coverage': { type: 'string' },
      'allow-dataset-change': { type: 'boolean' },
      'allow-missing-base': { type: 'boolean' },
      'allow-removed': { type: 'string', multiple: true },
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
  if (command === 'why') return parseWhy(values, paths);
  throw new UsageError(`unknown command "${command}"`);
}

function parseReport(values: Values, paths: string[]): ReportArgs {
  rejectOptions('report', 'compare', values, [
    'fail-on-regression',
    'gate-flips',
    'no-gate-rate',
    'max-cost',
    'min-coverage',
    'allow-dataset-change',
    'allow-missing-base',
    'allow-removed',
    'base-config',
    'head-config',
  ]);
  rejectOptions('report', 'why', values, ['run']);
  if (paths.length === 0) throw new UsageError('report needs at least one path');
  if (values.tags !== undefined) return parseTags(values, paths, values.tags);
  const format = values.format ?? 'html';
  if (!REPORT_FORMATS.includes(format)) {
    throw new UsageError(`--format must be html, markdown or json, got "${format}"`);
  }
  const out = values.out ?? (format === 'html' ? DEFAULT_HTML_FILE : '-');
  if (values.open && (format !== 'html' || out === '-')) {
    throw new UsageError(
      `--open needs an HTML file, got --format ${format} --out ${JSON.stringify(out)}; use --format html --out report.html`,
    );
  }
  return {
    command: 'report',
    paths,
    format: format as ReportFormat,
    out,
    open: values.open === true,
    options: summaryOptions(values),
  };
}

/** `report --tags`: a table of one run per series, so the history options do not apply. */
function parseTags(values: Values, paths: string[], prefix: string): ReportArgs {
  if (prefix === '') throw new UsageError('--tags needs a non-empty prefix');
  for (const name of ['mark', 'k', 'open'] as const) {
    if (values[name] !== undefined) throw new UsageError(`--tags does not take --${name}`);
  }
  const format = values.format ?? 'text';
  if (!TAGS_FORMATS.includes(format)) {
    throw new UsageError(`--tags needs --format text, markdown or json, got "${format}"`);
  }
  return {
    command: 'report',
    paths,
    tags: prefix,
    format: format as TagsFormat,
    out: values.out ?? '-',
    open: false,
    options: summaryOptions(values),
  };
}

function summaryOptions(values: Values): SummaryOptions {
  return {
    ...byOption(values),
    ...(values.mark !== undefined && { mark: [...new Set(splitList(values.mark))] }),
    ...(values.eval !== undefined && { evalName: values.eval }),
    ...(values.since !== undefined && { since: parseSince(values.since) }),
    ...(values.last !== undefined && { last: parseLast(values.last) }),
    ...(values.k !== undefined && { k: parseK(values.k) }),
  };
}

function parseCompare(values: Values, paths: string[]): CompareArgs {
  rejectOptions('compare', 'report', values, ['mark', 'since', 'last', 'open', 'tags']);
  rejectOptions('compare', 'why', values, ['run']);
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
  const allowRemoved = values['allow-removed'];
  if (allowRemoved?.some((name) => name === '')) {
    throw new UsageError('--allow-removed must be a non-empty eval name, got ""');
  }
  return {
    command: 'compare',
    base,
    head,
    options: {
      ...byOption(values),
      ...gateOptions(values),
      ...(values.k !== undefined && { k: parseK(values.k) }),
      ...(allowRemoved !== undefined && { allowRemoved }),
    },
    baseConfig,
    headConfig,
    evalName: values.eval,
    format: format as CompareFormat,
    out: values.out ?? '-',
    failOnRegression: values['fail-on-regression'] === true,
    allowMissingBase: values['allow-missing-base'] === true,
  };
}

function parseWhy(values: Values, [caseId, ...paths]: string[]): WhyArgs {
  const extra = Object.keys(values).find((name) => !['eval', 'run', 'format'].includes(name));
  if (extra) throw new UsageError(`why does not take --${extra}; see trialkit why --help`);
  if (!caseId) throw new UsageError('why needs a case id: trialkit why <case> [paths...]');
  if (values.run === '') throw new UsageError('--run must be a non-empty run id');
  const format = values.format ?? 'text';
  if (format !== 'text' && format !== 'json') {
    throw new UsageError(`--format for why must be text or json, got ${JSON.stringify(format)}`);
  }
  return {
    command: 'why',
    caseId,
    paths: paths.length ? paths : ['eval-results'],
    evalName: values.eval,
    runId: values.run,
    format,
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
 * listed twice counts once.
 */
function byOption({ by }: Values): { by?: string[] } {
  if (by === undefined) return {};
  const names = [...new Set(splitList(by))];
  for (const name of names) {
    if (configPath(name)?.includes('')) {
      throw new UsageError(
        `--by "${name}" needs a field name after "config.", for example config.model`,
      );
    }
  }
  return { by: names };
}

/** The selectors of `--base-config` or `--head-config`: each option that was given, in order. */
function configSelectors(flag: string, given: readonly string[] | undefined): ConfigSelector[] {
  try {
    return parseConfigSelectors(flag, given);
  } catch (error) {
    throw new UsageError(errorMessage(error));
  }
}

/** The options of the regression rule: `--gate-flips`, which can repeat, and `--no-gate-rate`. */
function gateOptions(
  values: Values,
): Pick<
  CompareOptions,
  'gateFlips' | 'gateRate' | 'maxCost' | 'minCoverage' | 'allowDatasetChange'
> {
  const coverageText = values['min-coverage'];
  const minCoverage = coverageText === undefined ? undefined : Number(coverageText);
  if (
    coverageText !== undefined &&
    (coverageText.trim() === '' ||
      minCoverage === undefined ||
      !Number.isFinite(minCoverage) ||
      minCoverage <= 0 ||
      minCoverage > 1)
  ) {
    throw new UsageError(
      `--min-coverage must be finite and in (0, 1], got ${JSON.stringify(coverageText)}`,
    );
  }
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
    ...(minCoverage !== undefined && { minCoverage }),
    ...(values['allow-dataset-change'] === true && { allowDatasetChange: true }),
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
  const ms = parseTime(/^\d{4}-\d{2}-\d{2}$/.test(text) ? `${text}T00:00:00Z` : text);
  if (ms === undefined) {
    throw new UsageError(
      `--since must be an ISO 8601 date or a date-time with Z or an offset (2026-11-01T10:00:00Z), got "${text}"`,
    );
  }
  return new Date(ms);
}

function parseK(text: string): number[] {
  const parts = text.split(',').map((part) => part.trim());
  const values = parts.map(Number);
  if (
    parts.some(
      (part, index) =>
        !(/^\d+$/.test(part) && Number.isSafeInteger(values[index])) || (values[index] ?? 0) < 1,
    )
  ) {
    throw new UsageError(`--k must be a comma-separated list of positive integers, got "${text}"`);
  }
  return [...new Set(values)];
}

function parseLast(text: string): number {
  const last = Number(text);
  if (/^\d+$/.test(text) && Number.isSafeInteger(last) && last >= 1) return last;
  throw new UsageError(`--last must be an integer >= 1, got "${text}"`);
}
