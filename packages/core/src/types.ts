import type { Span } from './spans.js';

export type Metadata = Record<string, string | number | boolean>;

/** The maximum number of cases and a seed for stable case selection. */
export interface SampleOptions {
  cases: number;
  seed: string;
}

/**
 * One case of a dataset. A `tags`, `metadata`, `skip` or `xfail` that is `undefined` or `null`
 * (from JavaScript or JSON) is not given.
 */
export interface EvalCase<I, E = unknown> {
  /** A non-empty string, unique within the dataset. */
  id: string;
  input: I;
  expected?: E;
  /** An array of strings. */
  tags?: readonly string[];
  metadata?: Metadata;
  /** Do not run the case. Its outcome is `skip`, with this reason: a non-empty string. */
  skip?: string;
  /**
   * The case is known to fail, for this reason: a non-empty string. A fail becomes `xfail`; a pass
   * becomes `xpass`.
   */
  xfail?: string;
}

/** The cases of an eval. */
export interface Dataset<I, E = unknown> {
  /**
   * A non-empty string that names the dataset. Default: the eval name. A value of `undefined` or
   * `null` (from JavaScript or JSON) takes the default too. It is not part of the dataset hash.
   */
  id?: string;
  /** At least one case. Case ids are unique. */
  cases: readonly EvalCase<I, E>[];
}

/** Token counts and cost. Counts are finite and >= 0; an absent field is unknown, not zero. */
export interface TokenUsage {
  inputTokens?: number | undefined;
  outputTokens?: number | undefined;
  cachedInputTokens?: number | undefined;
  reasoningTokens?: number | undefined;
  /** Cost in USD. Absent when unknown. */
  cost?: number | undefined;
}

/** Usage accepted from an AI SDK v6 or v7 result, including its detailed token counts. */
export interface UsageInput extends TokenUsage {
  inputTokenDetails?: { cacheReadTokens?: number | undefined } | undefined;
  outputTokenDetails?: { reasoningTokens?: number | undefined } | undefined;
}

/** Usage of the task and of scorers, when a scorer reported usage. */
export interface UsageBy {
  task?: TokenUsage;
  scorers?: TokenUsage;
}

/** What a task, scorer or test body can record while one trial runs. */
export interface TrialContext {
  readonly caseId: string;
  /** The number of the trial, from 1. Trials that end in `error` also get a number. */
  readonly trial: number;
  /** Aborts when the run aborts, the trial times out, or the trial ends. */
  readonly signal: AbortSignal;
  /**
   * Set it to a string to link the trial to a trace in your tracing backend. A value that is not a
   * string, `null` included, makes the assignment throw a `TypeError`: an event with it would not
   * match the schema.
   */
  traceId?: string;
  /**
   * Snapshots a named value on the trial, for example the raw response. The value must be JSON: an
   * object made by `{}`, an array, a string, a finite number, a boolean, `null` or `undefined`
   * (recorded as `null`), or an object with `toJSON`, such as a `Date`. A `Map`, a class instance, a
   * `bigint`, a `NaN` and a value with more than 499 levels of arrays and objects make the call throw
   * a `TypeError`, so that the line of the task is in the stack. `name` must be a string.
   */
  attach(name: string, value: unknown): void;
  /** Records a bounded, trial-local message and optional JSON data. */
  log(message: string, data?: unknown): void;
  /** Validates and snapshots a finished span. Calls after trial end do nothing. */
  span(span: Span): void;
  /** Recorded spans in record order. Neither the view nor its snapshots can mutate the store. */
  readonly spans: readonly Span[];
  /** Adds model token usage to the trial. Counts must be finite and >= 0; they are rounded. Null fields are absent. */
  addUsage(usage: UsageInput): void;
  /** Records a number under a string name. The last value for a name wins. */
  metric(name: string, value: number): void;
  /** Ends the case with the outcome `skip`, with a string reason. */
  skip(reason: string): never;
}

/** The thing under test: usually a function that production code also calls. */
export type Task<I, O> = (input: I, ctx: TrialContext) => O | Promise<O>;

/**
 * What a scorer or a set check returns. Core checks it: `value` must be a number, `pass` a boolean,
 * `reason`, when it is there, a string, and `data`, when it is there, JSON (see `attach`). A result
 * that is not valid ends the trial, or the set check, in `error`.
 */
