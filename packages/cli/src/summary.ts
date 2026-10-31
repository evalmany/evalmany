import type {
  Flip,
  Flips,
  HistogramBin,
  HistoryRun,
  HistorySummary,
  LabelChange,
  PolicyChange,
  ScoreDistribution,
  SeriesRun,
  SeriesSummary,
  SummaryOptions,
} from './types.js';
import { compareNames, label } from './util.js';

/** The options with their defaults. */
interface Settings {
  by: readonly string[];
  mark: readonly string[];
  since: Date | undefined;
  last: number | undefined;
}

const DEFAULT_BY = ['model', 'prompt'];
const MISSING_LABEL = '-';
const POLICY_FIELDS = ['attempts', 'verdict', 'earlyStop', 'errorRetries'] as const;
const CONSISTENCY_LABELS = ['0%', '(0, 25%]', '(25%, 50%]', '(50%, 75%]', '(75%, 100%)', '100%'];
const SCORE_BINS = 10;
// Score values such as 0.1 + 0.7 (0.7999…) belong in the bin of the decimal value that they stand for.
const BIN_EPSILON = 1e-9;

/**
 * Groups the runs by eval and series, orders each series by start time, and selects the window
 * (`since`, then `last`). For each series it computes the histograms over the completed runs in
 * the window, the flips of the latest completed run, and the dataset, policy and label changes.
 */
export function summarizeHistory(
  runs: readonly HistoryRun[],
  options: SummaryOptions = {},
): HistorySummary {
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
    evals: [...evals]
      .map(([name, evalRuns]) => ({ name, series: summarizeEval(evalRuns, settings) }))
      .filter(({ series }) => series.length > 0)
      .sort((a, b) => compareNames(a.name, b.name)),
  };
}

function resolveOptions({ by = DEFAULT_BY, mark, since, last }: SummaryOptions): Settings {
  if (last !== undefined && !(Number.isInteger(last) && last >= 1)) {
    throw new RangeError(`summarizeHistory: last must be an integer >= 1, got ${last}`);
  }
  if (since !== undefined && Number.isNaN(since.getTime())) {
    throw new RangeError('summarizeHistory: since is an invalid date');
  }
  return { by, mark: mark ?? (by.includes('prompt') ? [] : ['prompt']), since, last };
}

function summarizeEval(runs: readonly HistoryRun[], settings: Settings): SeriesSummary[] {
  const groups = new Map<string, { key: string[]; runs: HistoryRun[] }>();
  for (const run of runs) {
    const key = settings.by.map((name) => label(run.labels, name) || MISSING_LABEL);
    const id = JSON.stringify(key);
    const group = groups.get(id);
    if (group) group.runs.push(run);
    else groups.set(id, { key, runs: [run] });
  }
  return [...groups.values()]
    .map(({ key, runs: seriesRuns }) => summarizeSeries(key, seriesRuns, settings))
    .filter((series) => series.runs.length > 0)
    .sort((a, b) => compareNames(a.name, b.name));
}

function summarizeSeries(
  key: string[],
  runs: readonly HistoryRun[],
  { mark, since, last }: Settings,
): SeriesSummary {
  const all = markChanges(
    [...runs].sort(
      (a, b) => Date.parse(a.time) - Date.parse(b.time) || compareNames(a.runId, b.runId),
    ),
    mark,
  );
  const recent =
    since === undefined ? all : all.filter((run) => Date.parse(run.time) >= since.getTime());
  const window = last === undefined ? recent : recent.slice(-last);
  const completed = window.filter((run) => run.completed);
  return {
    key,
    name: key.length === 0 ? 'all' : key.join(' · '),
    runs: window,
    caseConsistency: caseConsistency(completed),
    scoreDistributions: scoreDistributions(completed),
    flips: flips(all, completed.at(-1)),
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
    const policyChanges = POLICY_FIELDS.flatMap((field): PolicyChange[] => {
      const old = before.policy[field];
      const value = run.policy[field];
      return canonicalJson(old) === canonicalJson(value) ? [] : [{ field, previous: old, value }];
    });
    const labelChanges = mark.flatMap((name): LabelChange[] => {
      const old = label(before.labels, name) || MISSING_LABEL;
      const value = label(run.labels, name) || MISSING_LABEL;
      return old === value ? [] : [{ label: name, previous: old, value }];
    });
    const datasetChanged = run.dataset.hash !== before.dataset.hash;
    return { ...run, datasetChanged, policyChanges, labelChanges };
  });
}

/** JSON with the object keys in sorted order, so that equal values give equal text. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (typeof value !== 'object' || value === null) return JSON.stringify(value);
  const keys = Object.keys(value).sort();
  const members = keys.map(
    (key) => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`,
  );
  return `{${members.join(',')}}`;
}

/** Per case, `Σ passes / Σ (passes + failures)` over the runs, counted in 6 bins. */
function caseConsistency(runs: readonly SeriesRun[]): HistogramBin[] {
  const trials = new Map<string, { passes: number; n: number }>();
  for (const run of runs) {
    for (const { caseId, passes, failures } of run.cases) {
      const total = trials.get(caseId) ?? { passes: 0, n: 0 };
      trials.set(caseId, { passes: total.passes + passes, n: total.n + passes + failures });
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

/** The bin of the rate `passes / n`, in integer arithmetic so that 1/4 is exactly 25%. */
function consistencyBin(passes: number, n: number): number {
  if (passes === 0) return 0;
  if (passes === n) return 5;
  if (4 * passes <= n) return 1;
  if (2 * passes <= n) return 2;
  if (4 * passes <= 3 * n) return 3;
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
