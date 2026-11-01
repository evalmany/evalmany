export type Metadata = Record<string, string | number | boolean>;

export interface EvalCase<I, E = unknown> {
  id: string;
  input: I;
  expected?: E;
  tags?: readonly string[];
  metadata?: Metadata;
  /** Do not run the case. Its outcome is `skip`, with this reason. */
  skip?: string;
  /** The case is known to fail, for this reason. A fail becomes `xfail`; a pass becomes `xpass`. */
  xfail?: string;
}

export interface Dataset<I, E = unknown> {
  id: string;
  cases: readonly EvalCase<I, E>[];
}

export interface TokenUsage {
  inputTokens?: number;
  outputTokens?: number;
}

export interface TrialContext {
  readonly caseId: string;
  /** 1-based. Trials that end in `error` also get a number. */
  readonly attempt: number;
  /** Aborts when the run aborts or the trial times out. */
  readonly signal: AbortSignal;
  /** Set it to link the trial to a trace in your tracing backend. */
  traceId?: string;
  /** Records a named value on the trial, for example the raw response. */
  attach(name: string, value: unknown): void;
  /** Adds model token usage to the trial. Counts must be finite and >= 0; they are rounded. */
  addUsage(usage: TokenUsage): void;
  /** Records a number on the trial, for example a latency. The last value for a name wins. */
  metric(name: string, value: number): void;
  /** Ends the case with the outcome `skip`, for example when its setup failed. */
  skip(reason: string): never;
}

/** The thing under test: usually a function that production code also calls. */
export type Subject<I, O> = (input: I, ctx: TrialContext) => Promise<O>;

/** What a scorer returns. */
export interface ScoreValue {
  /** From 0 to 1. */
  value: number;
  pass: boolean;
  reason?: string;
  data?: unknown;
}

/** A score as recorded on a trial: the scorer's result plus its name and version. */
export interface Score extends ScoreValue {
  name: string;
  version: string;
}

export interface ScoreArgs<I, O, E> {
  evalCase: EvalCase<I, E>;
  output: O;
  ctx: TrialContext;
}

export interface Scorer<I, O, E = unknown> {
  name: string;
  /** Change it when the scorer's logic changes, so old and new scores are not compared. */
  version: string;
  score(args: ScoreArgs<I, O, E>): ScoreValue | Promise<ScoreValue>;
}

export type Verdict = 'all' | 'majority' | { atLeast: number };

export interface TrialPolicy {
  /** The most trials that count toward the verdict. */
  attempts: number;
  /** How many of the attempts must pass. */
  verdict: Verdict;
  /** Stop when the remaining attempts cannot change the verdict. Default: true. */
  earlyStop?: boolean;
  /** Extra trials for trials that end in `error`. They do not count as attempts. Default: 0. */
  errorRetries?: number;
}

export type CasePredicate = (evalCase: EvalCase<unknown, unknown>) => boolean;

/** What a set check computes: a value (usually a rate), whether it passes, and why. */
export type CheckValue = ScoreValue;

/** A check over many cases, for example the pass rate of one tag. */
export interface SetCheck {
  name: string;
  /** The cases that the check covers. Default: all cases. Cases with `skip` are never covered. */
  where?: CasePredicate;
  /**
   * Gets the results of the covered cases that ran to a verdict; `xfail` and `xpass` cases are left
   * out. Core decides missing, skipped and errored cases before it calls this function.
   */
  evaluate(results: readonly CaseResult[]): CheckValue;
}

export interface EvalDefinition<I, O, E = unknown> {
  name: string;
  dataset: Dataset<I, E>;
  subject: Subject<I, O>;
  scorers: readonly Scorer<I, O, E>[];
  /** Default: one attempt. */
  policy?: TrialPolicy;
  checks?: readonly SetCheck[];
}

export type TrialOutcome = 'pass' | 'fail' | 'error';
export type CaseOutcome = 'pass' | 'fail' | 'error' | 'skip' | 'xfail' | 'xpass';
export type CheckOutcome = 'pass' | 'fail' | 'error' | 'skip';

export interface ErrorInfo {
  name: string;
  message: string;
  stack?: string;
  /** The error's `cause`, for example the network error behind `fetch failed`. */
  cause?: ErrorInfo;
}

export interface Attachment {
  name: string;
  value: unknown;
}

export interface TrialResult {
  attempt: number;
  outcome: TrialOutcome;
  scores: Score[];
  durationMs: number;
  usage?: TokenUsage;
  /** Numbers that the subject recorded with `ctx.metric`, for example `firstChunkMs`. */
  metrics?: Record<string, number>;
  error?: ErrorInfo;
  traceId?: string;
  attachments: Attachment[];
}

export interface CaseResult {
  caseId: string;
  tags: readonly string[];
  outcome: CaseOutcome;
  reason?: string;
  trials: TrialResult[];
  passes: number;
  failures: number;
  errors: number;
}

export interface CheckResult {
  name: string;
  outcome: CheckOutcome;
  value?: number;
  reason?: string;
  data?: unknown;
}

export interface RunSummary {
  cases: Record<CaseOutcome, number>;
  checks: Record<CheckOutcome, number>;
  /** False when a case or a check ended in `fail` or `error`, or the token budget stopped the run. */
  ok: boolean;
  durationMs: number;
  /** Tokens of all trials of the run. */
  usage: Required<TokenUsage>;
  /** Set when the run stopped early: `tokenBudget` when the token budget was reached. */
  stoppedBy?: 'tokenBudget';
}

export interface RunResult {
  runId: string;
  evalName: string;
  datasetId: string;
  datasetHash: string;
  cases: CaseResult[];
  checks: CheckResult[];
  summary: RunSummary;
  /** Errors that reporters threw. They never change an outcome. */
  reporterErrors: ErrorInfo[];
}