export interface ScoreValue {
  /** The value of a scorer is from 0 to 1. The value of a set check is any finite number. */
  value: number;
  pass: boolean;
  reason?: string;
  /** Free-form data that the event records. It must be JSON, as the value of `attach` must. */
  data?: unknown;
}

/** A sealed score: the scorer's result plus its name and version. */
export interface Score extends Readonly<ScoreValue> {
  readonly name: string;
  readonly version: string;
}

export interface ScoreArgs<I, O, E = unknown> {
  evalCase: EvalCase<I, E>;
  output: O;
  ctx: TrialContext;
  /** Core always supplies this list. Optional for direct calls of a scorer. */
  spans?: readonly Span[] | undefined;
}

/** Grades the output of one trial. `name` and `version` identify its scores across runs. */
export interface Scorer<I, O, E = unknown> {
  name: string;
  /** Change it when the scorer's logic changes, so old and new scores are not compared. */
  version: string;
  score(args: ScoreArgs<I, O, E>): ScoreValue | Promise<ScoreValue>;
}

/**
 * Checks that a scorer takes every output of the task. `Scorer.score` is a method, so TypeScript
 * compares its argument in both directions, and a `string` scorer would accept a task that can
 * return `null`. This type gives `score` as a function property, which TypeScript compares
 * strictly, and `EvalDefinition.scorers` must also be an array of it. It checks only the output:
 * a dataset loaded from a file has `unknown` expected values, which typed pickers may still read.
 * It is `unknown` while the output is `unknown`, as in the test form, where the task is not known.
 */
type TakesOutput<O> = NoInfer<
  unknown extends O
    ? unknown
    : Omit<Scorer<unknown, O>, 'score'> & {
        // biome-ignore lint/suspicious/noExplicitAny: the input and the expected value are not checked here; `unknown` or `never` would also constrain them or the inference of scorer factories.
        score: (args: ScoreArgs<any, O, any>) => ScoreValue | Promise<ScoreValue>;
      }
>;

/** How many of the configured `trials` must pass: all, more than half, or at least `atLeast`. */
export type Verdict = 'all' | 'majority' | { atLeast: number };

/**
 * The trial policy: how many trials a case runs and how they decide its verdict. A definition and
 * the options of `describeEval` take these fields at their top level, and `RunStarted` records
 * them with their defaults. Each field that is missing, `undefined` or `null` takes its default.
 */
export interface TrialPolicy {
  /** The most trials that count toward the verdict. An integer >= 1. Default: 1. */
  trials?: number | null | undefined;
  /**
   * How many of the trials must pass. `{ atLeast: n }` needs an integer `n` from 1 to `trials`.
   * Default: `'all'`.
   */
  verdict?: Verdict | null | undefined;
  /** Stop when the remaining trials cannot change the verdict. A boolean. Default: true. */
  earlyStop?: boolean | null | undefined;
  /**
   * Extra trials for trials that end in `error` (a timeout, an HTTP error, a network error). They
   * do not count toward `trials`. Default: 0.
   */
  errorRetries?: number | null | undefined;
}

/** Selects cases. Core uses the result as a boolean: a falsy result leaves the case out. */
export type CasePredicate = (evalCase: EvalCase<unknown, unknown>) => boolean;

/** A check over many cases, for example the pass rate of one tag. Its name is unique in the eval. */
export interface SetCheck {
  name: string;
  /** The cases that the check covers. Default: all cases. Cases with `skip` are never covered. */
  where?: CasePredicate | undefined;
  /**
   * Gets the results of the covered cases that ran to a verdict; `xfail` and `xpass` cases are left
   * out. Core decides missing, skipped and errored cases before it calls this function. Core checks
   * the result as it checks the result of a scorer (see `ScoreValue`). A value that it throws is a
   * `fail` with the message as the reason, unless the value is about infrastructure (`error`).
   */
  evaluate(results: readonly CaseResult[]): ScoreValue;
}

