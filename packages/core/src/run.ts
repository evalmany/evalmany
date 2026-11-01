import { evaluateCheck } from './checks.js';
import { EventBus, type Reporter } from './events.js';
import { datasetHash } from './hash.js';
import { decide, type ResolvedPolicy, requiredPasses, resolvePolicy } from './policy.js';
import { runTrial } from './trial.js';
import type {
  CaseOutcome,
  CasePredicate,
  CaseResult,
  CheckOutcome,
  CheckResult,
  Dataset,
  EvalCase,
  EvalDefinition,
  RunResult,
  RunSummary,
  TokenUsage,
  TrialResult,
} from './types.js';
import { describeValue, isPlainObject } from './util.js';
import { VERSION } from './version.js';

/** Options for one run. */
export interface StartRunOptions {
  /**
   * Aborts a trial that takes longer; the trial ends in `error`. An integer from 1 to 2147483647.
   * Default: 120000 (2 minutes).
   */
  trialTimeoutMs?: number;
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
  /** The outcome of a set check when some of its cases did not run: `skip` or `fail`. Default: `skip`. */
  partialChecks?: 'skip' | 'fail';
  /**
   * Stops the run when its trials have used this many tokens (input + output, from `ctx.addUsage`,
   * also in a trial that ends in `ctx.skip`). Running trials finish; no new trial starts. Cases
   * that have no verdict yet end in `skip`, and the run is not `ok`. A positive integer.
   */
  tokenBudget?: number;
}

export interface RunOptions extends StartRunOptions {
  /** Cases that run at the same time. An integer >= 1, or Infinity. The trials of one case always run in sequence. Default: 1. */
  concurrency?: number;
}

const MAX_TIMER_MS = 2 ** 31 - 1;
const DEFAULT_TRIAL_TIMEOUT_MS = 120_000;

/** A started run. Runner adapters call `runCase` once per test and `finish` once at the end. */
export interface Run<I, E> {
  readonly id: string;
  /**
   * Runs one case. The signal in `options` aborts this case only: its running trial ends in `error`,
   * and no new trial of the case starts. The signal of the run applies as well. Throws when the
   * run is finished, or when a call for this case id started before, also when that case still
   * runs. Throws the error of `filter` too; the run then ends with `stoppedBy: 'error'`.
   */
  runCase(evalCase: EvalCase<I, E>, options?: { signal?: AbortSignal }): Promise<CaseResult>;
  /** Runs the set checks, emits `RunCompleted` and closes the reporters. Safe to call twice. */
  finish(): Promise<RunResult>;
}

