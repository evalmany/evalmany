// Comparing a studio run with a run of the saved config: which run is the base, and what the
// comparison may claim (docs/design.md, "Comparing with the saved config").

import { createHash } from 'node:crypto';
import { canonicalJson } from '@trialkit/core/util';
import { type Comparison, compareRuns, type HistoryRun } from 'trialkit';
import { normalizeCases } from './diff.js';
import type { JsonObject } from './protocol.js';

export interface StudioComparison {
  /** `compareRuns([base], [head], { by: [] })`. */
  comparison: Comparison;
  /** The cases that both runs ran with the same input and that passed or failed in both runs. */
  compared: number;
  /** All the cases of the eval (the M of "compared N of M cases"), not only the selection that the head ran. */
  total: number;
  /**
   * True when every case of the eval was compared and none was edited: only then may the page show
   * `comparison.regressed` as a verdict. A selection shows flips and rates only. A subset of the
   * base run's cases can set `regressed` for a reason that is not a regression (gated cases of the
   * base run that the head did not select), so the page must not read it when this is false.
   */
  verdict: boolean;
}

interface FindBaseOptions {
  evalName: string;
  /** The saved config, as `config.load` returned it. */
  savedConfig: JsonObject;
}

/**
 * The latest run of the eval that ran the saved config: it completed without `stoppedBy` and with
 * no case in `error` (an outage, or a Stop during a trial, which core records as an error trial
 * without `stoppedBy`) and its `config` is canonically equal to the saved config. A run that
 * recorded no config never matches. Runs that start at the same time order by run id.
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
        run.completed &&
        run.stoppedBy === undefined &&
        run.outcomes.error === 0 &&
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
}

/**
 * The latest clean saved-config run that covers the unchanged selected rows with the same input
 * hashes and trial count. A run may contain additional cases, but an absent hash is not proof that
 * its input matched.
 */
export function findReusableSavedRun(
  runs: readonly HistoryRun[],
  { loadedCases, selection, trials, ...options }: ReusableSavedOptions,
): HistoryRun | undefined {
  if (selection.length === 0 || loadedCases.length === 0) return undefined;
  const loaded = new Map(normalizeCases(loadedCases).map((row) => [row['id'], canonicalJson(row)]));
  const hashes = new Map<string, string>();
  for (const row of normalizeCases(selection)) {
    const id = row['id'];
    if (typeof id !== 'string' || loaded.get(id) !== canonicalJson(row)) return undefined;
    const hash = createHash('sha256').update(canonicalJson(row['input'])).digest('hex');
    hashes.set(id, `sha256:${hash}`);
  }
  const matching = runs.filter((run) => {
    if (run.policy.trials !== trials) return false;
    const recorded = new Map(run.cases.map((item) => [item.caseId, item.inputHash]));
    for (const [id, hash] of hashes) {
      if (recorded.get(id) !== hash) return false;
    }
    return true;
  });
  return findBase(matching, options);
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
    if (!run.completed) return { refused: `${name} run did not complete.` };
    if (run.stoppedBy !== undefined) return { refused: `${name} run stopped early.` };
    if (run.outcomes.error > 0) return { refused: `${name} run has an error case.` };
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
    verdict: total > 0 && compared === total && !selectionEdited,
  };
}

function byStartTime(a: HistoryRun, b: HistoryRun): number {
  return (
    Date.parse(a.time) - Date.parse(b.time) || (a.runId < b.runId ? -1 : Number(a.runId > b.runId))
  );
}
