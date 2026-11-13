import type {
  CaseOutcome,
  CheckOutcome,
  RateDifference,
  RunSummary,
  Span,
  TrialOutcome,
  TrialPolicy,
} from '@trialkit/core';
import type { LogEntry } from '@trialkit/core/util';

/** The trial policy of a run, as `RunStarted` records it: every field is set. */
export type RunPolicy = Required<TrialPolicy>;

/** Why a run stopped early: core writes `tokenBudget`, `signal` or `error`; a newer writer may add others. */
export type StoppedBy = NonNullable<RunSummary['stoppedBy']> | (string & {});

/** A pass rate with its 95% Wilson interval. */
export interface RateEstimate {
  passes: number;
  n: number;
  /** `passes / n`. */
  rate: number;
  low: number;
  high: number;
}

/** One case of a run, from its `CaseStarted` and `CaseCompleted` events. */
export interface CaseRecord {
  caseId: string;
  /** The tags of the case. Empty for a case that was skipped before it started. */
  tags: string[];
  outcome: CaseOutcome;
  passes: number;
  failures: number;
  errors: number;
  reason?: string;
  /**
   * `inputHash` of `CaseCompleted`: `sha256:` and the hash of the input of the case. Absent for a
   * case that did not start, for a test body that never called `run`, and in a run that an earlier
   * writer made.
   */
  inputHash?: string;
}

/** One set check of a run, from its `CheckCompleted` event. */
export interface CheckRecord {
  name: string;
  outcome: CheckOutcome;
  reason?: string;
}

/** The fields of `data.judge` that decide whether two judges compare. */
export type JudgeField = 'template' | 'model' | 'promptHash' | 'settingsHash';

export const JUDGE_FIELDS: readonly JudgeField[] = [
  'template',
  'model',
  'promptHash',
  'settingsHash',
];
export const JUDGE_NAMES: Record<JudgeField, string> = {
  template: 'template',
  model: 'model',
  promptHash: 'prompt hash',
  settingsHash: 'settings hash',
};

/** The values of `data.judge` that a score carries. A field is set only when it is a string. */
export type JudgeFields = Partial<Record<JudgeField, string>>;

/** One score of a trial, from its `TrialCompleted` event. */
export interface TrialScore {
  name: string;
  version: string;
  value: number;
  pass: boolean;
  reason?: string;
  judge: JudgeFields;
}

/** A completed trial, or a started trial with logs and no completion. */
export interface TrialRecord {
  /** The number of the trial in its case, from 1. */
  trial: number;
  /** Absent when no trial completion was recorded. */
  outcome?: TrialOutcome;
  /** Empty when no trial completion was recorded. */
  scores: TrialScore[];
  /** `<name>: <message>` of the error that ended the trial. In a `fail`: of what the task threw. */
  error?: string;
  /**
   * The `run` attachment: the input of the task call and, when the task returned, its output. Absent
   * when the trial has none: it ended before the call settled, or its writer did not record it.
   */
  run?: { input: unknown; output?: unknown };
  /** Valid recorded spans in record order, or absent when not recorded. */
  spans?: readonly Span[];
  /** Valid log entries in sequence order. */
  logs?: LogEntry[];
}

/** The trials of the runs, per run id and then per case id, in trial order. `readTrials` makes it. */
export type Trials = ReadonlyMap<string, ReadonlyMap<string, readonly TrialRecord[]>>;

/**
 * What a run recorded about one scorer: the values that the scores of its trials carry. A list has
 * one value, unless the run mixed values. Each list is sorted.
 */
export interface ScorerRecord {
  name: string;
  versions: string[];
  /**
   * The values of `data.judge` in the scores. A list is empty when no score has the field, except
   * `settingsHash`: it is absent when no score carried one.
   */
  judge: Record<Exclude<JudgeField, 'settingsHash'>, string[]> & { settingsHash?: string[] };
}

