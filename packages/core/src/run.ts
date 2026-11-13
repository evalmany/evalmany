import { evaluateCheck, skippedWhileRunning } from './checks.js';
import { EventBus, type Reporter } from './events.js';
import { datasetHash, recordedConfig } from './hash.js';
import { canonicalText } from './json.js';
import { LOG_ATTACHMENT, SKIPPED_LOGS, type SkippedLogs } from './logs.js';
import { hidden } from './marks.js';
import { decide, type ResolvedPolicy, requiredPasses, resolveConcurrency } from './policy.js';
import { failureDetail } from './report.js';
import {
  refusedForFakeTimers,
  runTrial,
  scoreTask,
  type TrialEnd,
  type TrialInput,
  type TrialSkipped,
} from './trial.js';
import type {
  CaseOutcome,
  CasePredicate,
  CaseResult,
  CheckOutcome,
  CheckResult,
  EvalCase,
  EvalDefinition,
  RunResult,
  RunSummary,
  SetCheck,
  TokenUsage,
  TrialResult,
} from './types.js';
import { UsageCounter } from './usage.js';
import { describeValue, sha256Hex } from './util.js';
import { rejectUnknownOptions, validate, validateSignal } from './validate.js';
import { VERSION } from './version.js';

/** Options for one run. */
export interface StartRunOptions {
  /**
   * Aborts a trial that takes longer; the trial ends in `error`. An integer from 1 to 2147483647.
   * Default: 120000 (2 minutes).
   */
  trialTimeoutMs?: number;
  /** Whole-run deadline in milliseconds, an integer from 1 to 2147483647. Default: off. */
  runTimeoutMs?: number;
  /** Stops work after this many error trials, including retries. A positive integer. Default: off. */
  maxErrors?: number;
  reporters?: readonly Reporter[];
  /**
   * Cases that do not match get the outcome `skip`. When `filter` throws, the case does not run,
   * `runCase` throws the error, and the run is not `ok`: `summary.stoppedBy` is `error`.
   */
  filter?: CasePredicate;
  /**
   * Aborts the run: running trials end in `error`, and cases that did not start are skipped. When the
   * signal kept a case or a trial from starting, the run is not `ok` and `summary.stoppedBy` is `signal`.
   */
  signal?: AbortSignal;
  /**
   * Free-form labels for the run, for example the git commit or the environment. Each value must be
   * a string. Default: none.
   */
  labels?: Record<string, string>;
  /**
   * The configuration under test, wherever the app keeps it: the model, the effort, the prompts, a
   * response schema. A plain object of JSON values. `RunStarted` records a copy as `config`, with
   * `configHash`, so that reports group and compare runs by configuration. Core does not store or
   * apply it: the task reads its own settings. A value that is not JSON makes the call throw a
   * `TypeError`: a `Map`, a class instance, a `bigint`, a `NaN`, a string with a lone surrogate, or
   * more than 499 levels of arrays and objects. Default: none.
   */
  config?: Record<string, unknown>;
  /** The outcome of a set check when some of its cases did not run: `skip` or `fail`. Default: `skip`. */
  partialChecks?: 'skip' | 'fail';
  /**
   * Stops the run when its trials have used this many tokens (input + output). It counts only the
   * tokens that reach `ctx.addUsage` (judges call it; the task must call it for its own model
   * calls), also in a trial that ends in `ctx.skip`. The budget is checked before each trial, so
   * the trials that run at the same time (`concurrency`) can each pass it: the run can overshoot
   * by about one trial per concurrent case. Running trials finish; no new trial starts. Cases that
   * have no verdict yet end in `skip`, and the run is not `ok`. A positive integer.
   */
  tokenBudget?: number;
}

export interface RunOptions extends StartRunOptions {
  /** Cases that run at the same time. An integer >= 1, or Infinity. The trials of one case always run in sequence. Default: 1. */
  concurrency?: number;
}

