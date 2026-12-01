import { optionNames, rejectUnknownKeys } from '@trialkit/core/internal';
import { describeValue } from '@trialkit/core/util';
import { evalText } from '../format.js';
import { countedTrials, PassKBudget, passKs, summarizePassK } from '../rates.js';
import type { HistoryRun } from '../read/types.js';
import { byStartTime, compareNames, SEPARATOR } from '../util.js';
import { labelChanges, policyChanges } from './changes.js';
import { addCounts, inContext } from './counts.js';
import { groupSeries } from './series.js';
import type {
  Flip,
  Flips,
  HistogramBin,
  HistorySummary,
  ScoreDistribution,
  SeriesRun,
  SeriesSummary,
  SummaryOptions,
} from './types.js';

/** The options with their defaults. */
interface Settings {
  by: readonly string[];
  mark: readonly string[];
  since: Date | undefined;
  last: number | undefined;
  k: number[] | undefined;
  budget: PassKBudget;
}

const DEFAULT_BY = ['model', 'prompt'];
const OPTIONS = optionNames<SummaryOptions>({
  by: true,
  mark: true,
  evalName: true,
  since: true,
  last: true,
  k: true,
});
const CONSISTENCY_LABELS = ['0%', '(0, 25%]', '(25%, 50%]', '(50%, 75%]', '(75%, 100%)', '100%'];
const SCORE_BINS = 10;
// Score values such as 0.1 + 0.7 (0.7999…) belong in the bin of the decimal value that they stand for.
const BIN_EPSILON = 1e-9;

/** The runs of the series of a summary, in the order of the report: by eval, by series, oldest first. */
export function summaryRuns({ evals }: HistorySummary): SeriesRun[] {
  return evals.flatMap(({ series }) => series.flatMap(({ runs }) => runs));
}

/**
 * Groups the runs by eval and series, orders each series by start time, and selects the window
 * (`since`, then `last`). For each series it computes the histograms over the completed runs in
 * the window, the flips of the latest completed run, and the dataset, policy and label changes.
 */
export function summarizeHistory(
  runs: readonly HistoryRun[],
  options: SummaryOptions = {},
): HistorySummary {
  rejectUnknownKeys('summarizeHistory', options, OPTIONS);
  const settings = resolveOptions(options);
  const evals = new Map<string, HistoryRun[]>();
  for (const run of runs) {
    if (options.evalName !== undefined && run.evalName !== options.evalName) continue;
    const evalRuns = evals.get(run.evalName);
    if (evalRuns) evalRuns.push(run);
    else evals.set(run.evalName, [run]);
  }
  return {
    by: [...settings.by],
    mark: [...settings.mark],
    since: settings.since?.toISOString() ?? null,
    last: settings.last ?? null,
    ...(settings.k !== undefined && { k: settings.k }),
    evals: [...evals]
      .map(([name, evalRuns]) => ({ name, series: summarizeEval(name, evalRuns, settings) }))
      .filter(({ series }) => series.length > 0)
      .sort((a, b) => compareNames(a.name, b.name)),
  };
}

function resolveOptions({ by = DEFAULT_BY, mark, since, last, k }: SummaryOptions): Settings {
  if (last !== undefined && !(Number.isInteger(last) && last >= 1)) {
    throw new RangeError(
      `summarizeHistory: last must be an integer >= 1, got ${describeValue(last)}`,
    );
  }
  if (since !== undefined && Number.isNaN(since.getTime())) {
    throw new RangeError('summarizeHistory: since is an invalid date');
  }
  return {
    by,
    mark: mark ?? (by.includes('prompt') ? [] : ['prompt']),
    since,
    last,
    k: k === undefined ? undefined : passKs(k, 'summarizeHistory'),
    budget: new PassKBudget(),
  };
}

function summarizeEval(
  name: string,
  runs: readonly HistoryRun[],
  settings: Settings,
): SeriesSummary[] {
  return groupSeries(runs, (run) => run, settings.by)
    .map(({ key, items }) =>
      inContext(evalText(name, key), () => summarizeSeries(key, items, settings)),
    )
    .filter((series) => series.runs.length > 0)
    .sort((a, b) => compareNames(a.name, b.name));
}

function summarizeSeries(
  key: string[],
  runs: readonly HistoryRun[],
  { mark, since, last, k, budget }: Settings,
): SeriesSummary {
  const all = markChanges([...runs].sort(byStartTime), mark);
  const recent =
    since === undefined ? all : all.filter((run) => Date.parse(run.time) >= since.getTime());
  const window = last === undefined ? recent : recent.slice(-last);
  const completed = window.filter((run) => run.completed);
  const latest = completed.at(-1);
  return {
    key,
    name: key.length === 0 ? 'all' : key.join(SEPARATOR),
    runs: window,
    caseConsistency: caseConsistency(completed),
    scoreDistributions: scoreDistributions(completed),
    flips: flips(all, latest),
    ...(latest?.pairwise && { pairwise: latest.pairwise }),
    ...(k !== undefined &&
      latest !== undefined && {
        passK: k.map((value) => summarizePassK(latest, value, budget)),
      }),
  };
}

