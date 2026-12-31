import { existsSync, lstatSync, statSync } from 'node:fs';
import { plural } from '@evalmany/core/internal';
import { evalText } from '../format.js';
import { compareSelected } from '../model/compare.js';
import { type ConfigSelector, type RunSelection, selectConfigs } from '../model/config.js';
import { gateFailure, headStopped, unpairedFailure } from '../model/gate.js';
import type { CompareOptions, Comparison } from '../model/types.js';
import { hashValue, showApart } from '../model/value.js';
import { readComparisonHistory } from '../read/history.js';
import type { History, HistoryRun } from '../read/types.js';
import {
  categoryText,
  failureText,
  idsText,
  notComparedText,
  renderComparison,
} from '../render/comparison.js';
import { compareNames } from '../util.js';
import { type CompareArgs, UsageError } from './args.js';
import { type Io, toJson, warn, writeOutput } from './output.js';

/**
 * `evalmany compare`. Returns the exit code: 1 when a side has no completed run, after the output
 * for a failed gate (see `gateFailure`), and after the output when nothing was compared.
 */
export async function compare(
  args: CompareArgs,
  io: Io,
  reportCompletion = false,
): Promise<number> {
  const { base, head, options, format, out, failOnRegression } = args;
  if (reportCompletion && out === '-')
    throw new UsageError('_compare-workflow requires --out <file>, not stdout');
  const { before, after, problems, noBase, inputFiles } = await readSides(args, io);
  if (problems.length > 0) {
    for (const problem of problems) io.stderr(`evalmany: ${problem}\n`);
    return 1;
  }
  const costGate = options.maxCost !== undefined ? 'cost' : undefined;
  const comparison = compareSelected(
    before,
    after,
    options,
    failOnRegression ? 'regression' : costGate,
  );
  if (noBase !== undefined) missingBaseNotice(noBase, comparison, options, failOnRegression, io);
  warnAboutGateTags(options, [before.selected, after.selected], io);
  const text = format === 'json' ? toJson(comparison) : renderComparison(comparison, format);
  await writeOutput(out, text, io, inputFiles);
  const failure = gateFailure(comparison, { failOnRegression, missingBase: noBase !== undefined });
  if (failure === 'gate failed') io.stderr(failureMessage(comparison));
  if (failure === 'nothing compared') {
    const lines = comparison.notCompared.map(
      (series) => `- ${notComparedText(series, comparison.gate)}\n`,
    );
    io.stderr(
      `evalmany: nothing was compared: no eval has a completed run in both ${base} and ${head} with a case that passed or failed in both runs:\n${lines.join('')}`,
    );
  }
  if (reportCompletion) io.stdout(`complete=${out}\n`);
  return failure === undefined ? 0 : 1;
}

/** Explains which head checks still apply when the base was permitted to be missing. */
function missingBaseNotice(
  noBase: string,
  comparison: Comparison,
  options: CompareOptions,
  failOnRegression: boolean,
  io: Io,
): void {
  let effect = 'lets the command exit with code 0';
  if (comparison.notCompared.some(headStopped)) {
    effect = 'permits the missing base; the head must still complete all cases';
  } else if (options.maxCost !== undefined)
    effect = 'permits the missing base; the cost gate still applies';
  else if (failOnRegression && comparison.failed)
    effect = 'permits the missing base; the head must still satisfy the gate';
  io.stderr(
    `evalmany: notice: ${noBase}. Nothing was compared, and --allow-missing-base ${effect}.\n`,
  );
}

/** What `compare` reads from the two paths. */
interface Sides {
  before: RunSelection;
  after: RunSelection;
  /** Why the command cannot go on: a side has no completed run. */
  problems: string[];
  /** Set when `--allow-missing-base` lets the command go on without a base: why the base has no run. */
  noBase: string | undefined;
  inputFiles: string[];
}

const NO_HISTORY: History = { runs: [], warnings: [] };

function hasEntry(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

function regularFileKey(path: string): string | undefined {
  try {
    const file = statSync(path, { bigint: true });
    return file.isFile() && file.ino !== 0n ? `${file.dev}:${file.ino}` : undefined;
  } catch {
    return undefined; // Without proof, each read reports problems with its own path.
  }
}

async function readBase(path: string): Promise<History> {
  try {
    return await readComparisonHistory([path]);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === undefined) throw cause;
    throw new Error(`${path}: input is unreadable; fix the result file and run compare again`, {
      cause,
    });
  }
}

async function readHead(base: string, head: string, baseRead?: Promise<History>): Promise<History> {
  if (baseRead === undefined) return readComparisonHistory([head]);
  if (base === head) return baseRead;
  const identity = regularFileKey(base);
  if (identity !== undefined && identity === regularFileKey(head)) {
    const history = await baseRead;
    const file = history.files?.[0];
    if (
      file !== undefined &&
      (file.status === undefined || file.status === 'empty') &&
      identity === regularFileKey(file.file) &&
      identity === regularFileKey(head)
    )
      return history;
  }
  return readComparisonHistory([head]);
}