const DEFAULT_TRIAL_TIMEOUT_MS = 120_000;

/** A started run. Runner adapters call `runCase` once per test and `finish` once at the end. */
export interface Run<I, E> {
  readonly id: string;
  /**
   * Runs one case. The signal in `options` aborts this case only: its running trial ends in `error`,
   * and no new trial of the case starts. The signal of the run applies as well. Throws when the
   * run is finished, when the case id is not in the dataset, or when a call for this case id
   * started before, also when that case still runs. Throws the error of `filter` too; the run then
   * ends with `stoppedBy: 'error'`.
   */
  runCase(evalCase: EvalCase<I, E>, options?: { signal?: AbortSignal }): Promise<CaseResult>;
  /** Runs the set checks, emits `RunCompleted` and closes the reporters. Safe to call twice. */
  finish(): Promise<RunResult>;
}

/**
 * What the form of an eval decides in a run: how one trial runs, and the input of a case. The
 * definition form calls the task and the scorers, and the input is the input of the case. The test
 * form calls the body of the test, and the input is the one of the first `run` call of the case.
 */
export interface RunForm<I, E> {
  trial(input: TrialInput<I, E>): Promise<TrialEnd>;
  /** The canonical JSON of the input of a case that started, or `undefined` when it has none. */
  inputText(evalCase: EvalCase<I, E>): string | undefined;
}

/** What a run needs to know about a validated eval. */
export interface RunSpec<I, E> {
  name: string;
  datasetId: string;
  cases: readonly EvalCase<I, E>[];
  checks: readonly SetCheck[];
  policy: ResolvedPolicy;
  /**
   * The run is the run of a suite in a runner adapter: each trial refuses fake timers, which would
   * stop its time limit, the only one left (see `refusedForFakeTimers`).
   */
  inSuite?: boolean;
}

export async function startRun<I, O, E>(
  definition: EvalDefinition<I, O, E>,
  options: StartRunOptions = {},
): Promise<Run<I, E>> {
  rejectUnknownOptions('startRun', options);
  return startDefinitionRun(definition, options);
}

/**
 * Starts a run of an eval of the definition form, as `startRun` does, but takes the options as
 * they are: its caller checked their keys. `inSuite` is true for the run of `createSuite`.
 */
export async function startDefinitionRun<I, O, E>(
  definition: EvalDefinition<I, O, E>,
  options: StartRunOptions,
  inSuite = false,
): Promise<Run<I, E>> {
  const { policy, datasetId } = validate(definition, options);
  const { name, dataset, checks } = definition;
  const spec = { name, datasetId, cases: dataset.cases, checks: checks ?? [], policy, inSuite };
  return openRun(spec, options, {
    trial: (input) => runTrial(input, (frame) => scoreTask(definition, input.evalCase, frame)),
    // `startRun` checked that each input is JSON when it hashed the dataset.
    inputText: ({ input }) => (input === undefined ? undefined : canonicalText(input)),
  });
}