/**
 * Compares each completed run with the previous completed run: the dataset hash, the trial policy
 * and the marked labels.
 */
function markChanges(runs: readonly HistoryRun[], mark: readonly string[]): SeriesRun[] {
  let previous: HistoryRun | undefined;
  return runs.map((run) => {
    const before = run.completed ? previous : undefined;
    if (run.completed) previous = run;
    if (!before) return { ...run, datasetChanged: false, policyChanges: [], labelChanges: [] };
    return {
      ...run,
      datasetChanged: run.dataset.hash !== before.dataset.hash,
      policyChanges: policyChanges(before.policy, run.policy),
      labelChanges: labelChanges(before.labels, run.labels, mark),
    };
  });
}

/** Per case, `Σ passes / Σ (passes + failures)` over the runs, counted in 6 bins. */
function caseConsistency(runs: readonly SeriesRun[]): HistogramBin[] {
  const trials = new Map<string, { passes: number; n: number }>();
  for (const run of runs) {
    for (const record of run.cases) {
      const quoted = JSON.stringify(record.caseId);
      const total = trials.get(record.caseId) ?? { passes: 0, n: 0 };
      trials.set(record.caseId, {
        passes: addCounts(`passes of case ${quoted}`, total.passes, record.passes),
        n: addCounts(`counted trials of case ${quoted}`, total.n, countedTrials(record)),
      });
    }
  }
  const counts = CONSISTENCY_LABELS.map(() => 0);
  for (const { passes, n } of trials.values()) {
    if (n === 0) continue;
    const bin = consistencyBin(passes, n);
    counts[bin] = (counts[bin] ?? 0) + 1;
  }
  return CONSISTENCY_LABELS.map((binLabel, index) => ({
    label: binLabel,
    count: counts[index] ?? 0,
  }));
}

/**
 * The bin of the rate `passes / n`, in integer arithmetic so that 1/4 is exactly 25%. The test
 * `4 * passes <= 3 * n` is `passes <= 3 * (n - passes)`, which stays exact up to `n = 2^53 - 1`.
 */
function consistencyBin(passes: number, n: number): number {
  if (passes === 0) return 0;
  if (passes === n) return 5;
  if (4 * passes <= n) return 1;
  if (2 * passes <= n) return 2;
  if (passes <= 3 * (n - passes)) return 3;
  return 4;
}

/** Per scorer, its score values over the runs, in 10 bins: [0, 0.1), [0.1, 0.2), …, [0.9, 1]. */
function scoreDistributions(runs: readonly SeriesRun[]): ScoreDistribution[] {
  const counts = new Map<string, number[]>();
  for (const run of runs) {
    for (const [scorer, values] of Object.entries(run.scores)) {
      const bins = counts.get(scorer) ?? Array.from({ length: SCORE_BINS }, () => 0);
      for (const value of values) {
        const bin = Math.min(SCORE_BINS - 1, Math.floor(value * SCORE_BINS + BIN_EPSILON));
        bins[bin] = (bins[bin] ?? 0) + 1;
      }
      counts.set(scorer, bins);
    }
  }
  return [...counts]
    .sort(([a], [b]) => compareNames(a, b))
    .map(([scorer, bins]) => ({
      scorer,
      bins: bins.map((count, index) => ({ label: scoreLabel(index), count })),
    }));
}

function scoreLabel(index: number): string {
  const low = (index / SCORE_BINS).toFixed(1);
  const high = ((index + 1) / SCORE_BINS).toFixed(1);
  return index === SCORE_BINS - 1 ? `[${low}, ${high}]` : `[${low}, ${high})`;
}

/** The cases whose outcome differs between the latest run and the completed run before it. */
function flips(runs: readonly SeriesRun[], latest: SeriesRun | undefined): Flips | null {
  if (!latest) return null;
  const previous = runs.slice(0, runs.indexOf(latest)).findLast((run) => run.completed);
  if (!previous) return null;
  const before = new Map(previous.cases.map((record) => [record.caseId, record]));
  const cases = latest.cases
    .flatMap((record): Flip[] => {
      const prior = before.get(record.caseId);
      return prior && prior.outcome !== record.outcome
        ? [{ caseId: record.caseId, previous: prior, latest: record }]
        : [];
    })
    .sort((a, b) => compareNames(a.caseId, b.caseId));
  return { previousRunId: previous.runId, latestRunId: latest.runId, cases };
}
