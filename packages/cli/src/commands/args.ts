import { existsSync, readFileSync } from 'node:fs';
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

const packagedHelp = new URL('./cli-help.txt', import.meta.url);
const commandHelp = readFileSync(
  existsSync(packagedHelp)
    ? packagedHelp
    : new URL('../../../../spec/fixtures/cli/help.txt', import.meta.url),
  'utf8',
);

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

${commandHelp}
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