/** An eval as data. The fields of `TrialPolicy` are at its top level; the default is one trial. */
export interface EvalDefinition<I, O, E = unknown> extends TrialPolicy {
  /** A non-empty string. */
  name: string;
  dataset: Dataset<I, E>;
  task: Task<I, O>;
  /**
   * At least one, with unique names. `NoInfer`: the dataset and the task decide `I`, `O` and `E`,
   * so a scorer from a factory whose generics default to `unknown` cannot widen them. Each scorer
   * must take every output of the task: a `string` scorer for a task that can return `null` is a
   * type error.
   */
  scorers: readonly Scorer<NoInfer<I>, NoInfer<O>, NoInfer<E>>[] & readonly TakesOutput<O>[];
  checks?: readonly SetCheck[] | undefined;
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

interface RecordedError extends Readonly<ErrorInfo> {
  readonly cause?: RecordedError;
}

export interface Attachment {
  name: string;
  value: unknown;
}

export interface TrialResult {
  readonly trial: number;
  readonly outcome: TrialOutcome;
  readonly scores: readonly Score[];
  readonly durationMs: number;
  readonly usage?: Readonly<TokenUsage>;
  readonly usageBy?: { readonly [Source in keyof UsageBy]: Readonly<TokenUsage> };
  /** Finished spans in record order. Absent when the trial recorded none. */
  readonly spans?: readonly Readonly<Span>[];
  /** Numbers that the task recorded with `ctx.metric`, for example `firstChunkMs`. */
  readonly metrics?: Readonly<Record<string, number>>;
  /**
   * Why the trial ended in `error`. In a `fail` of the definition form: the value that the task
   * threw (not about infrastructure), so no scorer ran.
   */
  readonly error?: RecordedError;
  /** Recorded classification for an error outcome; absent on ordinary failures. */
  readonly errorClass?: 'infrastructure' | 'misuse';
  readonly traceId?: string;
  readonly attachments: readonly Readonly<Attachment>[];
}

/**
 * The result of one case. A case that ends in `skip` after some trials ran (a run guard or the
 * token budget stopped it before its verdict, or the task called `ctx.skip` in a later trial while
 * the verdict was still open) keeps the `trials`, `passes`, `failures` and `errors` of those trials.
 * A `ctx.skip` after the counted trials decided the verdict keeps the verdict.
 */
export interface CaseResult {
  readonly caseId: string;
  readonly tags: readonly string[];
  readonly outcome: CaseOutcome;
  readonly reason?: string;
  readonly trials: readonly TrialResult[];
  readonly passes: number;
  readonly failures: number;
  readonly errors: number;
  /**
   * `sha256:` and the SHA-256 of the canonical JSON of the input of the case: the input of the
   * definition form, or the input of the first `run` call in the test form. Set for a case that
   * started and has an input. `evalmany compare` compares a case only when both runs have the same.
   */
  readonly inputHash?: string;
}

export interface CheckResult {
  name: string;
  outcome: CheckOutcome;
  value?: number;
  reason?: string;
  /** Recorded classification when the check ended in error. */
  errorClass?: 'infrastructure' | 'misuse';
  data?: unknown;
}

export interface RunSummary {
  cases: Record<CaseOutcome, number>;
  checks: Record<CheckOutcome, number>;
  /**
   * False when a case or a check ended in `fail` or `error`, when the run stopped early
   * (`stoppedBy`), when cases ran and none ran to a verdict (`pass`, `fail`, `xfail` or `xpass`),
   * for example because every case skipped, or when a set check skipped and a case without a skip
   * mark skipped while it ran (`ctx.skip`, `filter`): a gate over part of the cases is not a pass.
   * A run-level `error` also makes `ok` false without changing the case or check counts.
   */
  ok: boolean;
  /** A redaction policy failure. It does not change any original verdict. */
  error?: { errorClass: 'misuse'; message: string };
  durationMs: number;
  /** Tokens of all trials of the run, also the tokens that a task added before it called `ctx.skip`. */
  usage: TokenUsage & { inputTokens: number; outputTokens: number };
  usageBy?: UsageBy;
  /**
   * Set when the run stopped early. `'tokenBudget'`: the token budget kept a case or a trial from
   * starting. `'runTimeout'` or `'maxErrors'`: the run deadline or error-trial limit stopped work.
   * `'signal'`: the run signal kept work from starting. `'error'`: a callback threw (`filter`),
   * so a case did not run. The first cause wins.
   */
  stoppedBy?: 'tokenBudget' | 'runTimeout' | 'maxErrors' | 'signal' | 'error';
}

export interface RunResult {
  runId: string;
  evalName: string;
  datasetId: string;
  datasetHash: string;
  cases: CaseResult[];
  checks: CheckResult[];
  summary: RunSummary;
  /** Errors and timeouts from reporters. They never change an outcome. */
  reporterErrors: ErrorInfo[];
}
