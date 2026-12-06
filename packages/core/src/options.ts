// The options of a run. Each one has its type and its meaning here, and its check in `RUN_CHECKS`
// (`validate.ts`), which TypeScript keeps in step with `StartRunOptions`: a field without a check,
// or a check without a field, does not compile. Every call that takes the options of a run reads
// their names from there.
import type { Reporter } from './events.js';
import type { Redact } from './redaction.js';
import type { CasePredicate, SampleOptions } from './types.js';

/** The time limit of a trial when `trialTimeoutMs` is not given: 2 minutes. */
export const DEFAULT_TRIAL_TIMEOUT_MS = 120_000;

/** Options for one run. */
export interface StartRunOptions {
  /**
   * Aborts a trial that takes longer; the trial ends in `error`. An integer from 1 to 2147483647.
   * Default: 120000 (2 minutes).
   */
  trialTimeoutMs?: number | undefined;
  /** Whole-run deadline in milliseconds, an integer from 1 to 2147483647. Default: off. */
  runTimeoutMs?: number | undefined;
  /** Stops work after this many error trials, including retries. A positive integer. Default: off. */
  maxErrors?: number | undefined;
  /** Reporters that receive run events. Default: none. */
  reporters?: readonly Reporter[] | undefined;
  /** Replaces recorded evidence before any reporter sees it. Default: off. */
  redact?: Redact | undefined;
  /**
   * Cases that do not match get the outcome `skip`. When `filter` throws, the case does not run,
   * `runCase` throws the error, and the run is not `ok`: `summary.stoppedBy` is `error`.
   */
  filter?: CasePredicate | undefined;
  /** Keep at most `cases` cases, grouped by tag set and ranked by `seed`. Default: off. */
  sample?: SampleOptions | undefined;
  /**
   * Aborts the run: running trials end in `error`, and cases that did not start are skipped. When the
   * signal kept a case or a trial from starting, the run is not `ok` and `summary.stoppedBy` is `signal`.
   */
  signal?: AbortSignal | undefined;
  /**
   * Free-form labels for the run, for example the git commit or the environment. Each value must be
   * a string. Default: none.
   */
  labels?: Record<string, string> | undefined;
  /**
   * The configuration under test, wherever the app keeps it: the model, the effort, the prompts, a
   * response schema. A plain object of JSON values. `RunStarted` records a copy as `config`, with
   * `configHash`, so that reports group and compare runs by configuration. Core does not store or
   * apply it: the task reads its own settings. A value that is not JSON makes the call throw a
   * `TypeError`: a `Map`, a class instance, a `bigint`, a `NaN`, a string with a lone surrogate, or
   * more than 499 levels of arrays and objects. Default: none.
   */
  config?: Record<string, unknown> | undefined;
  /** The outcome of a set check when some of its cases did not run: `skip` or `fail`. Default: `skip`. */
  partialChecks?: 'skip' | 'fail' | undefined;
  /**
   * Stops the run when its trials have used this many tokens (input + output). It counts only the
   * tokens that reach `ctx.addUsage` (judges call it; the task must call it for its own model
   * calls), also in a trial that ends in `ctx.skip`. The budget is checked before each trial, so
   * the trials that run at the same time (`concurrency`) can each pass it: the run can overshoot
   * by about one trial per concurrent case. Running trials finish; no new trial starts. Cases that
   * have no verdict yet end in `skip`, and the run is not `ok`. A positive integer.
   */
  tokenBudget?: number | undefined;
}

export interface RunOptions extends StartRunOptions {
  /** Cases that run at the same time. An integer >= 1, or Infinity. The trials of one case always run in sequence. Default: 1. */
  concurrency?: number | undefined;
}
