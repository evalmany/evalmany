import { evaluateCheck, INCOMPLETE_TRIALS, skippedWhileRunning } from './checks.js';
import { toErrorInfo } from './errors.js';
import { EventBus } from './events.js';
import { refusedForFakeTimers } from './fake-timers.js';
import { type Guards, startGuards } from './guards.js';
import { datasetHash, recordedConfig, sha256Hex } from './hash.js';
import { canonicalText, copyInput, freezeRecorded } from './json.js';
import { LOG_ATTACHMENT, type SkippedLogs } from './logs.js';
import { DEFAULT_TRIAL_TIMEOUT_MS, type RunOptions, type StartRunOptions } from './options.js';
import { decide, type ResolvedPolicy, requiredPasses } from './policy.js';
import { describeValue } from './text.js';
import { failureDetail, runTrial, scoreTask, type TrialEnd } from './trial.js';
import type { TrialInput, TrialSkipped } from './trial-types.js';
import type {
  CaseOutcome,
  CaseResult,
  CheckOutcome,
  CheckResult,
  EvalCase,
  EvalDefinition,
  RunResult,
  RunSummary,
  SetCheck,
  TrialResult,
} from './types.js';
import { UsageTotals, ZERO_USAGE } from './usage.js';
import {
  plainResult,
  rejectUnknownOptions,
  resolveConcurrency,
  validate,
  validateConfig,
  validateSignal,
} from './validate.js';
import { VERSION } from './version.js';

/** Mutable only while the case runs; never exposed to callers or set checks. */
type CaseAccumulator = { -readonly [Key in keyof CaseResult]: CaseResult[Key] } & {
  trials: TrialResult[];
};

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

/** A run as `openRun` makes it: a `Run`, and `runCaseDetailed`, which `runEval` and the suites call. */
export interface OpenRun<I, E> extends Run<I, E> {
  /** Ordered membership captured before hashing; workers use the same plan as finalization. */
  readonly cases: readonly EvalCase<I, E>[];
  /** `runCase`, with what the test report of the case needs besides its result. */
  runCaseDetailed(evalCase: EvalCase<I, E>, options?: { signal?: AbortSignal }): Promise<CaseRun>;
}

/** What `runCaseDetailed` gives: the result of the case, and the logs that no trial result holds. */
export interface CaseRun {
  result: CaseResult;
  /**
   * The logs of a trial that called `ctx.skip` after the counted trials decided that the case
   * failed or ended in `error`. The trial has no result, so the test report shows them from here.
   */
  skippedLogs?: SkippedLogs;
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
  /** Checked config text, when the definition was validated for this run. */
  configText?: string | undefined;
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
  const { id, runCase, finish } = await startDefinitionRun(definition, options);
  return { id, runCase, finish };
}

/**
 * Starts a run of an eval of the definition form, as `startRun` does, but takes the options as
 * they are: its caller checked their keys. `inSuite` is true for the run of `createSuite`.
 */
export async function startDefinitionRun<I, O, E>(
  definition: EvalDefinition<I, O, E>,
  options: StartRunOptions,
  inSuite = false,
): Promise<OpenRun<I, E>> {
  const { policy, datasetId, configText } = validate(definition, options);
  const { name, dataset, checks } = definition;
  const spec = {
    name,
    datasetId,
    cases: dataset.cases,
    checks: checks ?? [],
    policy,
    inSuite,
    configText,
  };
  return openRun(spec, options, {
    trial: (input) =>
      runTrial(input, (frame) => {
        const evalCase = { ...input.evalCase, input: copyInput(input.evalCase.input) };
        return scoreTask(definition, evalCase, frame);
      }),
    // `startRun` checked that each input is JSON when it hashed the dataset.
    inputText: ({ input }) => (input === undefined ? undefined : canonicalText(input)),
  });
}