/** Warn once for identical paths or two proven aliases of a successfully read file. */
async function readHistories(base: string, head: string, allowMissingBase: boolean, io: Io) {
  const baseExists = hasEntry(base);
  if (!(baseExists || allowMissingBase)) throw new UsageError(`${base}: no such file or directory`);
  if (!existsSync(head)) throw new UsageError(`${head}: no such file or directory`);
  const baseRead = baseExists ? readBase(base) : undefined;
  const [baseHistory, headHistory] = await Promise.all([
    baseRead ?? NO_HISTORY,
    readHead(base, head, baseRead),
  ]);
  const histories = baseHistory === headHistory ? [headHistory] : [baseHistory, headHistory];
  for (const { warnings } of histories) {
    for (const warning of warnings) warn(io, warning);
  }
  const baseFiles = baseHistory === headHistory ? [] : (baseHistory.files ?? []);
  return { baseExists, baseHistory, headHistory, baseFiles, headFiles: headHistory.files ?? [] };
}

async function readSides(
  {
    base,
    head,
    evalName,
    allowMissingBase,
    baseConfig,
    headConfig,
    failOnRegression,
    options,
  }: CompareArgs,
  io: Io,
): Promise<Sides> {
  const { baseExists, baseHistory, headHistory, baseFiles, headFiles } = await readHistories(
    base,
    head,
    allowMissingBase,
    io,
  );
  const before = selectConfigs(baseHistory.runs, baseConfig, evalName, base);
  const after = selectConfigs(headHistory.runs, headConfig, evalName, head);
  const baseLack = baseExists
    ? noCompletedRun(base, before, evalName)
    : { text: `${base}: no such file or directory`, noRuns: true };
  const headLack = noCompletedRun(head, after, evalName);
  const missingHead =
    after.selected.length > 0 || (headLack?.noRuns && before.selected.some((run) => run.completed))
      ? undefined
      : headLack;
  // A base without a run is the first run of a history: `--allow-missing-base` lets it be.
  const noBase = allowMissingBase && baseLack?.noRuns ? baseLack.text : undefined;
  const lacks = [noBase === undefined ? baseLack : undefined, missingHead];
  const problems = failOnRegression ? preparationProblems(baseFiles, 'base') : [];
  if (failOnRegression || options.maxCost !== undefined)
    problems.push(...preparationProblems(headFiles, 'head'));
  const inputFiles = [...baseFiles, ...headFiles].map(({ file }) => file);
  if (!baseExists) inputFiles.push(base);
  return {
    before,
    after,
    inputFiles,
    problems: [...problems, ...lacks.filter((lack) => lack !== undefined).map(({ text }) => text)],
    noBase,
  };
}

function preparationProblems(
  files: NonNullable<History['files']>,
  side: 'base' | 'head',
): string[] {
  const problems: string[] = [];
  for (const item of files) {
    const { file, status, unreadTail } = item;
    if (side === 'head' && unreadTail !== undefined)
      problems.push(
        `${file}: line ${unreadTail.line}: input is unusable; ${unreadTail.reason}; fix the result file and run compare again`,
      );
    else if (side === 'head' && status === 'empty')
      problems.push(`${file}: input is unusable; delete the empty file or rerun`);
    else if (status === 'unreadable' || status === 'unusable')
      problems.push(`${file}: input is ${status}; fix the result file and run compare again`);
  }
  return problems;
}

/** Gate failures, with categories and one line of reasons for each series. */
function failureMessage({ evals, gate, notCompared, failureCategories }: Comparison): string {
  const failed = evals.filter(({ failureCategories: categories }) => categories.length > 0);
  const unpaired = notCompared.filter(unpairedFailure);
  const lines = [
    ...failed.map(
      (comparison) =>
        `- ${evalText(comparison.name, comparison.key)}: ${categoryText(comparison.failureCategories)}; ${failureText(comparison, gate)}\n`,
    ),
    ...unpaired.map((series) => `- ${notComparedText(series, gate)}\n`),
  ];
  return `evalmany: gate failed in ${plural(lines.length, 'eval')}: ${categoryText(failureCategories)}:\n${lines.join('')}`;
}

/**
 * A tag of `--gate-flips` that no case has would leave the gate open without a sign, for example
 * after a typo. The default tag gets no warning: a dataset need not use it.
 */
function warnAboutGateTags(
  { gateFlips }: CompareOptions,
  sides: readonly (readonly HistoryRun[])[],
  io: Io,
): void {
  if (typeof gateFlips !== 'object') return;
  const known = new Set<string>();
  for (const runs of sides)
    for (const run of runs)
      for (const { tags } of run.cases) for (const tag of tags) known.add(tag);
  for (const tag of gateFlips.filter((candidate) => !known.has(candidate))) {
    warn(io, `--gate-flips "${tag}": no case in the base or head results has this tag`);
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
  { all, ofEval, selected, selectors }: RunSelection,
  evalName: string | undefined,
): Lack | undefined {
  if (selected.some((run) => run.completed)) return undefined;
  if (all.length === 0) return { text: `no runs in ${path}`, noRuns: true };
  if (evalName !== undefined && ofEval.length === 0) {
    const evals = [...new Set(all.map((run) => run.evalName))].sort(compareNames);
    const text = `no runs of eval "${evalName}" in ${path}; the evals are: ${evals.join(', ')}`;
    return { text, noRuns: true };
  }
  if (selected.length === 0) {
    return { text: noConfigText(path, ofEval, evalName, selectors), noRuns: false };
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