/** Starts a run of a validated eval. `startRun`, `createSuite` and `createTestSuite` use it. */
export async function openRun<I, E>(
  spec: RunSpec<I, E>,
  options: StartRunOptions,
  form: RunForm<I, E>,
): Promise<Run<I, E>> {
  const { policy, datasetId } = spec;
  const runId = crypto.randomUUID();
  const hash = await datasetHash({ cases: spec.cases });
  const config = options.config == null ? undefined : await recordedConfig(options.config);
  const bus = new EventBus(runId, options.reporters ?? []);
  const guard = new AbortController();
  const runSignal = options.signal ? AbortSignal.any([options.signal, guard.signal]) : guard.signal;
  const timeoutMs = options.trialTimeoutMs ?? DEFAULT_TRIAL_TIMEOUT_MS;
  const refuseFakeTimers = spec.inSuite === true;
  const results = new Map<string, CaseResult>();
  // The ids that `runCase` took, also of the cases that still run: `results` has only the ones that ended.
  const startedIds = new Set<string>();
  const datasetIds = new Set(spec.cases.map((item) => item.id));
  // The clock of the start of the run: fake timers that a test installs later replace `performance`.
  const clock = performance;
  const started = clock.now();
  const totalUsage = new UsageCounter();
  const taskUsage = new UsageCounter();
  const scorerUsage = new UsageCounter();
  const budget = options.tokenBudget ?? undefined;
  const budgetReached = () => budget !== undefined && totalUsage.totalTokens >= budget;
  const budgetReason = () => `token budget of ${budget} reached`;
  // The first reason that kept a case or a trial from starting. A run that used its budget up
  // exactly, or that was aborted after its last case, is complete: it has no reason.
  let stoppedBy: RunSummary['stoppedBy'];
  let finished: Promise<RunResult> | undefined;
  let guardCause: 'runTimeout' | 'maxErrors' | undefined;
  let activeTrials = 0;
  let errorTrials = 0;
  const guardReason = () =>
    guardCause === 'runTimeout'
      ? `run timed out after ${options.runTimeoutMs} ms`
      : `error limit of ${options.maxErrors} reached`;
  function halt(cause: 'runTimeout' | 'maxErrors'): void {
    if (guardCause !== undefined || finished !== undefined) return;
    guardCause = cause;
    if (activeTrials > 0) stoppedBy ??= cause;
    const error = new DOMException(
      guardReason(),
      cause === 'runTimeout' ? 'TimeoutError' : 'AbortError',
    );
    // Core made the deadline, not user code: an adapter points at the eval declaration.
    delete error.stack;
    guard.abort(error);
  }
  // A ref'd timer also bounds a run in a plain Node.js process with no other handles.
  const clearRunTimer = globalThis.clearTimeout;
  const runTimer =
    options.runTimeoutMs == null
      ? undefined
      : setTimeout(() => halt('runTimeout'), options.runTimeoutMs);

  bus.emit({
    type: 'RunStarted',
    evalName: spec.name,
    dataset: { id: datasetId, hash, size: spec.cases.length },
    library: { name: '@trialkit/core', version: VERSION },
    policy,
    labels: { ...options.labels },
    ...config,
  });

  /** Why the case does not run, or undefined when it runs. A mark that is `null` is not given. */
  function skipReasonFor(
    evalCase: EvalCase<I, E>,
    caseSignal: AbortSignal | undefined,
  ): string | undefined {
    if (evalCase.skip != null) return evalCase.skip;
    if (options.filter && !options.filter(evalCase)) return 'filtered out';
    if (guardCause !== undefined) {
      stoppedBy ??= guardCause;
      return guardReason();
    }
    if (runSignal.aborted) {
      stoppedBy ??= 'signal';
      return 'run aborted';
    }
    if (caseSignal?.aborted) return 'case aborted';
    if (!budgetReached()) return undefined;
    stoppedBy ??= 'tokenBudget';
    return budgetReason();
  }

  /** `sha256:` and the hash of the input text of a case, or `undefined` when there is none. */
  async function hashOfText(text: string | undefined): Promise<string | undefined> {
    return text === undefined ? undefined : `sha256:${await sha256Hex(text)}`;
  }

  /** Reserves a dataset case for this run before any asynchronous work starts. */
  function claimCase(evalCase: EvalCase<I, E>): void {
    if (finished !== undefined) throw new Error(`run ${runId} is finished; start a new run`);
    if (!datasetIds.has(evalCase.id)) {
      throw new Error(`case ${describeValue(evalCase.id)} is not in the dataset of run ${runId}`);
    }
    if (startedIds.has(evalCase.id)) {
      throw new Error(`case ${describeValue(evalCase.id)} already started in run ${runId}`);
    }
    startedIds.add(evalCase.id);
  }

  /** Stores a completed case and emits its summary once. */
  function recordCase(evalCase: EvalCase<I, E>, result: CaseResult): void {
    results.set(evalCase.id, result);
    const { caseId, outcome, reason, passes, failures, errors, inputHash } = result;
    bus.emit({
      type: 'CaseCompleted',
      caseId,
      outcome,
      ...(reason !== undefined && { reason }),
      passes,
      failures,
      errors,
      ...(inputHash !== undefined && { inputHash }),
    });
  }

  async function runCase(
    evalCase: EvalCase<I, E>,
    { signal: caseSignal }: { signal?: AbortSignal } = {},
  ): Promise<CaseResult> {
    // Reserve the id before any trial starts, including while an earlier call is still running.
    claimCase(evalCase);
    try {
      const skipReason = skipReasonFor(evalCase, caseSignal);
      const runs = skipReason === undefined;
      // The text is read before any trial starts and can throw: then no trial starts. The hash of
      // the text runs beside the trials, and `Promise.all` handles its rejection in every case.
      const textOf = () => (runs ? form.inputText(evalCase) : undefined);
      const [before, ran] = await Promise.all([
        hashOfText(textOf()),
        runs
          ? runTrials(evalCase, caseSignal)
          : { ...emptyResult(evalCase), outcome: 'skip' as const, reason: skipReason },
      ]);
      // The test form learns its input during the trial, so the hash is read again after the trials.
      const inputHash = before ?? (await hashOfText(textOf()));
      const result: CaseResult = { ...ran, ...(inputHash !== undefined && { inputHash }) };
      const skippedLogs = (ran as CaseResult & { [SKIPPED_LOGS]?: SkippedLogs })[SKIPPED_LOGS];
      if (skippedLogs !== undefined)
        Object.defineProperty(result, SKIPPED_LOGS, hidden(skippedLogs));
      // A case that ends after finish() (for example, when runEval stopped on an error) is not recorded.
      if (finished !== undefined) return result;
      recordCase(evalCase, result);
      return result;
    } catch (error) {
      // A callback (`filter`) threw, so the case has no result: the run did not run everything.
      // A trial never gets here, because its errors end in its result. The caller gets the error.
      stoppedBy ??= 'error';
      throw error;
    }
  }

  /** Runs one trial. In a suite of a runner adapter, fake timers would stop its time limit. */
  function startTrial(
    evalCase: EvalCase<I, E>,
    trial: number,
    signal: AbortSignal,
    origin: TrialInput<I, E>['origin'],
  ): TrialEnd | Promise<TrialEnd> {
    const refused = refuseFakeTimers ? refusedForFakeTimers(trial) : undefined;
    return refused ?? form.trial({ evalCase, trial, signal, timeoutMs, bus, origin });
  }

  async function runTrials(
    evalCase: EvalCase<I, E>,
    caseSignal: AbortSignal | undefined,
  ): Promise<CaseResult> {
    const signal = caseSignal ? AbortSignal.any([runSignal, caseSignal]) : runSignal;
    bus.emit({ type: 'CaseStarted', caseId: evalCase.id, tags: [...(evalCase.tags ?? [])] });
    const result = emptyResult(evalCase);
    // After finish() no trial starts: nobody records it, and its model calls would still cost money.
    while (
      finished === undefined &&
      !signal.aborted &&
      !budgetReached() &&
      shouldContinue(result, policy)
    ) {
      const trial = result.trials.length + 1;
      const origin = { clock: bus.clock, started: bus.clock.now() };
      bus.emit({ type: 'TrialStarted', caseId: evalCase.id, trial }, origin.started);
      let end: TrialEnd;
      activeTrials++;
      try {
        end = await startTrial(evalCase, trial, signal, origin);
      } finally {
        activeTrials--;
      }
      if ('skip' in end) return skipped(evalCase, result, end);
      if ('stopped' in end) {
        // The runner refused what the trial did: the case ends in `error`, whatever the counted
        // trials decided, because the runner fails the test anyway.
        recordTrial(evalCase, result, end.stopped);
        return erroredCase(result);
      }
      recordTrial(evalCase, result, end);
    }
    return settle(evalCase, result, caseSignal);
  }

  /**
   * The case result after a trial called `ctx.skip`. The trial has no result, but its model calls
   * cost tokens, so they count toward the budget. A skip after the counted trials decided the
   * verdict keeps the verdict: a decided failure must not become a skip. A skip while the verdict
   * is open ends the case in `skip`.
   */
  function skipped(evalCase: EvalCase<I, E>, result: CaseResult, end: TrialSkipped): CaseResult {
    addUsage(end.usage, end.usageBy);
    const verdict = decide(result.passes, result.passes + result.failures, policy);
    const ended =
      verdict === undefined
        ? { ...result, outcome: 'skip' as const, reason: end.skip }
        : { ...result, ...caseVerdict(evalCase, result, verdict, policy) };
    if (ended.outcome === 'fail' || ended.outcome === 'error') {
      Object.defineProperty(
        ended,
        SKIPPED_LOGS,
        hidden({
          trial: result.trials.length + 1,
          attachments: end.attachments.filter((attachment) => attachment.name === LOG_ATTACHMENT),
        }),
      );
    }
    return ended;
  }

  /**
   * The case result once no more trials start. When the policy wanted another trial but the run
   * signal or the budget did not let it start, that is why the run stopped. When the counted
   * trials did not decide the verdict, the case is an `error`, because an error never turns into
   * a fail, and a `skip` when the budget stopped it.
   */
  function settle(
    evalCase: EvalCase<I, E>,
    result: CaseResult,
    caseSignal: AbortSignal | undefined,
  ): CaseResult {
    const wanted = shouldContinue(result, policy);
    const stop = wanted ? stopCause() : undefined;
    if (stop !== undefined) stoppedBy ??= stop;
    const verdict = decide(result.passes, result.passes + result.failures, policy);
    if (verdict !== undefined) {
      return { ...result, ...caseVerdict(evalCase, result, verdict, policy) };
    }
    // A guard can leave a case without a verdict, like the token budget.
    if (stop !== undefined && stop !== 'signal' && result.errors <= policy.errorRetries) {
      const reason = stop === 'tokenBudget' ? budgetReason() : guardReason();
      return { ...result, outcome: 'skip', reason: `${reason} before the verdict` };
    }
    // The errors used up the retries: the error of the last trial is the reason.
    if (!wanted) return erroredCase(result);
    // The policy wanted another trial, and an abort or `finish()` kept it from starting.
    return erroredCase(result, cutShort(caseSignal));
  }

  /**
   * Why a wanted trial did not start, as the reason of the case says it: the signal of the run or
   * of the case aborted, or `finish()` ended the run.
   */
  function cutShort(caseSignal: AbortSignal | undefined): string {
    if (guardCause !== undefined) return `${guardReason()} before the verdict`;
    if (runSignal.aborted) return 'run aborted before the verdict';
    return caseSignal?.aborted
      ? 'case aborted before the verdict'
      : 'run finished before the verdict';
  }

  /** What kept the next trial from starting. The signal of one case is no cause: it stops that case only. */
  function stopCause(): RunSummary['stoppedBy'] {
    if (guardCause !== undefined) return guardCause;
    if (runSignal.aborted) return 'signal';
    return budgetReached() ? 'tokenBudget' : undefined;
  }

  function addUsage(tokens: TokenUsage | undefined, by: TrialResult['usageBy']): void {
    totalUsage.add(tokens);
    taskUsage.add(by === undefined ? tokens : by.task);
    if (by?.scorers !== undefined) scorerUsage.add(by.scorers);
  }

  function recordTrial(evalCase: EvalCase<I, E>, result: CaseResult, trial: TrialResult): void {
    const { attachments: _, ...event } = trial;
    bus.emit({ type: 'TrialCompleted', caseId: evalCase.id, ...event });
    result.trials.push(trial);
    addUsage(trial.usage, trial.usageBy);
    result.passes += Number(trial.outcome === 'pass');
    result.failures += Number(trial.outcome === 'fail');
    result.errors += Number(trial.outcome === 'error');
    if (options.maxErrors != null && trial.outcome === 'error') {
      errorTrials++;
      if (errorTrials >= options.maxErrors) halt('maxErrors');
    }
  }

  function finish(): Promise<RunResult> {
    finished ??= (async () => {
      clearRunTimer(runTimer);
      const cases = spec.cases.flatMap((c) => results.get(c.id) ?? []);
      const checks = spec.checks.map((check) =>
        evaluateCheck(check, spec.cases, results, options.partialChecks ?? 'skip'),
      );
      for (const check of checks) bus.emit({ type: 'CheckCompleted', ...check });
      const durationMs = Math.max(0, clock.now() - started);
      const summary = summarize(cases, checks, spec.cases, durationMs, {
        usage: totalUsage.snapshot(),
        ...(scorerUsage.recorded && {
          usageBy: {
            ...(taskUsage.recorded && { task: taskUsage.snapshot() }),
            scorers: scorerUsage.snapshot(),
          },
        }),
        ...(stoppedBy !== undefined && { stoppedBy }),
      });
      bus.emit({ type: 'RunCompleted', summary });
      // A short trial limit says nothing about how long a file or network reporter needs to flush.
      const reporterErrors = await bus.close(Math.max(timeoutMs, DEFAULT_TRIAL_TIMEOUT_MS));
      return {
        runId,
        evalName: spec.name,
        datasetId,
        datasetHash: hash,
        cases,
        checks,
        summary,
        reporterErrors,
      };
    })();
    return finished;
  }

  return { id: runId, runCase, finish };
}