export async function startRun<I, O, E>(
  definition: EvalDefinition<I, O, E>,
  options: StartRunOptions = {},
): Promise<Run<I, E>> {
  const policy = validate(definition, options);
  const runId = crypto.randomUUID();
  const hash = await datasetHash(definition.dataset);
  const bus = new EventBus(runId, options.reporters ?? []);
  const runSignal = options.signal ?? new AbortController().signal;
  const timeoutMs = options.trialTimeoutMs ?? DEFAULT_TRIAL_TIMEOUT_MS;
  const results = new Map<string, CaseResult>();
  // The ids that `runCase` took, also of the cases that still run: `results` has only the ones that ended.
  const startedIds = new Set<string>();
  const started = performance.now();
  const usage = { inputTokens: 0, outputTokens: 0 };
  const budget = options.tokenBudget;
  const budgetReached = () =>
    budget !== undefined && usage.inputTokens + usage.outputTokens >= budget;
  const budgetReason = () => `token budget of ${budget} reached`;
  // The first reason that kept a case or a trial from starting. A run that used its budget up
  // exactly, or that was aborted after its last case, is complete: it has no reason.
  let stoppedBy: RunSummary['stoppedBy'];
  let finished: Promise<RunResult> | undefined;

  bus.emit({
    type: 'RunStarted',
    evalName: definition.name,
    dataset: { id: definition.dataset.id, hash, size: definition.dataset.cases.length },
    library: { name: '@trialkit/core', version: VERSION },
    policy,
    labels: options.labels ?? {},
  });

  /** Why the case does not run, or undefined when it runs. */
  function skipReasonFor(
    evalCase: EvalCase<I, E>,
    caseSignal: AbortSignal | undefined,
  ): string | undefined {
    if (evalCase.skip !== undefined) return evalCase.skip;
    if (options.filter && !options.filter(evalCase)) return 'filtered out';
    if (runSignal.aborted) {
      stoppedBy ??= 'signal';
      return 'run aborted';
    }
    if (caseSignal?.aborted) return 'case aborted';
    if (!budgetReached()) return undefined;
    stoppedBy ??= 'tokenBudget';
    return budgetReason();
  }

  async function runCase(
    evalCase: EvalCase<I, E>,
    { signal: caseSignal }: { signal?: AbortSignal } = {},
  ): Promise<CaseResult> {
    if (finished !== undefined) throw new Error(`run ${runId} is finished; start a new run`);
    // The id is taken when the call starts, not when the case ends: a second call for the same case
    // can start while the first one still runs, and the results do not have the case yet.
    if (startedIds.has(evalCase.id)) {
      throw new Error(`case "${evalCase.id}" already started in run ${runId}`);
    }
    startedIds.add(evalCase.id);
    try {
      const skipReason = skipReasonFor(evalCase, caseSignal);
      const result =
        skipReason === undefined
          ? await runTrials(evalCase, caseSignal)
          : { ...emptyResult(evalCase), outcome: 'skip' as const, reason: skipReason };
      // A case that ends after finish() (for example, when runEval stopped on an error) is not recorded.
      if (finished !== undefined) return result;
      results.set(evalCase.id, result);
      const { caseId, outcome, reason, passes, failures, errors } = result;
      bus.emit({
        type: 'CaseCompleted',
        caseId,
        outcome,
        ...(reason !== undefined && { reason }),
        passes,
        failures,
        errors,
      });
      return result;
    } catch (error) {
      // A callback (`filter`) threw, so the case has no result: the run did not run everything.
      // A trial never gets here, because its errors end in its result. The caller gets the error.
      stoppedBy ??= 'error';
      throw error;
    }
  }

  async function runTrials(
    evalCase: EvalCase<I, E>,
    caseSignal: AbortSignal | undefined,
  ): Promise<CaseResult> {
    const signal = caseSignal ? AbortSignal.any([runSignal, caseSignal]) : runSignal;
    bus.emit({ type: 'CaseStarted', caseId: evalCase.id, tags: evalCase.tags ?? [] });
    const result = emptyResult(evalCase);
    // After finish() no trial starts: nobody records it, and its model calls would still cost money.
    while (
      finished === undefined &&
      !signal.aborted &&
      !budgetReached() &&
      shouldContinue(result, policy)
    ) {
      const attempt = result.trials.length + 1;
      bus.emit({ type: 'TrialStarted', caseId: evalCase.id, attempt });
      const trial = await runTrial({ definition, evalCase, attempt, signal, timeoutMs, bus });
      if ('skip' in trial) {
        // The trial has no result, but its model calls cost tokens, so they count toward the budget.
        addUsage(trial.usage);
        return { ...result, outcome: 'skip', reason: trial.skip };
      }
      recordTrial(evalCase, result, trial);
    }
    return settle(evalCase, result);
  }

  /**
   * The case result once no more trials start. When the policy wanted another trial but the run
   * signal or the budget did not let it start, that is why the run stopped.
   */
  function settle(evalCase: EvalCase<I, E>, result: CaseResult): CaseResult {
    const stop = shouldContinue(result, policy) ? stopCause() : undefined;
    if (stop !== undefined) stoppedBy ??= stop;
    const verdict = caseVerdict(evalCase, result, policy);
    // The budget stopped the trials before the verdict: the case did not finish; it is not an error.
    if (
      verdict.outcome === 'error' &&
      stop === 'tokenBudget' &&
      result.errors <= policy.errorRetries
    ) {
      return { ...result, outcome: 'skip', reason: `${budgetReason()} before the verdict` };
    }
    return { ...result, ...verdict };
  }

  /** What kept the next trial from starting. The signal of one case is no cause: it stops that case only. */
  function stopCause(): 'signal' | 'tokenBudget' | undefined {
    if (runSignal.aborted) return 'signal';
    return budgetReached() ? 'tokenBudget' : undefined;
  }

  function addUsage(tokens: TokenUsage | undefined): void {
    usage.inputTokens += tokens?.inputTokens ?? 0;
    usage.outputTokens += tokens?.outputTokens ?? 0;
  }

  function recordTrial(evalCase: EvalCase<I, E>, result: CaseResult, trial: TrialResult): void {
    const { attachments: _, ...event } = trial;
    bus.emit({ type: 'TrialCompleted', caseId: evalCase.id, ...event });
    result.trials.push(trial);
    addUsage(trial.usage);
    result.passes += Number(trial.outcome === 'pass');
    result.failures += Number(trial.outcome === 'fail');
    result.errors += Number(trial.outcome === 'error');
  }

  function finish(): Promise<RunResult> {
    finished ??= (async () => {
      const cases = definition.dataset.cases.flatMap((c) => results.get(c.id) ?? []);
      const checks = (definition.checks ?? []).map((check) =>
        evaluateCheck(check, definition.dataset.cases, results, options.partialChecks ?? 'skip'),
      );
      for (const check of checks) bus.emit({ type: 'CheckCompleted', ...check });
      const summary = summarize(cases, checks, performance.now() - started, {
        usage: { ...usage },
        ...(stoppedBy !== undefined && { stoppedBy }),
      });
      bus.emit({ type: 'RunCompleted', summary });
      const reporterErrors = await bus.close();
      return {
        runId,
        evalName: definition.name,
        datasetId: definition.dataset.id,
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
 * the error. (A set check that throws ends in `error` instead.)
 */
export async function runEval<I, O, E>(
  definition: EvalDefinition<I, O, E>,
  { concurrency = 1, ...options }: RunOptions = {},
): Promise<RunResult> {
  if (
    !(Number.isInteger(concurrency) || concurrency === Number.POSITIVE_INFINITY) ||
    concurrency < 1
  ) {
    throw new RangeError(`concurrency must be an integer >= 1 or Infinity, got ${concurrency}`);
  }
  const run = await startRun(definition, options);
  const queue = [...definition.dataset.cases];
  const worker = async () => {
    for (let next = queue.shift(); next; next = queue.shift()) await run.runCase(next);
  };
  try {
    await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, worker));
  } catch (error) {
    queue.length = 0;
    await run.finish();
    throw error;
  }
  return run.finish();
}

function validate<I, O, E>(
  definition: EvalDefinition<I, O, E>,
  options: StartRunOptions,
): ResolvedPolicy {
  requireText('name', definition.name);
  validateScorers(definition.name, definition.scorers);
  validateChecks(definition.checks ?? []);
  validateDataset(definition.dataset);
  validateOptions(options);
  return resolvePolicy(definition.policy);
}

function validateScorers(
  evalName: string,
  scorers: readonly { name: string; version: string }[],
): void {
  if (scorers.length === 0) throw new TypeError(`eval "${evalName}" needs at least one scorer`);
  for (const [index, { name, version }] of scorers.entries()) {
    requireText(`scorers[${index}].name`, name);
    requireText(`scorers[${index}].version`, version);
  }
  requireUniqueNames('scorer', scorers);
}

function validateChecks(checks: readonly { name: string }[]): void {
  for (const [index, { name }] of checks.entries()) requireText(`checks[${index}].name`, name);
  requireUniqueNames('check', checks);
}

function validateDataset({ id, cases }: Dataset<unknown, unknown>): void {
  requireText('dataset.id', id);
  if (cases.length === 0) throw new TypeError(`dataset "${id}" has no cases`);
  const ids = new Set<string>();
  for (const [index, evalCase] of cases.entries()) {
    validateCase(index, evalCase);
    if (ids.has(evalCase.id)) {
      throw new TypeError(`dataset "${id}" has two cases with id "${evalCase.id}"`);
    }
    ids.add(evalCase.id);
  }
}

function validateCase(index: number, { id, tags }: EvalCase<unknown, unknown>): void {
  requireText(`dataset.cases[${index}].id`, id);
  if (
    tags !== undefined &&
    !(Array.isArray(tags) && tags.every((tag) => typeof tag === 'string'))
  ) {
    throw new TypeError(
      `dataset.cases[${index}].tags must be an array of strings, got ${describeValue(tags)}`,
    );
  }
}

/**
 * Throws for an option of `startRun` that is not valid: a `RangeError` for a number or a word that is
 * out of range, a `TypeError` for a label value that is not a string. It needs no definition.
 */
export function validateOptions({
  trialTimeoutMs,
  tokenBudget,
  partialChecks,
  labels,
}: StartRunOptions): void {
  if (tokenBudget !== undefined && !(Number.isInteger(tokenBudget) && tokenBudget >= 1)) {
    throw new RangeError(`tokenBudget must be a positive integer, got ${tokenBudget}`);
  }
  if (
    trialTimeoutMs !== undefined &&
    !(Number.isInteger(trialTimeoutMs) && trialTimeoutMs >= 1 && trialTimeoutMs <= MAX_TIMER_MS)
  ) {
    throw new RangeError(
      `trialTimeoutMs must be an integer from 1 to ${MAX_TIMER_MS}, got ${trialTimeoutMs}`,
    );
  }
  if (partialChecks !== undefined && partialChecks !== 'skip' && partialChecks !== 'fail') {
    throw new RangeError(
      `partialChecks must be 'skip' or 'fail', got ${describeValue(partialChecks)}`,
    );
  }
  if (labels !== undefined) validateLabels(labels);
}

function validateLabels(labels: unknown): void {
  if (!isPlainObject(labels)) {
    throw new TypeError(`labels must be an object of strings, got ${describeValue(labels)}`);
  }
  for (const [key, value] of Object.entries(labels)) {
    if (typeof value !== 'string') {
      throw new TypeError(`labels.${key} must be a string, got ${describeValue(value)}`);
    }
  }
}

/** Throws unless the value is a non-empty string. `path` names the option, for example `scorers[0].name`. */
export function requireText(path: string, value: unknown): void {
  if (typeof value !== 'string' || value === '') {
    throw new TypeError(`${path} must be a non-empty string, got ${describeValue(value)}`);
  }
}

/** Throws when two items have one name: reports key scores and checks by name, so they would merge. */
function requireUniqueNames(noun: 'scorer' | 'check', items: readonly { name: string }[]): void {
  const names = new Set<string>();
  for (const { name } of items) {
    if (names.has(name)) throw new TypeError(`two ${noun}s are named "${name}"; give each a name`);
    names.add(name);
  }
}

function emptyResult(evalCase: EvalCase<unknown, unknown>): CaseResult {
  return {
    caseId: evalCase.id,
    tags: evalCase.tags ?? [],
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
  if (counted >= policy.attempts || result.errors > policy.errorRetries) return false;
  return !(policy.earlyStop && decide(result.passes, counted, policy));
}

/**
 * The case outcome. When errors ended the trials before the verdict was decided, the outcome is
 * `error`: an error trial never turns into a fail.
 */
function caseVerdict(
  evalCase: EvalCase<unknown, unknown>,
  { passes, failures, trials }: CaseResult,
  policy: ResolvedPolicy,
): { outcome: CaseOutcome; reason?: string } {
  const counted = passes + failures;
  const verdict = decide(passes, counted, policy);
  if (verdict === undefined) {
    const error = trials.findLast((t) => t.error)?.error;
    return { outcome: 'error', reason: error ? `${error.name}: ${error.message}` : 'no trial ran' };
  }
  if (evalCase.xfail !== undefined) {
    return verdict === 'fail'
      ? { outcome: 'xfail', reason: evalCase.xfail }
      : {
          outcome: 'xpass',
          reason: `marked xfail (${evalCase.xfail}) but passed; remove the mark`,
        };
  }
  if (verdict === 'pass') return { outcome: 'pass' };
  const failed = trials.findLast((t) => t.outcome === 'fail')?.scores.find((s) => !s.pass);
  const detail = failed ? `; ${failed.name}: ${failed.reason ?? `value ${failed.value}`}` : '';
  return {
    outcome: 'fail',
    reason: `${passes} of ${counted} trials passed, needs ${requiredPasses(policy)}${detail}`,
  };
}

function summarize(
  cases: CaseResult[],
  checks: CheckResult[],
  durationMs: number,
  extra: Pick<RunSummary, 'usage' | 'stoppedBy'>,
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
  const ok = failed === 0 && extra.stoppedBy === undefined;
  return { cases: caseCounts, checks: checkCounts, ok, durationMs, ...extra };
}
