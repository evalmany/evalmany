import type { RateDifference } from '@evalmany/core';
import type {
  CaseRecord,
  CheckRecord,
  HistoryRun,
  PairwiseSummary,
  RateEstimate,
  RunPolicy,
  StoppedBy,
} from '../read/types.js';

/** Options of `summarizeHistory`; the flags of `evalmany report` set them. */
export interface SummaryOptions {
  /**
   * The names whose values split the runs of an eval into series: labels, `config` (the hash of the
   * config of a run) and `config.<path>` (a field of the config, `config.model`). Default:
   * `['model', 'prompt']`.
   */
  by?: readonly string[] | undefined;
  /**
   * The labels whose changes inside a series are marked, for example the prompt version when the
   * series are per model. Default: `['prompt']` when `by` does not contain `prompt`, else none.
   */
  mark?: readonly string[] | undefined;
  /** Keep only the runs of this eval. */
  evalName?: string | undefined;
  /** Keep only the runs that started at or after this time. */
  since?: Date | undefined;
  /** Per series, keep only the latest n runs (an integer >= 1). Applied after `since`. */
  last?: number | undefined;
  /** Estimate pass@k and pass^k for each positive integer, using the latest completed run. Default: off. */
  k?: readonly number[] | undefined;
}

/** The report model: the runs of each eval, grouped into series. */
export interface HistorySummary {
  /** The names that define the series: labels, `config` and `config.<path>`. */
  by: string[];
  /** The labels whose changes inside a series are marked. */
  mark: string[];
  /** The `since` option, ISO 8601, or null. */
  since: string | null;
  /** The `last` option, or null. */
  last: number | null;
  /** Requested k values; absent when no estimates were requested. */
  k?: number[];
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
  /** Estimates of the latest completed run, present only when `k` was requested. */
  passK?: PassKSummary[];
  /** Pairwise summaries of the latest completed run, when recorded. */
  pairwise?: PairwiseSummary[];
}

export interface SeriesRun extends Omit<HistoryRun, 'metricCaseIds'> {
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
  latest: RunPolicy[keyof RunPolicy];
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
  latest: string;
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
  /** Known changed inputs, excluded from same-input flips. Absent when none changed. */
  inputChanged?: string[];
}

export interface Flip {
  caseId: string;
  previous: CaseRecord;
  latest: CaseRecord;
}

export interface PassKValues {
  /** Counted trials behind an available rate; absent for a change or unavailable estimate. */
  trials?: number;
  passAtK: number | null;
  passHatK: number | null;
  /** Present when the estimates are unavailable. */
  status?: 'not computed';
  /** Why neither estimate was computed. */
  reason?: string;
}

export interface PassKCase extends PassKValues {
  caseId: string;
}

export interface PassKSummary extends PassKValues {
  k: number;
  /** Verdict cases with enough counted trials, or null when early stop prevents computation. */
  included: number | null;
  /** Verdict cases with too few counted trials, or null when early stop prevents computation. */
  excluded: number | null;
  cases: PassKCase[];
}

export interface PassKCaseComparison {
  caseId: string;
  base: PassKValues;
  head: PassKValues;
  change: PassKValues;
}

export interface PassKComparison {
  k: number;
  included: number | null;
  excluded: number | null;
  base: PassKValues | null;
  head: PassKValues | null;
  /** Head minus base, without an interval or a gate. */
  change: PassKValues | null;
  cases: PassKCaseComparison[];
  status?: 'not computed';
  reason?: string;
}

/** What one side has of a series of an eval: a completed run, only runs that did not complete, or no run. */
export type SideState = 'completed' | 'incomplete' | 'none';

/** Options of `compareRuns`; the flags of `evalmany compare` set them. */
export interface CompareOptions {
  /**
   * The names whose values pair the runs: labels, `config` (the hash of the config of a run) and
   * `config.<path>` (a field of the config). The runs of an eval that have the same values of
   * these names are one series, and each series is compared on its own. A run without a value has
   * the value `-`. An empty list makes one series per eval. Default: `['model']`.
   */
  by?: readonly string[] | undefined;
  /**
   * Which cases fail the quality gate when they change from `pass` to `fail`, or had a verdict
   * in base and lose it in head: cases with one of these tags, `'all'` for every case, or
   * `'none'` for no case. Any other pass-to-fail case is `flipped` and does not fail this rule.
   * Errors fail separately, whatever this option says. Default: `['regression']`.
   */
  gateFlips?: 'all' | 'none' | readonly string[] | undefined;
  /**
   * True: regress when the paired case-mean interval is wholly below zero. Default: true.
   * The interval is unavailable with outcome-dependent early stopping.
   */
  gateRate?: boolean | undefined;
  /** Fail the head cost gate above this USD amount. Default: no cost gate. */
  maxCost?: number | undefined;
  /** Minimum compared fraction of baseline verdict cases, in (0, 1]. Default: 0.8. */
  minCoverage?: number | undefined;
  /** Accept intentional input changes and removals, but not lost verdicts. Default: false. */
  allowDatasetChange?: boolean | undefined;
  /** Estimate pass@k and pass^k over cases eligible on both sides. Default: off. */
  k?: readonly number[] | undefined;
  /** Allow a named eval that has no head runs to be removed. */
  allowRemoved?: readonly string[] | undefined;
  /** Select configs from the complete base history using CLI selector syntax. Default: all. */
  baseConfig?: readonly string[] | undefined;
  /** Select configs from the complete head history, without hiding removal evidence. Default: all. */
  headConfig?: readonly string[] | undefined;
}