/** What the cases of one run share. `openRun` makes it. */
interface RunState<I, E> {
  readonly runId: string;
  readonly datasetHash: string;
  readonly spec: RunSpec<I, E>;
  readonly options: StartRunOptions;
  readonly form: RunForm<I, E>;
  readonly bus: EventBus;
  readonly guards: Guards;
  readonly usage: UsageTotals;
  /** The time limit of each trial. */
  readonly timeoutMs: number;
  /** The clock of the start of the run: fake timers that a test installs later replace `performance`. */
  readonly clock: { now(): number };
  readonly started: number;
  /** True once `finish()` was called. */
  finished(): boolean;
}

/** Starts a run of a validated eval. `startRun`, `createSuite` and `createTestSuite` use it. */
export async function openRun<I, E>(
  runSpec: RunSpec<I, E>,
  options: StartRunOptions,
  form: RunForm<I, E>,
): Promise<OpenRun<I, E>> {
  const spec = { ...runSpec, cases: Object.freeze([...runSpec.cases]) };
  const runId = crypto.randomUUID();
  const hash = await datasetHash({ cases: spec.cases });
  const configText = spec.configText ?? validateConfig(options.config);
  const config = configText === undefined ? undefined : await recordedConfig(configText);
  const usage = new UsageTotals();
  const clock = performance;
  let finished: Promise<RunResult> | undefined;
  const state: RunState<I, E> = {
    runId,
    datasetHash: hash,
    spec,
    options,
    form,
    bus: new EventBus(runId, options.reporters ?? []),
    guards: startGuards(options, usage.all),
    usage,
    timeoutMs: options.trialTimeoutMs ?? DEFAULT_TRIAL_TIMEOUT_MS,
    clock,
    started: clock.now(),
    finished: () => finished !== undefined,
  };
  const results = new Map<string, CaseResult>();
  const claim = caseClaims(state);
  state.bus.emit({
    type: 'RunStarted',
    evalName: spec.name,
    dataset: { id: spec.datasetId, hash, size: spec.cases.length },
    library: { name: '@trialkit/core', version: VERSION },
    policy: spec.policy,
    labels: { ...options.labels },
    ...config,
  });

  async function runCaseDetailed(
    evalCase: EvalCase<I, E>,
    { signal: caseSignal }: { signal?: AbortSignal } = {},
  ): Promise<CaseRun> {
    // Reserve the id before any trial starts, including while an earlier call is still running.
    const registered = claim(evalCase);
    try {
      const ran = await runClaimedCase(state, registered, caseSignal);
      // A case that ends after finish() (for example, when runEval stopped on an error) is not recorded.
      if (finished === undefined) recordCase(state, results, ran.result);
      return ran;
    } catch (error) {
      // A callback (`filter`) threw, so the case has no result: the run did not run everything.
      // A trial never gets here, because its errors end in its result. The caller gets the error.
      state.guards.stop('error');
      throw error;
    }
  }

  return {
    id: runId,
    cases: spec.cases,
    runCase: async (evalCase, caseOptions) => (await runCaseDetailed(evalCase, caseOptions)).result,
    runCaseDetailed,
    finish() {
      finished ??= finishRun(state, results);
      return finished;
    },
  };
}

/**
 * Reserves a dataset case for the run before any asynchronous work starts. Throws for a run that
 * finished, a case that is not in the dataset, and a case that started before.
 */
function caseClaims<I, E>(state: RunState<I, E>): (evalCase: EvalCase<I, E>) => EvalCase<I, E> {
  const { runId } = state;
  const datasetCases = new Map(state.spec.cases.map((item) => [item.id, item]));
  // The ids that `runCase` took, also of the cases that still run: the results have only the ones that ended.
  const startedIds = new Set<string>();
  return (evalCase) => {
    if (state.finished()) throw new Error(`run ${runId} is finished; start a new run`);
    const registered = datasetCases.get(evalCase.id);
    if (registered === undefined) {
      throw new Error(`case ${describeValue(evalCase.id)} is not in the dataset of run ${runId}`);
    }
    if (startedIds.has(evalCase.id)) {
      throw new Error(`case ${describeValue(evalCase.id)} already started in run ${runId}`);
    }
    startedIds.add(evalCase.id);
    return registered;
  };
}

