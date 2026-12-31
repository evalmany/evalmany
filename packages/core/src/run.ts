import { type CheckCoverage, type CloseCoverage, evaluateCheck } from './checks.js';
import { errorFrom, isInfrastructureError, isMisuse, toErrorInfo } from './errors.js';
import { type CaseCompleted, EventBus, type EventInput } from './events.js';
import { checkSuiteTimers, refusedForFakeTimers } from './fake-timers.js';
import { type Guards, startGuards } from './guards.js';
import { canonicalCases, recordedConfig, sha256Hex } from './hash.js';
import { canonicalText, copyInput, freezeRecorded } from './json.js';
import { LOG_ATTACHMENT, type SkippedLogs } from './logs.js';
import { DEFAULT_TRIAL_TIMEOUT_MS, type RunOptions, type StartRunOptions } from './options.js';
import { decide, type ResolvedPolicy, requiredPasses } from './policy.js';
import { type CaseContext, REDACTION_MARKER, RunRedaction } from './redaction.js';
import { type CasePlan, casePlan } from './sampling.js';
import { describeValue } from './text.js';
import { failureDetail, runTrial, scoreTask } from './trial.js';
import type { PendingTrialResult, TrialEnd, TrialInput } from './trial-types.js';
import type {
  Attachment,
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
import { type TrialUsage, tokenUsage, UsageTotals } from './usage.js';
import {
  captureOptions,
  plainResult,
  resolveConcurrency,
  type Validated,
  validate,
  validateRunOptions,
} from './validate.js';
import { VERSION } from './version.js';

/** Mutable only while the case runs; never exposed to callers or set checks. */
type CaseAccumulator = { -readonly [Key in keyof CaseResult]: CaseResult[Key] } & {
  trials: TrialResult[];
};

/** A started run. Runner adapters call `runCase` once per test and `finish` once at the end. */
export interface Run<I, E> {
  readonly id: string;
  /** The cases selected for this run, in dataset order. */
  readonly cases: readonly EvalCase<I, E>[];
  /**
   * Runs one case. The signal in `options` aborts this case only: its running trial ends in `error`,
   * and no new trial of the case starts. The signal of the run applies as well. Throws when the
   * run is finished, when the id is not selected for the run, or when a call for this case id
   * started before, also when that case still runs. Throws the error of `filter` too; the run then
   * ends with `stoppedBy: 'error'`.
   */
  runCase(evalCase: EvalCase<I, E>, options?: { signal?: AbortSignal }): Promise<CaseResult>;
  /** Runs the set checks, emits `RunCompleted` and closes the reporters. Safe to call twice. */
  finish(): Promise<RunResult>;
}

/** A run as `openRun` makes it: a `Run`, and `runCaseDetailed`, which `runEval` and the suites call. */
export interface OpenRun<I, E> extends Run<I, E> {
  readonly coverage: CloseCoverage | undefined;
  /** Redacted check and reporter diagnostics for the runner, when redaction is enabled. */
  readonly diagnostics: RunDiagnostics | undefined;
  readonly clock: { now(): number };
  /** Records a blocked queued case and returns its reporter-facing result. */
  skipBlockedCase(
    evalCase: EvalCase<I, E>,
    caseSignal?: AbortSignal,
    now?: number,
  ): CaseResult | undefined;
  /** Cuts sibling trials when a case throws. */
  abort(reason: unknown): void;
  /** `runCase`, with what the test report of the case needs besides its result. */
  runCaseDetailed(evalCase: EvalCase<I, E>, options?: { signal?: AbortSignal }): Promise<CaseRun>;
}

/** What `runCaseDetailed` gives: the result of the case, and the logs that no trial result holds. */
export interface CaseRun {
  result: CaseResult;
  /** Redacted result for the adapter. Programmatic callers still receive `result`. */
  display?: CaseResult;
  /**
   * The logs of a trial that called `ctx.skip` after the counted trials decided that the case
   * failed or ended in `error`. The trial has no result, so the test report shows them from here.
   */
  skippedLogs?: SkippedLogs;
}

interface CaseEnd {
  result: CaseResult;
  skippedTrial?: TrialResult;
  /** A cutoff before a verdict, separate from the detail of the last trial error. */
  cut?: string;
}

type RunDiagnostics = Pick<RunResult, 'checks' | 'reporterErrors'>;

/**
 * What the form of an eval decides in a run: how one trial runs, and the input of a case. The
 * definition form calls the task and the scorers, and the input is the input of the case. The test
 * form calls the body of the test, and the input is the one of the first `run` call of the case.
 */
export interface RunForm<I, E> {
  readonly kind: 'definition' | 'test';
  trial(input: TrialInput<I, E>): Promise<TrialEnd>;
  /** The canonical JSON of the input of a case that started, or `undefined` when it has none. */
  inputText(evalCase: EvalCase<I, E>): string | undefined;
}

/** What a run needs to know about a validated eval. */
export interface RunSpec<I, E> extends CasePlan<I, E> {
  name: string;
  datasetId: string;
  checks: readonly SetCheck[];
  policy: ResolvedPolicy;
  /** Checked config text, captured at launch or at suite declaration. */
  configText: string | undefined;
  /**
   * The run is the run of a suite in a runner adapter: each trial refuses fake timers, which would
   * stop its time limit, the only one left (see `refusedForFakeTimers`).
   */
  inSuite?: boolean;
  testTarget?: ((caseId: string) => CaseCompleted['test']) | undefined;
}

/**
 * Validates the definition and the options, starts a run and returns it. Runner adapters use it
 * to run cases one at a time and end the run with `finish`; `runEval` is the one-call form. It
 * throws before any event when the definition or an option is not valid.
 */
export async function startRun<I, O, E>(
  definition: EvalDefinition<I, O, E>,
  options: StartRunOptions = {},
): Promise<Run<I, E>> {
  const checked = validate(definition, validateRunOptions(captureOptions('startRun', options)));
  const { id, cases, runCase, finish } = await startDefinitionRun(checked);
  return { id, cases, runCase, finish };
}

/**
 * Starts a definition-form run using options and dataset rows that its caller already checked.
 */
export function startDefinitionRun<I, O, E>(
  { policy, dataset, configText, runOptions, name, task, scorers, checks }: Validated<I, O, E>,
  suiteSignal?: AbortSignal,
  testTarget?: RunSpec<I, E>['testTarget'],
  plan = casePlan(dataset.cases, (id) => dataset.byId.get(id), runOptions.sample),
): Promise<OpenRun<I, E>> {
  const spec = {
    name,
    datasetId: dataset.id,
    ...plan,
    checks,
    policy,
    inSuite: suiteSignal !== undefined,
    configText,
    testTarget,
  };
  const options = suiteSignal === undefined ? runOptions : { ...runOptions, signal: suiteSignal };
  return openRun(spec, options, {
    kind: 'definition',
    trial: (input) =>
      runTrial(input, (frame) => {
        const evalCase = { ...input.evalCase, input: copyInput(input.evalCase.input) };
        return scoreTask(task, scorers, evalCase, frame);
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
  readonly redact: RunRedaction | undefined;
  readonly expected: ReadonlyMap<string, unknown> | undefined;
  readonly recordedTrials: WeakMap<TrialResult, TrialResult> | undefined;
  readonly recordedCases: Map<string, CaseResult> | undefined;
  readonly usage: UsageTotals;
  readonly openCaseIds: Set<string> | undefined;
  onCaseCut(caseId: string): void;
  /** The time limit of each trial. */
  readonly timeoutMs: number;
  /** The clock of the start of the run: fake timers that a test installs later replace `performance`. */
  readonly clock: { now(): number };
  readonly started: number;
  coverage?: CloseCoverage;
  diagnostics?: RunDiagnostics;
  /** True once `finish()` was called. */
  finished(): boolean;
}

/** Starts a run of a validated eval. `startRun`, `createSuite` and `createTestSuite` use it. */
export async function openRun<I, E>(
  spec: RunSpec<I, E>,
  options: StartRunOptions,
  form: RunForm<I, E>,
): Promise<OpenRun<I, E>> {
  const runId = crypto.randomUUID();
  const casesText = canonicalCases({ cases: spec.datasetCases });
  const hash = `sha256:${await sha256Hex(casesText)}`;
  const config = spec.configText === undefined ? undefined : await recordedConfig(spec.configText);
  checkSuiteTimers(spec.inSuite);
  const usage = new UsageTotals();
  const bus = new EventBus(runId, options.reporters ?? []);
  const { clock } = bus;
  const started = clock.now();
  const hook = bus.hasReporters || spec.inSuite ? options.redact : undefined;
  const redact = hook == null ? undefined : new RunRedaction(hook);
  if (bus.hasReporters || redact !== undefined) {
    const { sample } = options;
    const event = {
      type: 'RunStarted',
      form: form.kind,
      evalName: spec.name,
      dataset: { id: spec.datasetId, hash, size: spec.datasetCases.length },
      library: { name: '@evalmany/core', version: VERSION },
      policy: spec.policy,
      labels: { ...options.labels },
      ...(sample !== undefined && {
        sample: { ...sample, total: spec.datasetCases.length, ids: spec.cases.map(({ id }) => id) },
      }),
      ...config,
    } satisfies EventInput;
    bus.emit(redact?.record(event) ?? event);
  }
  let finished: Promise<RunResult> | undefined;
  let interrupted: Set<string> | undefined;
  const state: RunState<I, E> = {
    runId,
    datasetHash: hash,
    spec,
    options,
    form,
    bus,
    redact,
    expected: redact === undefined ? undefined : snapshotExpected(spec.datasetCases, casesText),
    recordedTrials: redact === undefined ? undefined : new WeakMap(),
    recordedCases: redact !== undefined && spec.inSuite ? new Map() : undefined,
    guards: startGuards(options, usage.all, clock, started),
    usage,
    openCaseIds: bus.hasReporters ? new Set() : undefined,
    onCaseCut(caseId) {
      if (!spec.inSuite) return;
      interrupted ??= new Set();
      interrupted.add(caseId);
    },
    timeoutMs: options.trialTimeoutMs ?? DEFAULT_TRIAL_TIMEOUT_MS,
    clock,
    started,
    finished: () => finished !== undefined,
  };
  const results = new Map<string, CaseResult>();
  const claim = caseClaims(state);

  async function runCaseDetailed(
    evalCase: EvalCase<I, E>,
    { signal: caseSignal }: { signal?: AbortSignal } = {},
  ): Promise<CaseRun> {
    // Reserve the id before any trial starts, including while an earlier call is still running.
    const registered = claim(evalCase);
    try {
      const ran = await runClaimedCase(state, registered, caseSignal);
      interrupted?.delete(registered.id);
      return recordCase(state, results, registered, ran);
    } catch (error) {
      // A callback (`filter`) threw, so the case has no result: the run did not run everything.
      // A trial never gets here, because its errors end in its result. The caller gets the error.
      state.guards.stop('error');
      if (state.redact !== undefined && state.spec.inSuite) {
        const classification = classificationOf(error);
        const diagnostic = state.redact.record({ type: 'Diagnostic', error: toErrorInfo(error) });
        throw errorFrom(diagnostic.error, classification);
      }
      throw error;
    }
  }

  return {
    id: runId,
    cases: spec.cases,
    clock,
    get coverage() {
      return state.coverage;
    },
    get diagnostics() {
      return state.diagnostics;
    },
    skipBlockedCase(evalCase, caseSignal, now) {
      if (evalCase.skip != null) return;
      const reason = state.guards.blocked(caseSignal, now);
      if (reason === undefined) return;
      const row = claim(evalCase);
      const result = sealCase({ ...emptyResult(row), outcome: 'skip', reason });
      const ran = recordCase(state, results, row, { result });
      return ran.display ?? ran.result;
    },
    abort: state.guards.abort,
    runCase: async (evalCase, caseOptions) => (await runCaseDetailed(evalCase, caseOptions)).result,
    runCaseDetailed,
    finish() {
      if (finished === undefined) {
        const { promise, resolve } = Promise.withResolvers<RunResult>();
        finished = promise;
        // A local abort normally has a case result. Close can preempt that evidence.
        if (interrupted?.size) state.guards.stop('signal');
        resolve(finishRun(state, results));
      }
      return finished;
    },
  };
}

function classificationOf(error: unknown): 'misuse' | 'infrastructure' | 'failure' {
  if (isMisuse(error)) return 'misuse';
  return isInfrastructureError(error) ? 'infrastructure' : 'failure';
}

/** Reuse the dataset's hash snapshot, not caller-owned values with accessors or toJSON. */
function snapshotExpected(
  cases: readonly EvalCase<unknown>[],
  text: string,
): ReadonlyMap<string, unknown> | undefined {
  if (!cases.some(({ expected }) => typeof expected === 'object' && expected !== null)) return;
  const rows = JSON.parse(text) as { id: string; expected?: unknown }[];
  return new Map(
    rows.flatMap(({ id, expected }) =>
      expected === undefined ? [] : [[id, freezeRecorded(expected)] as const],
    ),
  );
}

function caseContext(
  row: EvalCase<unknown>,
  expected: ReadonlyMap<string, unknown> | undefined,
): CaseContext {
  const { expected: original } = row;
  const value =
    typeof original === 'object' && original !== null ? expected?.get(row.id) : original;
  return {
    ...(value !== undefined &&
      typeof value !== 'function' &&
      typeof value !== 'symbol' && { expected: value }),
    ...(row.metadata !== undefined && { metadata: row.metadata }),
  };
}

/**
 * Reserves a dataset case for the run before any asynchronous work starts. Throws for a run that
 * finished, a case that is not in the dataset, and a case that started before.
 */
function caseClaims<I, E>(state: RunState<I, E>): (evalCase: EvalCase<I, E>) => EvalCase<I, E> {
  const { runId } = state;
  // The ids that `runCase` took, also of the cases that still run: the results have only the ones that ended.
  const startedIds = new Set<string>();
  return (evalCase) => {
    if (state.finished()) throw new Error(`run ${runId} is finished; start a new run`);
    const { id } = evalCase;
    const registered = state.spec.caseById(id);
    if (registered === undefined) {
      const list =
        state.spec.cases === state.spec.datasetCases
          ? `dataset of run ${runId}`
          : `sampled case list of run ${runId}; use run.cases`;
      throw new Error(`case ${describeValue(id)} is not in the ${list}`);
    }
    if (startedIds.has(id)) {
      throw new Error(`case ${describeValue(id)} already started in run ${runId}`);
    }
    startedIds.add(id);
    return registered;
  };
}

/** Runs a case that the run claimed: its trials, or none when it does not run, and the hash of its input. */
async function runClaimedCase<I, E>(
  state: RunState<I, E>,
  evalCase: EvalCase<I, E>,
  caseSignal: AbortSignal | undefined,
): Promise<CaseEnd> {
  const skipReason = skipReasonFor(state, evalCase, caseSignal);
  // A serial suite can finish inside its filter. The admitted case must fail its runner test,
  // but its result must not enter the finished run.
  const cutByClose = state.spec.inSuite === true && state.finished();
  const reason = cutByClose ? 'the suite ended' : skipReason;
  const runs = reason === undefined;
  // The text is read before any trial starts and can throw: then no trial starts. The hash of
  // the text runs beside the trials, and `Promise.all` handles its rejection in every case.
  const textOf = () => (runs ? state.form.inputText(evalCase) : undefined);
  const [before, ran] = await Promise.all([
    hashOfText(textOf()),
    runs
      ? runTrials(state, evalCase, caseSignal)
      : {
          result: {
            ...emptyResult(evalCase),
            outcome: cutByClose ? ('error' as const) : ('skip' as const),
            reason,
          },
        },
  ]);
  // The test form learns its input during the trial, so the hash is read again after the trials.
  const inputHash = before ?? (await hashOfText(textOf()));
  const result = { ...ran.result, ...(inputHash !== undefined && { inputHash }) };
  return { ...ran, result: sealCase(result) };
}

function sealCase(result: CaseResult): CaseResult {
  Object.freeze(result.trials);
  Object.freeze(result.tags);
  return Object.freeze(result);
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

/** Commits a case and publishes the same evidence that its runner test can see. */
function recordCase<I, E>(
  state: RunState<I, E>,
  results: Map<string, CaseResult>,
  row: EvalCase<I, E>,
  ending: CaseEnd,
): CaseRun {
  const { redact, bus } = state;
  const { result, skippedTrial } = ending;
  if (redact === undefined) {
    if (!state.finished()) {
      results.set(result.caseId, result);
      if (bus.hasReporters) bus.emit(caseEvent(state, result));
      state.openCaseIds?.delete(result.caseId);
    }
    return { result, ...logExcerpt(skippedTrial) };
  }
  const display = caseDisplay(state, row, ending);
  if (state.finished()) return { result, display };
  return commitRedactedCase(state, results, row, ending, display, redact);
}

function commitRedactedCase(
  state: RunState<unknown, unknown>,
  results: Map<string, CaseResult>,
  row: EvalCase<unknown>,
  { result, skippedTrial }: CaseEnd,
  display: CaseResult,
  redact: RunRedaction,
): CaseRun {
  const recorded = redact.record(caseEvent(state, display), caseContext(row, state.expected));
  const { reason: _, ...counts } = display;
  const shown = sealCase({
    ...counts,
    ...(recorded.reason !== undefined && { reason: recorded.reason }),
  });
  if (!state.finished()) {
    results.set(result.caseId, result);
    if (shown.outcome === 'skip') state.recordedCases?.set(result.caseId, shown);
    state.openCaseIds?.delete(result.caseId);
    state.bus.emit(recorded);
  }
  const skippedDisplay =
    skippedTrial === undefined ? undefined : state.recordedTrials?.get(skippedTrial);
  return { result, display: shown, ...logExcerpt(skippedDisplay) };
}

type CaseCompletedInput = Extract<EventInput, { type: 'CaseCompleted' }>;

function caseEvent(state: RunState<unknown, unknown>, result: CaseResult): CaseCompletedInput {
  const { caseId, outcome, reason, passes, failures, errors, inputHash } = result;
  const started = state.openCaseIds?.has(caseId);
  const test = state.spec.testTarget?.(caseId);
  return {
    type: 'CaseCompleted',
    caseId,
    outcome,
    ...(reason !== undefined && { reason }),
    passes,
    failures,
    errors,
    ...(state.options.sample && !started && result.tags.length > 0 && { tags: result.tags }),
    ...(inputHash !== undefined && { inputHash }),
    ...(test !== undefined && { test }),
  };
}

function caseDisplay(
  state: RunState<unknown, unknown>,
  row: EvalCase<unknown>,
  { result, cut }: CaseEnd,
): CaseResult {
  const { reason, ...counts } = result;
  const trials = result.trials.flatMap((trial) => state.recordedTrials?.get(trial) ?? []);
  const display = { ...counts, trials };
  if (result.outcome === 'fail')
    return { ...display, ...caseVerdict(row, display, 'fail', state.spec.policy) };
  if (result.outcome === 'error') return erroredCase(display, cut);
  return {
    ...display,
    ...(reason !== undefined && {
      reason: state.finished() ? 'run finished before recording the case' : reason,
    }),
  };
}

function logExcerpt(trial: TrialResult | undefined): { skippedLogs?: SkippedLogs } {
  if (trial === undefined) return {};
  const attachments = trial.attachments.filter((item) => item.name === LOG_ATTACHMENT);
  return attachments.length === 0 ? {} : { skippedLogs: { trial: trial.trial, attachments } };
}

/** Runs the trials of a case while its policy wants another one and nothing stops the run. */
async function runTrials<I, E>(
  state: RunState<I, E>,
  evalCase: EvalCase<I, E>,
  caseSignal: AbortSignal | undefined,
): Promise<CaseEnd> {
  const { bus, guards } = state;
  const caseStop = caseSignal ? AbortSignal.any([caseSignal]) : undefined;
  if (!state.finished()) state.openCaseIds?.add(evalCase.id);
  bus.emit({ type: 'CaseStarted', caseId: evalCase.id, tags: [...(evalCase.tags ?? [])] });
  const result = emptyResult(evalCase);
  // After finish() no trial starts: nobody records it, and its model calls would still cost money.
  while (
    !(
      state.finished() ||
      guards.stopCause(caseStop) !== undefined ||
      guards.signal.aborted ||
      caseStop?.aborted
    ) &&
    shouldContinue(result, state.spec.policy)
  ) {
    const trial = result.trials.length + 1;
    const origin = { clock: bus.clock, started: bus.clock.now() };
    bus.emit({ type: 'TrialStarted', caseId: evalCase.id, trial }, origin.started);
    guards.enterTrial();
    let end: TrialEnd;
    try {
      end = await startTrial(state, evalCase, trial, caseStop, origin);
    } finally {
      guards.leaveTrial();
    }
    const recorded = recordTrial(state, evalCase, result, end, origin.started);
    if (recorded === 'stop' || end.refused) return { result: erroredCase(result) };
    if (typeof recorded === 'object')
      return skipped(state, evalCase, result, end.result, recorded.skip);
    if (end.caseAborted) return settle(state, evalCase, result, caseSignal, true);
  }
  return settle(state, evalCase, result, caseSignal);
}

/** Runs one trial. In a suite of a runner adapter, fake timers would stop its time limit. */
function startTrial<I, E>(
  state: RunState<I, E>,
  evalCase: EvalCase<I, E>,
  trial: number,
  caseSignal: AbortSignal | undefined,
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
      signal: guards.signal,
      caseSignal,
      timeoutMs,
      bus,
      redact: state.redact,
      origin,
      onCut,
      onCaseCut: state.onCaseCut,
      observeCaller: guards.observeCaller,
      expireRun: guards.expire,
    })
  );
}

/** Collects the caller's trial; only an open run accepts its usage and publishes it. */
function recordTrial<I, E>(
  state: RunState<I, E>,
  evalCase: EvalCase<I, E>,
  result: CaseAccumulator,
  { result: trial, usage, skip, settleAttachments }: TrialEnd,
  started: number,
): 'counted' | 'stop' | { skip: string } {
  const accepted = acceptTrialUsage(state, trial, usage, skip, started);
  const skipReason = accepted ? skip : undefined;
  publishTrial(state, evalCase.id, trial, skipReason !== undefined, settleAttachments);
  if (skipReason !== undefined) return { skip: skipReason };
  freezeRecorded(trial);
  result.trials.push(trial);
  result.passes += Number(trial.outcome === 'pass');
  result.failures += Number(trial.outcome === 'fail');
  result.errors += Number(trial.outcome === 'error');
  if (state.finished()) return accepted ? 'counted' : 'stop';
  if (trial.outcome === 'error') state.guards.countError();
  if (accepted) return 'counted';
  if (!shouldContinue(result, state.spec.policy)) return 'stop';
  const cause = state.guards.stopCause();
  if (cause !== undefined) state.guards.stop(cause);
  return 'stop';
}

function acceptTrialUsage(
  state: RunState<unknown, unknown>,
  trial: PendingTrialResult,
  usage: TrialUsage | undefined,
  skipReason: string | undefined,
  started: number,
): boolean {
  if (usage === undefined) return true;
  try {
    if (!state.finished()) state.usage.addTrial(usage);
  } catch (error) {
    trial.outcome = 'error';
    trial.errorClass = 'misuse';
    trial.error = toErrorInfo(error);
    trial.scores = [];
    if (skipReason !== undefined) trial.durationMs = Math.max(0, state.bus.clock.now() - started);
    state.guards.usageOverflow();
    return false;
  }
  recordTrialUsage(trial, usage);
  return true;
}

function completedTrial(
  caseId: string,
  trial: TrialResult,
): Extract<EventInput, { type: 'TrialCompleted' }> {
  const { attachments: _, ...event } = trial;
  return { type: 'TrialCompleted', caseId, ...event };
}

/** Prepare each recorded view without changing the trial results that the eval uses. */
function publishTrial(
  state: RunState<unknown, unknown>,
  caseId: string,
  trial: TrialResult,
  didSkip: boolean,
  settleAttachments: TrialEnd['settleAttachments'],
): void {
  const { bus, redact, recordedTrials } = state;
  if (state.finished() || (!bus.hasReporters && redact === undefined)) return;
  const completed = didSkip ? undefined : completedTrial(caseId, trial);
  if (redact === undefined) {
    if (completed !== undefined) bus.emit(completed);
    return;
  }
  const attachments = settleAttachments?.(didSkip ? 'skip' : trial.outcome) ?? [];
  const event = completed === undefined ? undefined : redact.record(completed);
  if (event !== undefined) bus.emit(event);
  const shown = shownTrial(trial, event, attachments);
  recordedTrials?.set(trial, shown);
}

function shownTrial(
  trial: TrialResult,
  event: TrialCompletedInput | undefined,
  attachments: readonly Attachment[],
): TrialResult {
  if (event === undefined) return { ...trial, attachments };
  const { caseId: _, type: __, ...fields } = event;
  return { ...fields, attachments };
}

type TrialCompletedInput = Extract<EventInput, { type: 'TrialCompleted' }>;

function recordTrialUsage(trial: PendingTrialResult, usage: TrialUsage): void {
  if (usage.visible) trial.usage = tokenUsage(usage.total);
  if (usage.scorers !== undefined) {
    trial.usageBy = {
      ...(usage.task !== undefined && { task: tokenUsage(usage.task) }),
      scorers: tokenUsage(usage.scorers),
    };
  }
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
  trial: TrialResult,
  reason: string,
): CaseEnd {
  const { policy } = state.spec;
  const verdict = decide(result.passes, result.passes + result.failures, policy);
  const ended: CaseResult =
    verdict === undefined
      ? { ...result, outcome: 'skip', reason }
      : { ...result, ...caseVerdict(evalCase, result, verdict, policy) };
  return { result: ended, skippedTrial: trial };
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
  caseAborted = false,
): CaseEnd {
  const { policy } = state.spec;
  const { guards } = state;
  const wanted = shouldContinue(result, policy);
  const stop = wanted && !caseAborted ? guards.stopCause(caseSignal) : undefined;
  if (stop !== undefined) guards.stop(stop);
  const verdict = decide(result.passes, result.passes + result.failures, policy);
  if (verdict !== undefined) {
    return { result: { ...result, ...caseVerdict(evalCase, result, verdict, policy) } };
  }
  // A guard can leave a case without a verdict, like the token budget. (A wanted trial means that
  // the errors did not use up the retries.)
  if (stop !== undefined && stop !== 'signal') {
    return {
      result: { ...result, outcome: 'skip', reason: `${guards.reasonOf(stop)} before the verdict` },
    };
  }
  // The errors used up the retries: the error of the last trial is the reason.
  if (!wanted) return { result: erroredCase(result) };
  // The policy wanted another trial, and an abort or `finish()` kept it from starting.
  const cut = caseAborted ? 'case aborted before the verdict' : cutShort(guards.signal, caseSignal);
  return { result: erroredCase(result, cut), cut };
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
  const { spec, bus, guards, usage, redact } = state;
  bus.finishWork();
  guards.end();
  const covered: CheckCoverage = { skippedIds: new Set(), trials: [] };
  const checks = spec.checks.map((check) =>
    evaluateCheck(
      check,
      spec.cases,
      results,
      state.options.partialChecks ?? 'skip',
      spec.policy.trials,
      covered,
    ),
  );
  const cases: CaseResult[] = [];
  const runtimeSkips: CaseResult[] = [];
  let counted = 0;
  for (const row of spec.cases) {
    const result = results.get(row.id);
    if (result === undefined) continue;
    cases.push(result);
    if (row.skip == null) counted++;
    if (covered.skippedIds.has(row.id))
      runtimeSkips.push(state.recordedCases?.get(row.id) ?? result);
  }
  state.coverage = { counted, skipped: runtimeSkips, trials: covered.trials };
  const shownChecks = recordChecks(bus, redact, checks);
  const durationMs = Math.max(0, state.clock.now() - state.started);
  const usageBy = usage.by();
  const { stoppedBy } = guards;
  const partial = runtimeSkips.length > 0 || covered.trials.length > 0;
  const summary = summarize(cases, checks, partial, durationMs, {
    usage: usage.all.snapshot(),
    ...(usageBy !== undefined && { usageBy }),
    ...(stoppedBy !== undefined && { stoppedBy }),
    ...(redact?.failed && { error: { errorClass: 'misuse', message: REDACTION_MARKER } }),
  });
  if (bus.hasReporters) {
    const openCaseIds = state.openCaseIds;
    bus.emit({
      type: 'RunCompleted',
      summary,
      ...(openCaseIds?.size && { openCaseIds: [...openCaseIds] }),
    });
  }
  const reporterErrors = await closeReporters(state, shownChecks);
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

async function closeReporters(
  state: RunState<unknown, unknown>,
  checks: CheckResult[],
): Promise<RunResult['reporterErrors']> {
  // A short trial limit says nothing about how long a file or network reporter needs to flush.
  const reporterErrors = await state.bus.close(Math.max(state.timeoutMs, DEFAULT_TRIAL_TIMEOUT_MS));
  if (state.redact !== undefined && state.spec.inSuite) {
    state.diagnostics = {
      checks,
      reporterErrors: reporterErrors.map(() => ({
        name: 'Error',
        message: 'reporter delivery failed',
      })),
    };
  }
  return reporterErrors;
}

function recordChecks(
  bus: EventBus,
  redact: RunRedaction | undefined,
  checks: CheckResult[],
): CheckResult[] {
  if (redact === undefined) {
    if (bus.hasReporters)
      for (const check of checks) bus.emit({ type: 'CheckCompleted', ...check });
    return checks;
  }
  return checks.map((check) => {
    const event = redact.record({ type: 'CheckCompleted', ...check });
    bus.emit(event);
    const { type: _, ...shown } = event;
    return shown;
  });
}

/** Returns the definition unchanged; it exists so TypeScript infers the input and output types. */
export function defineEval<I, O, E = unknown>(
  definition: EvalDefinition<I, O, E>,
): EvalDefinition<I, O, E> {
  return definition;
}

/**
 * Runs the selected cases of the eval, then its set checks. When `filter` throws, the run still finishes
 * and closes its reporters (`ok` is `false` and `stoppedBy` is `error`), then `runEval` rethrows
 * the error. The trials that still run get an aborted `ctx.signal` first, so that they do not
 * outlive the run. Ordinary exceptions from a set check's `evaluate` fail that check; infrastructure
 * and misuse end it in `error`. A throwing set-check `where` is misuse.
 */
export async function runEval<I, O, E = unknown>(
  definition: EvalDefinition<I, O, E>,
  options: RunOptions = {},
): Promise<RunResult> {
  const captured = captureOptions('runEval', options);
  const concurrency = resolveConcurrency(captured.concurrency);
  const checked = validate(definition, validateRunOptions(captured));
  const run = await startDefinitionRun(checked);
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
    run.abort(error);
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

/** A decided verdict stops trials only with early stop; count and retry limits always apply. */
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
 * because cases skipped while running or counted trial observations are missing.
 */
function summarize(
  cases: CaseResult[],
  checks: CheckResult[],
  partial: boolean,
  durationMs: number,
  extra: Pick<RunSummary, 'usage' | 'usageBy' | 'stoppedBy' | 'error'>,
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
    extra.error === undefined &&
    extra.stoppedBy === undefined &&
    !partial &&
    verdicts > 0;
  return { cases: caseCounts, checks: checkCounts, ok, durationMs, ...extra };
}