/** Returns the definition unchanged; it exists so TypeScript infers the input and output types. */
export function defineEval<I, O, E = unknown>(
  definition: EvalDefinition<I, O, E>,
): EvalDefinition<I, O, E> {
  return definition;
}

/**
 * Runs every case of the eval, then its set checks. When `filter` throws, the run still finishes
 * and closes its reporters (`ok` is `false` and `stoppedBy` is `error`), then `runEval` rethrows
 * the error. The trials that still run get an aborted `ctx.signal` first, so that they do not
 * outlive the run. (A set check that throws ends in `error` instead.)
 */
export async function runEval<I, O, E>(
  definition: EvalDefinition<I, O, E>,
  options: RunOptions = {},
): Promise<RunResult> {
  rejectUnknownOptions('runEval', options);
  const { concurrency: requestedConcurrency, signal, ...runOptions } = options;
  const concurrency = resolveConcurrency(requestedConcurrency);
  // Check the signal before it joins the abort of the run below: the platform error of
  // `AbortSignal.any` does not name the option.
  validateSignal(signal);
  // The run signal joins the signal of the caller with this one, which stops the running trials
  // when a case throws.
  const failure = new AbortController();
  const run = await startDefinitionRun(definition, {
    ...runOptions,
    signal: signal ? AbortSignal.any([signal, failure.signal]) : failure.signal,
  });
  // The workers take the cases in order. An index, not `shift()`, so that a large dataset takes
  // time in proportion to its size.
  const cases = [...definition.dataset.cases];
  let next = 0;
  const worker = async () => {
    while (next < cases.length) await run.runCase(cases[next++] as EvalCase<I, E>);
  };
  try {
    await Promise.all(Array.from({ length: Math.min(concurrency, cases.length) }, worker));
  } catch (error) {
    next = cases.length;
    // Stop the running trials first: `finish()` waits for the reporters, and the trials would go
    // on, and spend tokens, meanwhile. A case that ends after that is not recorded. `stoppedBy`
    // keeps its first cause, which is `error` when `filter` threw.
    failure.abort(error);
    await run.finish();
    throw error;
  }
  return run.finish();
}

