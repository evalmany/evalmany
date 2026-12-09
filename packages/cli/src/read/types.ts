import type {
  CaseCompleted,
  CaseOutcome,
  CheckOutcome,
  RunStarted,
  RunSummary,
  Span,
  TrialOutcome,
} from '@trialkit/core';
import type { LogEntry } from '@trialkit/core/internal';
import type { FileRuns } from '@trialkit/core/node';

/** The trial policy of a run, as `RunStarted` records it: every field is set. */
export type RunPolicy = RunStarted['policy'];

/** Why a run stopped early: core writes `tokenBudget`, `signal` or `error`; a newer writer may add others. */
export type StoppedBy = NonNullable<RunSummary['stoppedBy']> | (string & {});

/** A pass rate with its 95% Wilson bounds when available. */
export interface RateEstimate {
  passes: number;
  n: number;
  /** `passes / n`. */
  rate: number;
  low?: number;
  high?: number;
}

/** Error evidence kept before trial details are discarded. Old writers may omit the class. */
export interface RecordedError {
  errorClass?: 'infrastructure' | 'misuse';
  message?: string;
}

/** One case of a run, from its `CaseStarted` and `CaseCompleted` events. */
export interface CaseRecord {
  caseId: string;
  /** Tags recorded at case start or, for a case that did not start, at completion. */
  tags: string[];
  outcome: CaseOutcome;
  passes: number;
  failures: number;
  errors: number;
  reason?: string;
  error?: RecordedError;
  test?: CaseCompleted['test'];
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
  errorClass?: 'infrastructure' | 'misuse';
}

/** The fields of `data.judge` that decide whether two judges compare. */
type JudgeField =
  | 'template'
  | 'model'
  | 'promptHash'
  | 'settingsHash'
  | 'promptSource'
  | 'replyModel'
  | 'decisionReplyModel';

/** The fields that a list leaves out when no score carried the field. */
type OptionalJudgeField = Exclude<JudgeField, 'template' | 'model' | 'promptHash'>;

export const JUDGE_FIELDS: readonly JudgeField[] = [
  'template',
  'model',
  'promptHash',
  'settingsHash',
  'promptSource',
  'replyModel',
  'decisionReplyModel',
];
export const JUDGE_NAMES: Record<JudgeField, string> = {
  template: 'template',
  model: 'model',
  promptHash: 'prompt hash',
  settingsHash: 'settings hash',
  promptSource: 'prompt source',
  replyModel: 'reply model',
  decisionReplyModel: 'decision reply model',
};

/**
 * The values of `data.judge` that a score carries. A field is set only when it is a string.
 * `promptSource` is `built-in` or `override` (`@trialkit/judge`); a record that has a `template`
 * and no source is one from before the field, which has only built-in prompts, so it is `built-in`.
 */
export type JudgeFields = Partial<Record<JudgeField, string>>;

/** One score of a trial, from its `TrialCompleted` event. */
export interface TrialScore {
  name: string;
  version: string;
  value: number;
  pass: boolean;
  reason?: string;
  judge: JudgeFields;
  /** Pairwise label and order agreement, when recorded by a preference scorer. */
  label?: string;
  orderConsistent?: boolean;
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
export type TrialRecordsByRun = ReadonlyMap<string, ReadonlyMap<string, readonly TrialRecord[]>>;

/**
 * What a run recorded about one scorer: the values that the scores of its trials carry. A list has
 * one value, unless the run mixed values. Each list is sorted.
 */
export interface ScorerRecord {
  name: string;
  versions: string[];
  /**
   * The values of `data.judge` in the scores. A list is empty when no score has the field, except
   * the optional fields (`settingsHash`, `promptSource`, `replyModel`, `decisionReplyModel`): they
   * are absent when no score carried one. The two reply models list every model that answered, so
   * a case that the fallback decided adds the fallback's model.
   */
  judge: Record<Exclude<JudgeField, OptionalJudgeField>, string[]> &
    Partial<Record<OptionalJudgeField, string[]>>;
}

/** Pairwise verdict counts for one case or for all counted trials of a scorer. */
export interface PairwiseCounts {
  candidate: number;
  baseline: number;
  tie: number;
  orderFlips: number;
  orderReported: number;
  /** Candidate wins or ties whose order-consistency flag is true. */
  agreedNotWorse: number;
}

export interface PairwiseCase extends PairwiseCounts {
  caseId: string;
}

export interface PairwiseSummary extends PairwiseCounts {
  name: string;
  version: string;
  n: number;
  /** (candidate + tie / 2) / n: the win rate, with a tie as half a win. Not a binomial rate. */
  candidateShare: number;
  /** An approximate nominal 95% interval of `candidateShare`, adjusted for case clustering. */
  candidateShareInterval: { low: number; high: number };
  /**
   * `agreedNotWorse / (orderReported - orderFlips)`: candidate wins and ties among verdicts whose
   * two orders agreed. A score without `orderConsistent` is excluded. Null when no verdict has
   * recorded agreement.
   */
  notWorseRate: number | null;
  /** The approximate nominal 95% interval of `notWorseRate`; 0 to 1 when it is null. */
  notWorseInterval: { low: number; high: number };
  /** orderFlips / orderReported; null when no score recorded `orderConsistent`. */
  orderFlipRate: number | null;
  /** The approximate nominal 95% interval of `orderFlipRate`; 0 to 1 when it is null. */
  orderFlipInterval: { low: number; high: number };
  cases: PairwiseCase[];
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
  /** The planned sample, including a plan that selected the full dataset. */
  sample?: NonNullable<RunStarted['sample']>;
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
  /** Classification of `summary.error` in `RunCompleted`, when present. */
  errorClass?: NonNullable<RecordedError['errorClass']>;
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
  /** Case ids at the same positions as each metric's values. Absent when not known. */
  metricCaseIds?: Readonly<Record<string, readonly string[]>>;
  /** The mean trial duration in ms. Null when the run has no trials. */
  meanTrialMs: number | null;
  /** Recorded score values nested by raw scorer name, then raw version. */
  scores: Record<string, Record<string, number[]>>;
  /** The scorers of the run, sorted by name. */
  scorers: ScorerRecord[];
  /** Pairwise scorer summaries, absent when the run has no recognized pairwise verdicts. */
  pairwise?: PairwiseSummary[];
}

/** The runs read from JSON Lines files. */
export interface History {
  runs: HistoryRun[];
  /** The files and lines that were skipped, and why. */
  warnings: string[];
  /** Input files and their preparation status, before run deduplication. */
  files?: Pick<FileRuns, 'file' | 'status'>[];
}
