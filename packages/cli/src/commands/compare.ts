import { existsSync, lstatSync } from 'node:fs';
import { resolve } from 'node:path';
import { plural } from '@trialkit/core/internal';
import { evalText } from '../format.js';
import { compareRuns } from '../model/compare.js';
import { type ConfigSelector, configAmbiguity, matchesConfig } from '../model/config.js';
import { gateFailure, headStopped, unpairedFailure } from '../model/gate.js';
import type { CompareOptions, Comparison } from '../model/types.js';
import { hashValue, showApart } from '../model/value.js';
import { readHistory } from '../read/history.js';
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
 * `trialkit compare`. Returns the exit code: 1 when a side has no completed run, after the output
 * for a failed gate (see `gateFailure`), and after the output when nothing was compared.
 */
export async function compare(args: CompareArgs, io: Io): Promise<number> {
  const { base, head, options, format, out, failOnRegression } = args;
  const { baseRuns, headRuns, selectedRuns, problems, noBase, inputFiles } = await readSides(
    args,
    io,
  );
  if (problems.length > 0) {
    for (const problem of problems) io.stderr(`trialkit: ${problem}\n`);
    return 1;
  }
  const comparison = compareRuns(baseRuns, headRuns, options);
  if (noBase !== undefined) missingBaseNotice(noBase, comparison, options, failOnRegression, io);
  warnAboutGateTags(options, selectedRuns, io);
  const text = format === 'json' ? toJson(comparison) : renderComparison(comparison, format);
  await writeOutput(out, text, io, inputFiles);
  const failure = gateFailure(comparison, { failOnRegression, missingBase: noBase !== undefined });
  if (failure === 'gate failed') io.stderr(failureMessage(comparison));
  if (failure === 'nothing compared') {
    const lines = comparison.notCompared.map(
      (series) => `- ${notComparedText(series, comparison.gate)}\n`,
    );
    io.stderr(
      `trialkit: nothing was compared: no eval has a completed run in both ${base} and ${head} with a case that passed or failed in both runs:\n${lines.join('')}`,
    );
  }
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
    `trialkit: notice: ${noBase}. Nothing was compared, and --allow-missing-base ${effect}.\n`,
  );
}

/** What `compare` reads from the two paths. */
interface Sides {
  /** Complete histories within the eval scope, before config selection. */
  baseRuns: readonly HistoryRun[];
  headRuns: readonly HistoryRun[];
  /** Selected runs for gate-tag diagnostics. */
  selectedRuns: readonly HistoryRun[];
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

async function readBase(path: string): Promise<History> {
  try {
    return await readHistory([path]);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === undefined) throw cause;
    throw new Error(`${path}: input is unreadable; fix the result file and run compare again`, {
      cause,
    });
  }
}

/**
 * Reads the runs of both sides, with the warnings of the files on stderr. Throws a `UsageError` for
 * a path that does not exist, except for a base that `--allow-missing-base` allows to be missing,
 * and for a config hash that starts the hashes of several configs.
 */
async function readSides(
  { base, head, evalName, allowMissingBase, baseConfig, headConfig, failOnRegression }: CompareArgs,
  io: Io,
): Promise<Sides> {
  const baseExists = hasEntry(base);
  if (!(baseExists || allowMissingBase)) throw new UsageError(`${base}: no such file or directory`);
  if (!existsSync(head)) throw new UsageError(`${head}: no such file or directory`);
  const baseRead = baseExists ? readBase(base) : NO_HISTORY;
  // To compare two configs of one history, the history is both paths: read it once, warn once.
  const headRead = resolve(base) === resolve(head) ? baseRead : readHistory([head]);
  const [baseHistory, headHistory] = await Promise.all([baseRead, headRead]);
  for (const { warnings } of new Set([baseHistory, headHistory])) {
    for (const warning of warnings) warn(io, warning);
  }
  const baseRuns = selectRuns(baseHistory.runs, evalName, baseConfig);
  const headRuns = selectRuns(headHistory.runs, evalName, headConfig);
  rejectAmbiguousHashes(base, baseRuns.selected, baseConfig);
  rejectAmbiguousHashes(head, headRuns.selected, headConfig);
  const baseLack = baseExists
    ? noCompletedRun(base, baseRuns, evalName, baseConfig)
    : { text: `${base}: no such file or directory`, noRuns: true };
  const headLack = noCompletedRun(head, headRuns, evalName, headConfig);
  const missingHead =
    headRuns.selected.length > 0 ||
    (headLack?.noRuns && baseRuns.selected.some((run) => run.completed))
      ? undefined
      : headLack;
  // A base without a run is the first run of a history: `--allow-missing-base` lets it be.
  const noBase = allowMissingBase && baseLack?.noRuns ? baseLack.text : undefined;
  const lacks = [noBase === undefined ? baseLack : undefined, missingHead];
  const files = [baseHistory, headHistory].flatMap(({ files: found = [] }) => found);
  const unusable = preparationProblems(files, failOnRegression);
  return {
    baseRuns: baseRuns.ofEval,
    headRuns: headRuns.ofEval,
    selectedRuns: [...baseRuns.selected, ...headRuns.selected],
    inputFiles: files.map(({ file }) => file),
    problems: [...unusable, ...lacks.filter((lack) => lack !== undefined).map(({ text }) => text)],
    noBase,
  };
}

function preparationProblems(files: NonNullable<History['files']>, gated: boolean): string[] {
  if (!gated) return [];
  return files
    .filter(({ status }) => status === 'unreadable' || status === 'unusable')
    .map(
      ({ file, status }) =>
        `${file}: input is ${status}; fix the result file and run compare again`,
    );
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
  const ambiguity = configAmbiguity(runs, configs, path);
  if (ambiguity !== undefined) throw new UsageError(ambiguity);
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
  return `trialkit: gate failed in ${plural(lines.length, 'eval')}: ${categoryText(failureCategories)}:\n${lines.join('')}`;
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