function emptyResult(evalCase: EvalCase<unknown, unknown>): CaseResult {
  return {
    caseId: evalCase.id,
    tags: [...(evalCase.tags ?? [])],
    outcome: 'error',
    trials: [],
    passes: 0,
    failures: 0,
    errors: 0,
  };
}

/** True while the policy needs another trial: the verdict is open, and the errors did not use up the retries. */
function shouldContinue(result: CaseResult, policy: ResolvedPolicy): boolean {
  const counted = result.passes + result.failures;
  if (counted >= policy.trials || result.errors > policy.errorRetries) return false;
  return !(policy.earlyStop && decide(result.passes, counted, policy));
}

/**
 * The result of a case that ends in `error`. The reason is the error of the last trial, `<name>:
 * <message>`, when that trial erred. `cut` says that an abort or `finish()` kept a wanted trial from
 * starting: the reason is then `cut`, and `; last error: <name>: <message>` follows it when the last
 * trial erred. A trial that passed or failed after an earlier error supersedes it, so that error is
 * not in the reason.
 */
function erroredCase(result: CaseResult, cut?: string): CaseResult {
  const last = result.trials.at(-1);
  const error = last?.outcome === 'error' ? last.error : undefined;
  const lastError = error && `${error.name}: ${error.message}`;
  const detail = lastError === undefined ? '' : `; last error: ${lastError}`;
  const reason = cut === undefined ? lastError : `${cut}${detail}`;
  return { ...result, outcome: 'error', ...(reason !== undefined && { reason }) };
}

