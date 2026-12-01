// Comparing a studio run with a run of the saved config: which run is the base, and what the
// comparison may claim (docs/design.md, "Comparing with the saved config").

import { canonicalJson } from '@trialkit/core/util';
import { compareRuns, type HistoryRun } from 'trialkit';
import { inputHash, selectedDatasetHash } from '../case-hash.js';
import type { StudioComparison } from '../comparison-result.js';
import type { JsonObject, LoadValue } from '../protocol.js';
import { normalizeCases } from '../value-diff.js';

interface FindBaseOptions {
  evalName: string;
  /** The saved config, as `config.load` returned it. */
  savedConfig: JsonObject;
}

/**
 * The latest run of the eval that satisfies `completionProblem` and ran the saved config.
 * The config is canonically equal to the saved value; a run without config never matches.
 * Runs that start at the same time order by run id.
 */
export function findBase(
  runs: readonly HistoryRun[],
  { evalName, savedConfig }: FindBaseOptions,
): HistoryRun | undefined {
  const saved = canonicalJson(savedConfig);
  return runs
    .filter(
      (run) =>
        run.evalName === evalName &&
        completionProblem(run) === undefined &&
        run.config !== undefined &&
        canonicalJson(run.config) === saved,
    )
    .sort(byStartTime)
    .at(-1);
}

interface ReusableSavedOptions extends FindBaseOptions {
  /** The loaded rows and the selected rows, before either side starts. */
  loadedCases: readonly JsonObject[];
  selection: readonly JsonObject[];
  trials: number;
  policy: LoadValue['policy'];
  scorers: LoadValue['scorers'];
  labels: LoadValue['labels'];
}

/**
 * The latest clean saved-config run of exactly the unchanged selected rows, with the same complete
 * dataset hash, policy and scorer versions. An input hash alone cannot prove a row is identical.
 */
export function findReusableSavedRun(
  runs: readonly HistoryRun[],
  { loadedCases, selection, trials, policy, scorers, labels, ...options }: ReusableSavedOptions,
): HistoryRun | undefined {
  if (selection.length === 0 || loadedCases.length === 0 || policy === null || labels === undefined)
    return undefined;
  const loaded = new Map(normalizeCases(loadedCases).map((row) => [row['id'], canonicalJson(row)]));
  const selected = normalizeCases(selection);
  for (const row of selected) {
    const id = row['id'];
    if (typeof id !== 'string' || loaded.get(id) !== canonicalJson(row)) return undefined;
  }
  const hashes = new Map(selected.map((row) => [row['id'], inputHash(row['input'])]));
  const hash = selectedDatasetHash(selected);
  const expectedLabels = canonicalJson(labels);
  const expectedPolicy = canonicalJson({ ...policy, trials });
  const matching = runs.filter(
    (run) =>
      run.dataset.size === selected.length &&
      run.cases.length === selected.length &&
      run.cases.every(
        (item) => item.inputHash !== undefined && hashes.get(item.caseId) === item.inputHash,
      ) &&
      run.dataset.hash === hash &&
      canonicalJson(run.labels) === expectedLabels &&
      canonicalJson(run.policy) === expectedPolicy &&
      run.scorers.length === scorers.length &&
      scorers.every(({ name, version }) =>
        run.scorers.some(
          (scorer) =>
            scorer.name === name && scorer.versions.length === 1 && scorer.versions[0] === version,
        ),
      ),
  );
  return findBase(matching, options);
}

/** A saved candidate must have run a case to a verdict, without an interruption or error. */
export function completionProblem(run: HistoryRun, name = 'Run'): string | undefined {
  if (!run.completed) return `${name} did not complete`;
  if (run.stoppedBy !== undefined) return `${name} ${stoppedText(run.stoppedBy)}.`;
  if (run.outcomes.error > 0 || run.errors > 0) return `${name} has an error case or trial.`;
  if (run.outcomes.pass + run.outcomes.fail === 0) return `${name} ran no case`;
  return undefined;
}

/** How the page says that a run stopped early: one text for each cause that core records. */
export function stoppedText(stoppedBy: string): string {
  switch (stoppedBy) {
    case 'tokenBudget':
      return 'stopped by the token budget';
    case 'runTimeout':
      return 'stopped by the run time limit';
    case 'maxErrors':
      return 'stopped by the error limit';
    case 'signal':
      return 'stopped by an abort';
    case 'error':
      return 'stopped by a callback that threw';
    default:
      // A newer writer can add a cause: show its name.
      return `stopped early (${stoppedBy})`;
  }
}

/** Compares the two runs of one snapshot, without selecting a base from history. */
export function comparePair(
  saved: HistoryRun,
  draft: HistoryRun,
  { total, selectionEdited }: { total: number; selectionEdited: boolean },
): StudioComparison | { refused: string } {
  for (const [name, run] of [
    ['Saved', saved],
    ['Your changes', draft],
  ] as const) {
    const problem = completionProblem(run, `${name} run`);
    if (problem) return { refused: problem };
  }
  if (saved.evalName !== draft.evalName) {
    return { refused: 'Saved config and your changes have different eval names.' };
  }
  const comparison = compareRuns([saved], [draft], { by: [] });
  const cases = comparison.evals[0]?.cases;
  const compared = cases ? cases.compared - cases.uncounted.length : 0;
  return {
    comparison,
    compared,
    total,
    verdict:
      total > 0 &&
      compared === total &&
      !selectionEdited &&
      saved.dataset.hash === draft.dataset.hash,
  };
}

function byStartTime(a: HistoryRun, b: HistoryRun): number {
  return (
    Date.parse(a.time) - Date.parse(b.time) || (a.runId < b.runId ? -1 : Number(a.runId > b.runId))
  );
}