/** One run, read from its events. */
export interface HistoryRun {
  runId: string;
  evalName: string;
  /** The time of `RunStarted`, ISO 8601. */
  time: string;
  labels: Record<string, string>;
  /**
   * The `config` of `RunStarted`: what the run was configured with (a JSON object). Absent when the
   * run recorded none.
   */
  config?: Record<string, unknown>;
  /** The `configHash` of `RunStarted`: `sha256:` and the hash of the canonical JSON of `config`. Absent when the run recorded none. */
  configHash?: string;
  dataset: { id: string; hash: string; size: number };
  policy: RunPolicy;
  /** True when the run has `RunCompleted`. A run without it stopped before the end. */
  completed: boolean;
  /**
   * `summary.ok` of `RunCompleted`: false when a case or a set check failed or errored, or the run
   * stopped early. Null for a run without `RunCompleted`.
   */
  ok: boolean | null;
  /** `summary.stoppedBy` of `RunCompleted`. Absent when the run did not stop early, and for a run without `RunCompleted`. */
  stoppedBy?: StoppedBy;
  /** The file that holds the run. */
  file: string;
  /** The completed cases, in event order. */
  cases: CaseRecord[];
  /** The completed set checks, in event order. */
  checks: CheckRecord[];
  /** The number of completed cases per outcome. */
  outcomes: Record<CaseOutcome, number>;
  /** `pass / (pass + fail)` over the cases. Null when no case passed or failed. */
  casePassRate: RateEstimate | null;
  /** `Σ passes / Σ (passes + failures)` over the cases that passed or failed. Null when there is none. */
  trialPassRate: RateEstimate | null;
  /** The trials that ended in `error` (`Σ errors` over the cases). */
  errors: number;
  /** The number of `TrialCompleted` events. */
  trials: number;
  /** Token usage, summed over the trials. Null when no trial recorded usage. */
  tokens: { input: number; output: number; cached?: number; reasoning?: number } | null;
  /** Complete cost in USD, or null when any trial's cost is unknown. */
  cost?: number | null;
  /** Usage attributed to scorers, when recorded. */
  scorerTokens?: number | null;
  scorerCost?: number | null;
  /** Recorded trial metric values, grouped by their unit-less names. */
  metrics?: Record<string, number[]>;
  /** The mean trial duration in ms. Null when the run has no trials. */
  meanTrialMs: number | null;
  /** The score values per scorer, keyed by `<name>@<version>`, in event order. */
  scores: Record<string, number[]>;
  /** The scorers of the run, sorted by name. */
  scorers: ScorerRecord[];
}

/** The runs read from JSON Lines files. */
export interface History {
  runs: HistoryRun[];
  /** The files and lines that were skipped, and why. */
  warnings: string[];
}