/** Resolved gate settings (`flips`, `rate`, `minCoverage`, `allowDatasetChange`, optional `maxCost`). */
export interface GateRule {
  flips: 'all' | 'none' | string[];
  rate: boolean;
  minCoverage: number;
  allowDatasetChange: boolean;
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

/** Descriptive pooled rates; no independent-sample change interval. */
export interface RateChange {
  base: RateEstimate | null;
  head: RateEstimate | null;
  change: null;
}

/** Equal-weight case trial rates and their paired interval. */
export interface PairedRateChange {
  base: number | null;
  head: number | null;
  cases: number;
  baseTrials: number;
  headTrials: number;
  change: RateDifference | null;
  reason?: string;
}

/** Pairwise distributions over shared cases; differences are head minus base and never gate. */
export interface PairwiseComparison {
  name: string;
  version: string;
  base: PairwiseSummary | null;
  head: PairwiseSummary | null;
  comparedCases: number;
  baseExcluded: number;
  headExcluded: number;
  change: {
    candidate: number;
    baseline: number;
    tie: number;
    candidateShare: number;
    /** Null when a side has no verdict whose orders agreed. */
    notWorseRate: number | null;
    /** Null when a side has no recorded order agreement or disagreement. */
    orderFlipRate: number | null;
    orderFlips: number;
    orderReported: number;
  } | null;
  reason?: string;
}

/** The change of the pass rates between base and head. */
export interface PassRateChanges {
  /** The case pass rate. */
  cases: RateChange;
  /** The trial pass rate. */
  trials: RateChange;
  /** Only this paired case-mean interval controls the rate gate. */
  paired: PairedRateChange;
}

export interface TagRates extends PassRateChanges {
  tag: string;
}

/**
 * `regression`: a case that `gateFlips` covers changed from pass to fail. `errored`: a case
 * ended in error; it fails separately from quality. `flipped`: any other pass-to-fail case.
 * `improvement`: fail or error to pass. `change`: any other change.
 */
export type FlipKind = 'regression' | 'errored' | 'flipped' | 'improvement' | 'change';

/** A case in both runs whose outcome differs. */
export interface CaseFlip {
  caseId: string;
  kind: FlipKind;
  base: CaseRecord;
  head: CaseRecord;
  /**
   * For a case that changed from pass to fail when neither run stops early: the one-sided Fisher
   * exact p-value conditional on fixed counts and exchangeable trials under the null.
   * Descriptive only; dependent or replayed trials need not satisfy that assumption. Absent otherwise.
   */
  pValue?: number;
}

/** A set check in both runs whose outcome differs. */
export interface CheckFlip {
  name: string;
  /** `regression`: pass to fail. `errored`: head error. Other changes are informational. */
  kind: Exclude<FlipKind, 'flipped'>;
  base: CheckRecord;
  head: CheckRecord;
}

/** Why an eval failed the gate. Quality, errors, coverage and cost remain distinct. */
export interface GateReasons {
  /** Covered pass-to-fail cases, sorted. */
  cases: string[];
  /**
   * The ids of the cases that passed or failed in the base run and ended in `error` in the head
   * run, sorted. Every such case is here, whatever its tags and `gateFlips`: an error takes the case
   * out of the pass rates, so no rate shows it.
   */
  errored: string[];
  /** Gated base verdicts absent or replaced by skip, xfail or xpass in head, sorted. */
  removed?: string[];
  /** Fewer case results than the run planned, after sampling. */
  partial?: { ran: number; size: number };
  /** Missing baseline results for a sampled case list. */
  basePartial?: { ran: number; size: number };
  /** Set checks that changed from pass to fail, sorted. */
  checks: string[];
  missingChecks?: string[];
  /** True when the rate gate is on and the paired case-mean interval is wholly below zero. */
  trialPassRate: boolean;
  /** True when the head run stopped early (`head.stoppedBy`): the cases that did not run cannot show a regression. */
  stoppedEarly: boolean;
  /** The selected baseline stopped before completing its requested work. */
  baseStoppedBy?: StoppedBy;
  /** Missing counted observations in a fixed-trial comparison. */
  partialTrials?: string;
  cost?: { limit: number; actual: number | null };
  coverage?: { ratio: number; minimum: number };
}

/** Baseline verdict cases partition into compared, changed inputs, removed and uncounted. */
export interface Coverage {
  baseline: number;
  compared: number;
  inputChanged: number;
  removed: number;
  added: number;
  uncounted: number;
  ratio: number | null;
  accepted: boolean;
}

export type FailureCategory =
  | 'quality-regression'
  | 'errors-infrastructure'
  | 'errors-misuse'
  | 'errors-unclassified'
  | 'coverage'
  | 'cost';

export interface ErrorEvidence {
  kind: 'case' | 'check';
  name: string;
  errorClass: 'infrastructure' | 'misuse' | 'unclassified';
  /** First line, clipped and with absolute local paths removed. */
  message: string;
}

/** The comparison of one series of an eval: the latest completed base and newest head run. */
export interface EvalComparison {
  /** The name of the eval. */
  name: string;
  /** The values of the `by` names that the two runs share, in order, as in `SeriesSummary`; `-` for a missing value. Empty when `by` is empty. */
  key: string[];
  coverage: Coverage;
  /** Case sample used for this comparison, when either run recorded one. */
  sample?: NonNullable<HistoryRun['sample']>;
  failureCategories: FailureCategory[];
  errors: ErrorEvidence[];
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
  rates: PassRateChanges;
  /** Why the paired rate condition cannot fail on a series this small. */
  rateGateDiagnostic?: string;
  /** Estimates and their changes, present only when `k` was requested. */
  passK?: PassKComparison[];
  /** Pairwise verdicts over cases with the same input on both sides. */
  pairwise?: PairwiseComparison[];
  usage?: Record<string, { base: number | null; head: number | null; change: number | null }>;
  metrics?: Record<string, { base: number | null; head: number | null; change: number | null }>;
  /** Metrics that could not be scoped to the compared cases because their case ids are unknown. */
  unattributedMetrics?: { base: string[]; head: string[] };
  /** The same pass rates per tag, sorted by tag. */
  tags: TagRates[];
  /** The cases in both runs whose outcome differs: regressions first, then errored cases, then flipped cases, then improvements, then other changes. Each group is sorted by case id. */
  flips: CaseFlip[];
  /** The set checks in both runs whose outcome differs: regressions first, then improvements, then other changes. Each group is sorted by name. */
  checkFlips: CheckFlip[];
  /** Set checks present only in base or only in head, when nonempty. */
  checksOnlyBase?: string[];
  checksOnlyHead?: string[];
  /** Null when the series has no gate failure. */
  failure: GateReasons | null;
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
  coverage: Coverage;
  /** The recorded sample when the series could not be paired. */
  sample?: HistoryRun['sample'];
  failureCategories: FailureCategory[];
  errors: ErrorEvidence[];
  base: SideState;
  head: SideState;
  /**
   * Set when both sides have a completed run but no case can be compared. `uncounted`: the ids of
   * the cases that both runs have with the same input and that did not pass or fail in both.
   * `inputChanged`: the ids of the cases whose input changed. `onlyBase` and `onlyHead`: the ids of
   * the cases that only one run has. Each list is sorted.
   */
  cases?: { uncounted: string[]; inputChanged: string[]; onlyBase: string[]; onlyHead: string[] };
  /** The base had verdicts but the pair has no comparable case. */
  noComparableCases?: true;
  /** A missing head has no pass or fail verdict in its completed base. */
  baseNoVerdicts?: true;
  /** An explicit option permits the absent head eval. */
  allowedRemoval?: true;
  /** An older head run completed, but the newest run did not. */
  headNewestIncomplete?: true;
  /** The paired runs and their outcome evidence, even when no case has comparable rates. */
  comparison?: EvalComparison;
  /** Unavailable estimates and their reason, when `k` was requested. */
  passK?: PassKComparison[];
  pairwise?: PairwiseComparison[];
  checksOnlyBase?: string[];
  checksOnlyHead?: string[];
  /** Why a completed head stopped early, including a series with no base. */
  headStoppedBy?: StoppedBy;
  /** Why the completed baseline stopped early. */
  baseStoppedBy?: StoppedBy;
  /** Fewer completed case results than dataset size in a head with no completed base. */
  headPartial?: { ran: number; size: number };
  /** A failed head cost limit, including an unknown cost when no head run completed. */
  cost?: { limit: number; actual: number | null; runId?: string };
}

/** The result of `compareRuns`: coverage, failure categories and one entry for each series. */
export interface Comparison {
  /** Total coverage, including explicit exceptions. */
  coverage: Coverage;
  failureCategories: FailureCategory[];
  /** The names whose values paired the runs: labels, `config` and `config.<path>`. */
  by: string[];
  /** The rule that decided which evals regressed. */
  gate: GateRule;
  /** Series with a completed run on both sides and a comparable verdict or a coverage regression, sorted by eval name, then key. */
  evals: EvalComparison[];
  /** The other series, sorted in the same way. */
  notCompared: NotCompared[];
  /** True when any series failed the gate, in any category. */
  failed: boolean;
}