/** Runs a case that the run claimed: its trials, or none when it does not run, and the hash of its input. */
async function runClaimedCase<I, E>(
  state: RunState<I, E>,
  evalCase: EvalCase<I, E>,
  caseSignal: AbortSignal | undefined,
): Promise<CaseRun> {
  const skipReason = skipReasonFor(state, evalCase, caseSignal);
  const runs = skipReason === undefined;
  // The text is read before any trial starts and can throw: then no trial starts. The hash of
  // the text runs beside the trials, and `Promise.all` handles its rejection in every case.
  const textOf = () => (runs ? state.form.inputText(evalCase) : undefined);
  const [before, ran] = await Promise.all([
    hashOfText(textOf()),
    runs
      ? runTrials(state, evalCase, caseSignal)
      : { result: { ...emptyResult(evalCase), outcome: 'skip' as const, reason: skipReason } },
  ]);
  // The test form learns its input during the trial, so the hash is read again after the trials.
  const inputHash = before ?? (await hashOfText(textOf()));
  const result = { ...ran.result, ...(inputHash !== undefined && { inputHash }) };
  Object.freeze(result.trials);
  Object.freeze(result.tags);
  return { ...ran, result: Object.freeze(result) };
}

/** Why the case does not run, or undefined when it runs. A mark that is `null` is not given. */
function skipReasonFor<I, E>(
  state: RunState<I, E>,
  evalCase: EvalCase<I, E>,
  caseSignal: AbortSignal | undefined,
): string | undefined {
  if (evalCase.skip != null) return evalCase.skip;
  const { filter } = state.options;
  if (filter && !plainResult('filter', filter(evalCase))) return 'filtered out';
  return state.guards.blocked(caseSignal);
}

/** `sha256:` and the hash of the input text of a case, or `undefined` when there is none. */
async function hashOfText(text: string | undefined): Promise<string | undefined> {
  return text === undefined ? undefined : `sha256:${await sha256Hex(text)}`;
}