export interface SummaryOptions {
  /**
   * The names whose values split the runs of an eval into series: labels, `config` (the hash of the
   * config of a run) and `config.<path>` (a field of the config, `config.model`). Default:
   * `['model', 'prompt']`.
   */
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
  /** The names that define the series: labels, `config` and `config.<path>`. */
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
  /**
   * The values of the `by` names, in order, as the reports show them: `-` for a value that the run
   * lacks. When two series of the eval would have the same name, each string that reads like
   * another kind of value has JSON quotes (`"null"`, `"-"`), and each config hash is in full.
   */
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
  /**
   * The value in the previous completed run; `-` when the label was missing. An empty label is
   * `""`. When the two values would show the same text, each shows in JSON quotes: `"-"` is the
   * label `-`.
   */
  previous: string;
  /** The value in this run, as in `previous`. */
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

/** What one side has of a series of an eval: a completed run, only runs that did not complete, or no run. */
export type SideState = 'completed' | 'incomplete' | 'none';

export interface CompareOptions {
  /**
   * The names whose values pair the runs: labels, `config` (the hash of the config of a run) and
   * `config.<path>` (a field of the config). The runs of an eval that have the same values of
   * these names are one series, and each series is compared on its own. A run without a value has
   * the value `-`. An empty list makes one series per eval. Default: `['model']`.
   */
  by?: readonly string[];
  /**
   * Which cases fail the gate when they change from `pass` to `fail` or `error`, or had a verdict
   * in base and lose it in head: cases with one of these tags, `'all'` for every case, or
   * `'none'` for no case. A list needs at least one non-empty tag. Any other case that
   * changed from `pass` to `fail` is `flipped`: the comparison lists it, and it does not make the
   * eval regress. A case that ended in `error` makes the eval regress whatever this option says
   * (see `Regression.errored`). Default: `['regression']`.
   */
  gateFlips?: 'all' | 'none' | readonly string[];
  /**
   * True: an eval regressed when the 95% interval of the change of its overall trial pass rate is
   * below 0. False: an eval does not regress for this reason. Default: true.
   */
  gateRate?: boolean;
  /** Fail the head cost gate above this USD amount. Default: no cost gate. */
  maxCost?: number;
}

/** The rule that decided which evals regressed: `gateFlips` and `gateRate` of `compareRuns`, with their defaults. */
export interface GateRule {
  flips: 'all' | 'none' | string[];
  rate: boolean;
  maxCost?: number;
}

/** The run that one side contributes for a series. */
export interface RunRef {
  runId: string;
  /** The time of `RunStarted`, ISO 8601. */
  time: string;
  labels: Record<string, string>;
  /** The file that holds the run. */
  file: string;
  /** How many runs of the series this side has, completed or not. The comparison uses the latest completed one. */
  runs: number;
  /** The recorded trial policy, for warnings about early-stopped trial rates. */
  policy: RunPolicy;
  /** `stoppedBy` of the `RunCompleted` of the run. Absent when the run did not stop early. */
  stoppedBy?: StoppedBy;
}

export type DifferenceKind = 'dataset' | 'policy' | 'scorer' | 'judge' | 'config' | 'label';

/** One thing that differs between the base run and the head run. */
export interface Difference {
  /**
   * A `label` or `config` difference is information: labels such as `commit` differ in most
   * comparisons, and a config is what a comparison of two configs is about. The other kinds are
   * warnings: the outcomes and the pass rates of the two runs may not compare.
   */
  kind: DifferenceKind;
  /**
   * What differs: `hash`, a policy field, a label, a field of the config (`model`, or `hash` when
   * a run has no config to compare field by field), `<scorer> version`, `<scorer> template`,
   * `<scorer> model`, `<scorer> prompt hash` or `<scorer> settings hash`.
   */
  name: string;
  /**
   * The value in the base run, or `-` when the base run has none. Several values are joined with
   * `, `. A config value that is longer than 40 characters, or that has a line break, is its short
   * hash. When `base` and `head` would show the same text, each shows as its exact text: a string
   * that reads like another kind of value in JSON quotes (`"null"` and `null`), a list as JSON
   * (`["a, b"]`), and a config hash in full.
   */
  base: string;
  /** The value in the head run, as in `base`. */
  head: string;
}

export interface RateChange {
  base: RateEstimate | null;
  head: RateEstimate | null;
  /** `head - base`, with its 95% interval. Null when a side has no counted case or trial. */
  change: RateDifference | null;
}

export interface PassRates {
  /** The case pass rate. */
  cases: RateChange;
  /** The trial pass rate. */
  trials: RateChange;
}

export interface TagRates extends PassRates {
  tag: string;
}

/**
 * `regression`: a case that `gateFlips` covers changed from pass to fail or error. `errored`: any
 * other case that passed or failed in the base run and ended in `error` in the head run; it fails
 * the gate too. `flipped`: any other case that changed from pass to fail. `improvement`: fail or
 * error to pass. `change`: any other change.
 */
export type FlipKind = 'regression' | 'errored' | 'flipped' | 'improvement' | 'change';

/** A case in both runs whose outcome differs. */
export interface CaseFlip {
  caseId: string;
  kind: FlipKind;
  base: CaseRecord;
  head: CaseRecord;
}

/** A set check in both runs whose outcome differs. */
export interface CheckFlip {
  name: string;
  /** `regression`: pass to fail or error. `improvement`: fail or error to pass. `change`: any other change. */
  kind: Exclude<FlipKind, 'errored' | 'flipped'>;
  base: CheckRecord;
  head: CheckRecord;
}

/** Why an eval counts as a regression. At least one of the reasons applies. */
export interface Regression {
  /** The ids of the cases that changed from pass to fail or error and that `gateFlips` covers (the `regression` flips), sorted. */
  cases: string[];
  /**
   * The ids of the cases that passed or failed in the base run and ended in `error` in the head
   * run, sorted. Every such case is here, whatever its tags and `gateFlips`: an error takes the case
   * out of the pass rates, so no rate shows it.
   */
  errored: string[];
  /** Gated base verdicts absent or replaced by skip, xfail or xpass in head, sorted. */
  removed?: string[];
  /** Fewer case results than RunStarted.dataset.size. Absent when every case has a result. */
  partial?: { ran: number; size: number };
  /** Set checks that regressed or lost a base verdict, sorted. */
  checks: string[];
  /** True when `gateRate` is on and the 95% interval of the change of the overall trial pass rate is below 0. */
  trialPassRate: boolean;
  /** True when the head run stopped early (`head.stoppedBy`): the cases that did not run cannot show a regression. */
  stoppedEarly: boolean;
  cost?: { limit: number; actual: number | null };
}

/** The comparison of one series of an eval: the latest completed run of each side. */
export interface EvalComparison {
  /** The name of the eval. */
  name: string;
  /** The values of the `by` names that the two runs share, in order, as in `SeriesSummary`; `-` for a missing value. Empty when `by` is empty. */
  key: string[];
  base: RunRef;
  head: RunRef;
  /** What differs between the two runs: the dataset, the trial policy, the scorers, the judges, the config and the labels. */
  differences: Difference[];
  cases: {
    /**
     * The number of cases in both runs that were compared: the ones whose input is the same in
     * both runs, or is not recorded in one of them. The flips cover all of them.
     */
    compared: number;
    /**
     * The ids of the cases in both runs that did not pass or fail in both (`error`, `skip`, `xfail`
     * or `xpass` in at least one run), sorted. The rates and the tags leave them out, so that both
     * sides count the same cases.
     */
    uncounted: string[];
    /**
     * The ids of the cases in both runs whose input hash differs, sorted. The comparison leaves
     * them out: they have no flip, no rate and no tag, because the two runs did not run the same
     * input.
     */
    inputChanged: string[];
    /** The ids of the cases that only the base run has, sorted. */
    onlyBase: string[];
    /** The ids of the cases that only the head run has, sorted. */
    onlyHead: string[];
  };
  /** The pass rates over the cases in both runs that passed or failed in both. */
  rates: PassRates;
  usage?: Record<string, { base: number | null; head: number | null; change: number | null }>;
  metrics?: Record<string, { base: number | null; head: number | null; change: number | null }>;
  /** The same pass rates per tag, sorted by tag. */
  tags: TagRates[];
  /** The cases in both runs whose outcome differs: regressions first, then errored cases, then flipped cases, then improvements, then other changes. Each group is sorted by case id. */
  flips: CaseFlip[];
  /** The set checks in both runs whose outcome differs: regressions first, then improvements, then other changes. Each group is sorted by name. */
  checkFlips: CheckFlip[];
  /** Set checks present only in base or only in head, when nonempty. */
  checksOnlyBase?: string[];
  checksOnlyHead?: string[];
  /** Null when the eval did not regress. */
  regression: Regression | null;
}

/**
 * A series that cannot be compared, because a side has no completed run of it, or because the two
 * runs have no case that both can be compared on: no case passed or failed in both runs.
 */
export interface NotCompared {
  /** The name of the eval. */
  name: string;
  /** As in `EvalComparison`. */
  key: string[];
  base: SideState;
  head: SideState;
  /**
   * Set when both sides have a completed run but no case can be compared. `uncounted`: the ids of
   * the cases that both runs have with the same input and that did not pass or fail in both.
   * `inputChanged`: the ids of the cases whose input changed. `onlyBase` and `onlyHead`: the ids of
   * the cases that only one run has. Each list is sorted.
   */
  cases?: { uncounted: string[]; inputChanged: string[]; onlyBase: string[]; onlyHead: string[] };
  checksOnlyBase?: string[];
  checksOnlyHead?: string[];
  /** Why a completed head stopped early, including a series with no base. */
  headStoppedBy?: StoppedBy;
  /** Fewer completed case results than dataset size in a head with no completed base. */
  headPartial?: { ran: number; size: number };
  /** A failed head cost limit, including an unknown cost when no head run completed. */
  cost?: { limit: number; actual: number | null; runId?: string };
}

export interface Comparison {
  /** The names whose values paired the runs: labels, `config` and `config.<path>`. */
  by: string[];
  /** The rule that decided which evals regressed. */
  gate: GateRule;
  /** Series with a completed run on both sides and a comparable verdict or a coverage regression, sorted by eval name, then key. */
  evals: EvalComparison[];
  /** The other series, sorted in the same way. */
  notCompared: NotCompared[];
  /** True for an eval regression, incomplete or partial head, stopped head, or failed cost limit. */
  regressed: boolean;
}
