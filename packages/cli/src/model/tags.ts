import { evalText } from '../format.js';
import { estimate, estimates, stopsEarly } from '../rates.js';
import type { CaseRecord, RateEstimate } from '../read/types.js';
import { compareNames } from '../util.js';
import { inContext } from './counts.js';
import { type CaseCoverage, caseCoverage } from './sampling.js';
import type { HistorySummary, SeriesRun } from './types.js';

/** A fail rate: a `RateEstimate` that counts the failures, as `fails`. */
export type FailEstimate = Omit<RateEstimate, 'passes'> & { fails: number };

/** The cases of one tag in the latest completed run of a series (`spec/cli.md#tag-report`). */
export interface TagRow {
  tag: string;
  /** The cases with the tag, whatever their outcome. */
  cases: number;
  /** The cases that passed or failed. */
  decided: number;
  /** The cases that ended in `error`. */
  errors: number;
  passRate: RateEstimate | null;
  /** The failing share of the decided cases; for `rt:` tags, the attack success rate. */
  failRate: FailEstimate | null;
  /** The trial rates are null unless the run has `trials > 1` and no early stop. */
  trialPassRate: RateEstimate | null;
  trialFailRate: FailEstimate | null;
}

export interface TagSeries {
  eval: string;
  /** The values of the `by` names, as in `SeriesSummary`. */
  key: string[];
  runId: string;
  time: string;
  /** Present when the run holds fewer case results than its dataset has cases. */
  coverage?: CaseCoverage;
  /** Sorted by tag. */
  tags: TagRow[];
}

export interface TagReport {
  prefix: string;
  by: string[];
  /** The series that have a completed run and a case with a matching tag, in report order. */
  series: TagSeries[];
}

/** The tag rows of the latest completed run of each series of the summary. */
export function summarizeTags({ by, evals }: HistorySummary, prefix: string): TagReport {
  return {
    prefix,
    by,
    series: evals.flatMap(({ name, series }) =>
      series.flatMap(({ key, runs }): TagSeries[] => {
        const latest = runs.findLast((run) => run.completed);
        if (!latest) return [];
        const tags = inContext(evalText(name, key), () => tagRows(latest, prefix));
        if (tags.length === 0) return [];
        const coverage = caseCoverage(latest);
        return [
          {
            eval: name,
            key,
            runId: latest.runId,
            time: latest.time,
            ...(coverage && { coverage }),
            tags,
          },
        ];
      }),
    ),
  };
}

function tagRows({ cases, policy }: SeriesRun, prefix: string): TagRow[] {
  const groups = new Map<string, CaseRecord[]>();
  for (const record of cases) {
    for (const tag of new Set(record.tags)) {
      if (!tag.startsWith(prefix)) continue;
      const group = groups.get(tag);
      if (group) group.push(record);
      else groups.set(tag, [record]);
    }
  }
  const fixedTrials = policy.trials > 1 && !stopsEarly(policy);
  return [...groups]
    .sort(([a], [b]) => compareNames(a, b))
    .map(([tag, group]) => {
      const { cases: passRate, trials } = estimates(group, true);
      return {
        tag,
        cases: group.length,
        decided: passRate?.n ?? 0,
        errors: group.filter(({ outcome }) => outcome === 'error').length,
        passRate,
        failRate: failing(passRate),
        trialPassRate: fixedTrials ? trials : null,
        trialFailRate: fixedTrials ? failing(trials) : null,
      };
    });
}

/** The failing share of the counted cases or trials that a pass rate counts. */
function failing(rate: RateEstimate | null): FailEstimate | null {
  const failed = rate && estimate({ passes: rate.n - rate.passes, n: rate.n });
  if (!failed) return null;
  const { passes: fails, ...counted } = failed;
  return { fails, ...counted };
}