/** The outcome and the reason of a case whose counted trials decided the verdict. */
function caseVerdict(
  evalCase: EvalCase<unknown, unknown>,
  { passes, failures, trials }: CaseResult,
  verdict: 'pass' | 'fail',
  policy: ResolvedPolicy,
): { outcome: CaseOutcome; reason?: string } {
  if (evalCase.xfail != null) {
    return verdict === 'fail'
      ? { outcome: 'xfail', reason: evalCase.xfail }
      : {
          outcome: 'xpass',
          reason: `marked xfail (${evalCase.xfail}) but passed; remove the mark`,
        };
  }
  if (verdict === 'pass') return { outcome: 'pass' };
  const last = trials.findLast((trial) => trial.outcome === 'fail');
  const detail = last && failureDetail(last);
  const head = `${passes} of ${passes + failures} trials passed, needs ${requiredPasses(policy)}`;
  return { outcome: 'fail', reason: detail ? `${head}; ${detail}` : head };
}

/**
 * The counts of the outcomes, and whether the run is `ok`: no case and no check ended in `fail` or
 * `error`, the run did not stop early, some case ran to a verdict, and no set check is partial
 * because a case skipped while it ran (`skippedWhileRunning`).
 */
function summarize(
  cases: CaseResult[],
  checks: CheckResult[],
  dataset: readonly EvalCase<unknown, unknown>[],
  durationMs: number,
  extra: Pick<RunSummary, 'usage' | 'usageBy' | 'stoppedBy'>,
): RunSummary {
  const caseCounts: Record<CaseOutcome, number> = {
    pass: 0,
    fail: 0,
    error: 0,
    skip: 0,
    xfail: 0,
    xpass: 0,
  };
  const checkCounts: Record<CheckOutcome, number> = { pass: 0, fail: 0, error: 0, skip: 0 };
  for (const { outcome } of cases) caseCounts[outcome]++;
  for (const { outcome } of checks) checkCounts[outcome]++;
  const failed = caseCounts.fail + caseCounts.error + checkCounts.fail + checkCounts.error;
  const verdicts = caseCounts.pass + caseCounts.fail + caseCounts.xfail + caseCounts.xpass;
  const ok =
    failed === 0 &&
    extra.stoppedBy === undefined &&
    verdicts > 0 &&
    skippedWhileRunning(cases, checks, dataset) === undefined;
  return { cases: caseCounts, checks: checkCounts, ok, durationMs, ...extra };
}