/** Stores a completed case and emits its summary once. */
function recordCase<I, E>(
  state: RunState<I, E>,
  results: Map<string, CaseResult>,
  result: CaseResult,
): void {
  results.set(result.caseId, result);
  const { caseId, outcome, reason, passes, failures, errors, inputHash } = result;
  state.bus.emit({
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

/** Runs the trials of a case while its policy wants another one and nothing stops the run. */
async function runTrials<I, E>(
  state: RunState<I, E>,
  evalCase: EvalCase<I, E>,
  caseSignal: AbortSignal | undefined,
): Promise<CaseRun> {
  const { bus, guards } = state;
  const signal = caseSignal ? AbortSignal.any([guards.signal, caseSignal]) : guards.signal;
  bus.emit({ type: 'CaseStarted', caseId: evalCase.id, tags: [...(evalCase.tags ?? [])] });
  const result = emptyResult(evalCase);
  // After finish() no trial starts: nobody records it, and its model calls would still cost money.
  while (
    !(state.finished() || signal.aborted || guards.stopCause() !== undefined) &&
    shouldContinue(result, state.spec.policy)
  ) {
    const trial = result.trials.length + 1;
    const origin = { clock: bus.clock, started: bus.clock.now() };
    bus.emit({ type: 'TrialStarted', caseId: evalCase.id, trial }, origin.started);
    const end = await startTrial(state, evalCase, trial, signal, origin);
    if ('stopped' in end) {
      // The runner refused what the trial did: the case ends in `error`, whatever the counted
      // trials decided, because the runner fails the test anyway.
      recordTrial(state, evalCase, result, end.stopped, origin.started);
      return { result: erroredCase(result) };
    }
    if (!recordTrial(state, evalCase, result, end, origin.started)) {
      return { result: erroredCase(result) };
    }
    if ('skip' in end) return skipped(state, evalCase, result, end);
  }
  return { result: settle(state, evalCase, result, caseSignal) };
}

/** Runs one trial. In a suite of a runner adapter, fake timers would stop its time limit. */
function startTrial<I, E>(
  state: RunState<I, E>,
  evalCase: EvalCase<I, E>,
  trial: number,
  signal: AbortSignal,
  origin: TrialInput<I, E>['origin'],
): TrialEnd | Promise<TrialEnd> {
  const refused = state.spec.inSuite === true ? refusedForFakeTimers(trial) : undefined;
  const { timeoutMs, bus, guards } = state;
  const onCut = guards.trialCut;
  return (
    refused ??
    state.form.trial({
      evalCase,
      trial,
      signal,
      timeoutMs,
      bus,
      origin,
      onCut,
      expireRun: guards.expire,
    })
  );
}

/** Accepts usage and records a completed trial; a valid skip contributes usage but no result. */
function recordTrial<I, E>(
  state: RunState<I, E>,
  evalCase: EvalCase<I, E>,
  result: CaseAccumulator,
  end: TrialResult | TrialSkipped,
  started: number,
): boolean {
  let trial = end;
  let accepted = true;
  try {
    const usage =
      trial.usage ??
      (Object.hasOwn(trial, ZERO_USAGE) ? { inputTokens: 0, outputTokens: 0 } : undefined);
    state.usage.addTrial(usage, trial.usageBy);
  } catch (error) {
    accepted = false;
    const problem = toErrorInfo(error);
    if ('skip' in trial) {
      trial = {
        trial: result.trials.length + 1,
        outcome: 'error',
        errorClass: 'misuse',
        error: problem,
        scores: [],
        durationMs: Math.max(0, state.bus.clock.now() - started),
        attachments: [...trial.attachments],
        ...(trial.metrics !== undefined && { metrics: trial.metrics }),
        ...(trial.traceId !== undefined && { traceId: trial.traceId }),
        ...(trial.spans !== undefined && { spans: trial.spans }),
      };
    } else {
      trial.outcome = 'error';
      trial.errorClass = 'misuse';
      trial.error = problem;
      trial.scores = [];
      delete trial.usage;
      delete trial.usageBy;
    }
    state.guards.usageOverflow();
  }
  if ('skip' in trial) return true;
  freezeRecorded(trial);
  const { attachments: _, ...event } = trial;
  state.bus.emit({ type: 'TrialCompleted', caseId: evalCase.id, ...event });
  result.trials.push(trial);
  result.passes += Number(trial.outcome === 'pass');
  result.failures += Number(trial.outcome === 'fail');
  result.errors += Number(trial.outcome === 'error');
  if (trial.outcome === 'error') state.guards.countError();
  if (!accepted && shouldContinue(result, state.spec.policy)) {
    const cause = state.guards.stopCause();
    if (cause !== undefined) state.guards.stop(cause);
  }
  return accepted;
}

/**
 * The case after a trial called `ctx.skip`. The trial has no result, but its model calls cost
 * tokens, so they count toward the budget. A skip after the counted trials decided the verdict
 * keeps the verdict: a decided failure must not become a skip, and the logs of the trial that
 * skipped go with the case. A skip while the verdict is open ends the case in `skip`.
 */
function skipped<I, E>(
  state: RunState<I, E>,
  evalCase: EvalCase<I, E>,
  result: CaseResult,
  end: TrialSkipped,
): CaseRun {
  const { policy } = state.spec;
  const verdict = decide(result.passes, result.passes + result.failures, policy);
  const ended: CaseResult =
    verdict === undefined
      ? { ...result, outcome: 'skip', reason: end.skip }
      : { ...result, ...caseVerdict(evalCase, result, verdict, policy) };
  if (ended.outcome !== 'fail' && ended.outcome !== 'error') return { result: ended };
  const attachments = end.attachments.filter((attachment) => attachment.name === LOG_ATTACHMENT);
  return { result: ended, skippedLogs: { trial: result.trials.length + 1, attachments } };
}

/**
 * The case result once no more trials start. When the policy wanted another trial but a guard, the
 * run signal or the budget did not let it start, that is why the run stopped. When the counted
 * trials did not decide the verdict, the case is an `error`, because an error never turns into a
 * fail, and a `skip` when a guard or the budget stopped it.
 */
function settle<I, E>(
  state: RunState<I, E>,
  evalCase: EvalCase<I, E>,
  result: CaseResult,
  caseSignal: AbortSignal | undefined,
): CaseResult {
  const { policy } = state.spec;
  const { guards } = state;
  const wanted = shouldContinue(result, policy);
  const stop = wanted ? guards.stopCause() : undefined;
  if (stop !== undefined) guards.stop(stop);
  const verdict = decide(result.passes, result.passes + result.failures, policy);
  if (verdict !== undefined) {
    return { ...result, ...caseVerdict(evalCase, result, verdict, policy) };
  }
  // A guard can leave a case without a verdict, like the token budget. (A wanted trial means that
  // the errors did not use up the retries.)
  if (stop !== undefined && stop !== 'signal') {
    return { ...result, outcome: 'skip', reason: `${guards.reasonOf(stop)} before the verdict` };
  }
  // The errors used up the retries: the error of the last trial is the reason.
  if (!wanted) return erroredCase(result);
  // The policy wanted another trial, and an abort or `finish()` kept it from starting.
  return erroredCase(result, cutShort(guards.signal, caseSignal));
}

/**
 * Why a wanted trial did not start when no guard stopped the run, as the reason of the case says
 * it: the signal of the run or of the case aborted, or `finish()` ended the run.
 */
function cutShort(runSignal: AbortSignal, caseSignal: AbortSignal | undefined): string {
  if (runSignal.aborted) return 'run aborted before the verdict';
  return caseSignal?.aborted
    ? 'case aborted before the verdict'
    : 'run finished before the verdict';
}

/** Runs the set checks, emits `RunCompleted`, closes the reporters and gives the result of the run. */
async function finishRun<I, E>(
  state: RunState<I, E>,
  results: ReadonlyMap<string, CaseResult>,
): Promise<RunResult> {
  const { spec, bus, guards, usage } = state;
  guards.end();
  const cases = spec.cases.flatMap((c) => results.get(c.id) ?? []);
  const checks = spec.checks.map((check) =>
    evaluateCheck(
      check,
      spec.cases,
      results,
      state.options.partialChecks ?? 'skip',
      spec.policy.trials,
    ),
  );
  for (const check of checks) bus.emit({ type: 'CheckCompleted', ...check });
  const durationMs = Math.max(0, state.clock.now() - state.started);
  const usageBy = usage.by();
  const { stoppedBy } = guards;
  const summary = summarize(cases, checks, spec.cases, durationMs, {
    usage: usage.all.snapshot(),
    ...(usageBy !== undefined && { usageBy }),
    ...(stoppedBy !== undefined && { stoppedBy }),
  });
  bus.emit({ type: 'RunCompleted', summary });
  // A short trial limit says nothing about how long a file or network reporter needs to flush.
  const reporterErrors = await bus.close(Math.max(state.timeoutMs, DEFAULT_TRIAL_TIMEOUT_MS));
  return {
    runId: state.runId,
    evalName: spec.name,
    datasetId: spec.datasetId,
    datasetHash: state.datasetHash,
    cases,
    checks,
    summary,
    reporterErrors,
  };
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
 * outlive the run. Ordinary exceptions from a set check's `evaluate` fail that check; infrastructure
 * and misuse end it in `error`. A throwing set-check `where` is misuse.
 */
export async function runEval<I, O, E = unknown>(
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
  const cases = run.cases;
  let next = 0;
  const worker = async () => {
    while (next < cases.length) await run.runCaseDetailed(cases[next++] as EvalCase<I, E>);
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

function emptyResult(evalCase: EvalCase<unknown, unknown>): CaseAccumulator {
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
  let head = `${passes} of ${passes + failures} trials passed, needs ${requiredPasses(policy)}`;
  if (policy.earlyStop && passes + failures < policy.trials) head += '; earlyStop ended the case';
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
    !checks.some((check) => Object.hasOwn(check, INCOMPLETE_TRIALS)) &&
    verdicts > 0 &&
    skippedWhileRunning(cases, checks, dataset) === undefined;
  return { cases: caseCounts, checks: checkCounts, ok, durationMs, ...extra };
}
