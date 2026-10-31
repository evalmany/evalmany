import type { CaseOutcome, TrialPolicy } from '@trialkit/core';

/** The trial policy of a run, as `RunStarted` records it: every field is set. */
export type RunPolicy = Required<TrialPolicy>;

/** A pass rate with its 95% Wilson interval. */
export interface RateEstimate {
  passes: number;
  n: number;
  /** `passes / n`. */
  rate: number;
  low: number;
  high: number;
}

/** One case of a run, from its `CaseCompleted` event. */
export interface CaseRecord {
  caseId: string;
  outcome: CaseOutcome;
  passes: number;
  failures: number;
  errors: number;
  reason?: string;
}

/** One run, read from its events. */
export interface HistoryRun {
  runId: string;
  evalName: string;
  /** The time of `RunStarted`, ISO 8601. */
  time: string;
  labels: Record<string, string>;
  dataset: { id: string; hash: string; size: number };
  policy: RunPolicy;
  /** True when the run has `RunCompleted`. A run without it stopped before the end. */
  completed: boolean;
  /** The file that holds the run. */
  file: string;
  /** The completed cases, in event order. */
  cases: CaseRecord[];
  /** The number of completed cases per outcome. */
  outcomes: Record<CaseOutcome, number>;
  /** `pass / (pass + fail)` over the cases. Null when no case passed or failed. */
  casePassRate: RateEstimate | null;
  /** `Σ passes / Σ (passes + failures)` over the cases. Null when no trial passed or failed. */
  trialPassRate: RateEstimate | null;
  /** The trials that ended in `error` (`Σ errors` over the cases). */
  errors: number;
  /** The number of `TrialCompleted` events. */
  trials: number;
  /** Token usage, summed over the trials. Null when no trial recorded usage. */
  tokens: { input: number; output: number } | null;
  /** The mean trial duration in ms. Null when the run has no trials. */
  meanTrialMs: number | null;
  /** The score values per scorer, keyed by `<name>@<version>`, in event order. */
  scores: Record<string, number[]>;
}

/** The runs read from JSON Lines files. */
export interface History {
  runs: HistoryRun[];
  /** The files and lines that were skipped, and why. */
  warnings: string[];
}

export interface SummaryOptions {
  /** The labels whose values split the runs of an eval into series. Default: `['model', 'prompt']`. */
  by?: readonly string[];
  /**
   * The labels whose changes inside a series are marked, for example the prompt version when the
   * series are per model. Default: `['prompt']` when `by` does not contain `prompt`, else none.
   */
  mark?: readonly string[];
  /** Keep only the runs of this eval. */
  evalName?: string;
  /** Keep only the runs that started at or after this time. */
  since?: Date;
  /** Per series, keep only the latest n runs (an integer >= 1). Applied after `since`. */
  last?: number;
}

export interface HistorySummary {
  /** The labels that define the series. */
  by: string[];
  /** The labels whose changes inside a series are marked. */
  mark: string[];
  /** The `since` option, ISO 8601, or null. */
  since: string | null;
  /** The `last` option, or null. */
  last: number | null;
  /** Sorted by name. */
  evals: EvalSummary[];
}

export interface EvalSummary {
  name: string;
  /** Sorted by name. */
  series: SeriesSummary[];
}

export interface SeriesSummary {
  /** The values of the `by` labels, in order; `-` for a missing label. */
  key: string[];
  /** The key values joined with ` · `, or `all` when `by` is empty. */
  name: string;
  /**
   * The runs in the window, oldest first. Runs with `completed: false` are not in trends,
   * histograms or flips.
   */
  runs: SeriesRun[];
  /**
   * Per case, the trial pass rate over the completed runs in the window, in 6 bins:
   * 0%, (0, 25%], (25%, 50%], (50%, 75%], (75%, 100%), 100%. Cases with no counted trial are left out.
   */
  caseConsistency: HistogramBin[];
  /** Per scorer, the score values of the completed runs in the window, in 10 bins on [0, 1]. */
  scoreDistributions: ScoreDistribution[];
  /**
   * The cases whose outcome changed from the previous completed run to the latest completed run
   * in the window. The previous run can be outside the window. Null when there are not two runs.
   */
  flips: Flips | null;
}

export interface SeriesRun extends HistoryRun {
  /**
   * True when the dataset hash differs from the previous completed run of the series, also when
   * that run is outside the window. Always false for an incomplete run.
   */
  datasetChanged: boolean;
  /**
   * The fields of the trial policy that differ from the previous completed run of the series
   * (compared as canonical JSON), also when that run is outside the window. Empty for the first
   * run and for an incomplete run. Like a dataset change, a policy change means that the rates do
   * not compare.
   */
  policyChanges: PolicyChange[];
  /**
   * The marked labels whose value differs from the previous completed run of the series, also
   * when that run is outside the window. Empty for the first run and for an incomplete run.
   */
  labelChanges: LabelChange[];
}

export interface PolicyChange {
  field: keyof RunPolicy;
  /** The value in the previous completed run. */
  previous: RunPolicy[keyof RunPolicy];
  /** The value in this run. */
  value: RunPolicy[keyof RunPolicy];
}

export interface LabelChange {
  label: string;
  /** The value in the previous completed run; `-` when the label was missing. */
  previous: string;
  /** The value in this run; `-` when the label is missing. */
  value: string;
}

export interface HistogramBin {
  /** For example `(25%, 50%]` or `[0.3, 0.4)`. */
  label: string;
  count: number;
}

export interface ScoreDistribution {
  /** `<name>@<version>`. */
  scorer: string;
  bins: HistogramBin[];
}

export interface Flips {
  previousRunId: string;
  latestRunId: string;
  /** Sorted by case id. Only cases that are in both runs. */
  cases: Flip[];
}

export interface Flip {
  caseId: string;
  previous: CaseRecord;
  latest: CaseRecord;
}
