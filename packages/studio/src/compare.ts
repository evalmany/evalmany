// Comparing a studio run with a run of the saved config: which run is the base, and what the
// comparison may claim (docs/design.md, "Comparing with the saved config").

import { canonicalJson } from '@trialkit/core/util';
import { type Comparison, compareRuns, type HistoryRun } from 'trialkit';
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
  /** The ids of the edited cases. `inputHash` covers only the input, so the comparison cannot see an edit of `expected` or `tags`. */
  notComparable: string[];
}

interface FindBaseOptions {
  evalName: string;
  /** The saved config, as `config.load` returned it. */
  savedConfig: JsonObject;
  /** The run id of the head run. It is never its own base. */
  headRunId?: string;
}

/**
 * The latest run of the eval that ran the saved config: it completed without `stoppedBy` and with
 * no case in `error` (an outage, or a Stop during a trial, which core records as an error trial
 * without `stoppedBy`), its run id differs from the head, and its `config` is canonically equal to
 * the saved config. A run that recorded no config never matches. Runs that start at the same time
 * order by run id.
 */
export function findBase(
  runs: readonly HistoryRun[],
  { evalName, savedConfig, headRunId }: FindBaseOptions,
): HistoryRun | undefined {
  const saved = canonicalJson(savedConfig);
  return runs
    .filter(
      (run) =>
        run.evalName === evalName &&
        run.completed &&
        run.stoppedBy === undefined &&
        run.outcomes.error === 0 &&
        run.runId !== headRunId &&
        run.config !== undefined &&
        canonicalJson(run.config) === saved,
    )
    .sort(byStartTime)
    .at(-1);
}

/**
 * Compares the head run with the base run. Throws when both are the same run (`compareRuns` does).
 *
 * The comparison leaves the edited cases out, so that no flip, rate or tag counts them. It takes
 * them out of the case lists of both runs (and out of the recorded dataset size, which
 * `compareRuns` checks for a partial run). `compareRuns` compares the cases that both runs have and
 * lists the others (`onlyBase`, `onlyHead`), so a head that ran a subset is not an error: `compared`
 * is smaller than `total`. A case whose input differs is left out too. A dataset hash that differs
 * is listed in `comparison.evals[0].differences`; it does not stop the comparison.
 */
export function compareWithSaved(
  base: HistoryRun,
  head: HistoryRun,
  { total, edited }: { total: number; edited: readonly string[] },
): StudioComparison {
  const skipped = new Set(edited);
  const comparison = compareRuns([withoutCases(base, skipped)], [withoutCases(head, skipped)], {
    by: [],
  });
  const cases = comparison.evals[0]?.cases;
  const compared = cases ? cases.compared - cases.uncounted.length : 0;
  return {
    comparison,
    compared,
    total,
    verdict: total > 0 && compared === total && edited.length === 0,
    notComparable: [...edited],
  };
}

function withoutCases(run: HistoryRun, caseIds: ReadonlySet<string>): HistoryRun {
  const cases = run.cases.filter(({ caseId }) => !caseIds.has(caseId));
  const size = run.dataset.size - (run.cases.length - cases.length);
  return { ...run, cases, dataset: { ...run.dataset, size } };
}

/**
 * The ids of the draft cases whose `input`, `expected` or `tags` differ from the loaded case, and
 * of the cases that are new in the draft, in draft order. An absent `expected` equals `null` and
 * absent `tags` equal `[]`, as the case validator reads them. A row without a string `id` is for
 * the validator to refuse; it has no id to list.
 */
export function editedCaseIds(
  loaded: readonly JsonObject[],
  draft: readonly JsonObject[],
): string[] {
  const before = new Map(loaded.map(({ id, ...row }) => [id, comparable(row)]));
  const edited: string[] = [];
  for (const row of draft) {
    const { id } = row;
    if (typeof id === 'string' && before.get(id) !== comparable(row)) edited.push(id);
  }
  return edited;
}

function comparable({ input, expected, tags }: JsonObject): string {
  return canonicalJson([input ?? null, expected ?? null, tags ?? []]);
}

function byStartTime(a: HistoryRun, b: HistoryRun): number {
  return (
    Date.parse(a.time) - Date.parse(b.time) || (a.runId < b.runId ? -1 : Number(a.runId > b.runId))
  );
}
