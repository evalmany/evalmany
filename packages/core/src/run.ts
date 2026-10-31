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
  EvalCase,
  EvalDefinition,
  RunResult,
  RunSummary,
} from './types.js';
import { VERSION } from './version.js';

/** Options for one run. */
export interface StartRunOptions {
  /** Aborts a trial that takes longer; the trial ends in `error`. An integer from 1 to 2147483647. */
  trialTimeoutMs?: number;
  reporters?: readonly Reporter[];
  /** Cases that do not match get the outcome `skip`. */
  filter?: CasePredicate;
  /** Aborts the run: running trials end in `error`, and cases that did not start are skipped. */
  signal?: AbortSignal;
  /** Free-form labels for the run, for example the git commit or the environment. */
  labels?: Record<string, string>;
  /** The outcome of a set check when some of its cases did not run. Default: `skip`. */
  partialChecks?: 'skip' | 'fail';
}

export interface RunOptions extends StartRunOptions {
  /** Cases that run at the same time. An integer >= 1, or Infinity. The trials of one case always run in sequence. Default: 1. */
  concurrency?: number;
}

const MAX_TIMER_MS = 2 ** 31 - 1;

/** A started run. Runner adapters call `runCase` once per test and `finish` once at the end. */
export interface Run<I, E> {
  readonly id: string;
  runCase(evalCase: EvalCase<I, E>): Promise<CaseResult>;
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
  const results = new Map<string, CaseResult>();
  const started = performance.now();
  let finished: Promise<RunResult> | undefined;

  bus.emit({
    type: 'RunStarted',
    evalName: definition.name,
    dataset: { id: definition.dataset.id, hash, size: definition.dataset.cases.length },
    library: { name: '@trialkit/core', version: VERSION },
    policy,
    labels: options.labels ?? {},
  });

  async function runCase(evalCase: EvalCase<I, E>): Promise<CaseResult> {
    if (finished !== undefined) throw new Error(`run ${runId} is finished; start a new run`);
    if (results.has(evalCase.id))
      throw new Error(`case "${evalCase.id}" already ran in run ${runId}`);
    const skipReason =
      evalCase.skip ??
      (options.filter && !options.filter(evalCase) ? 'filtered out' : undefined) ??
      (runSignal.aborted ? 'run aborted' : undefined);

    const result =
      skipReason === undefined
        ? await runTrials(evalCase)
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
  }

  async function runTrials(evalCase: EvalCase<I, E>): Promise<CaseResult> {
    bus.emit({ type: 'CaseStarted', caseId: evalCase.id, tags: evalCase.tags ?? [] });
    const result = emptyResult(evalCase);
    while (shouldContinue(result, policy, runSignal)) {
      const attempt = result.trials.length + 1;
      bus.emit({ type: 'TrialStarted', caseId: evalCase.id, attempt });
      const trial = await runTrial({
        definition,
        evalCase,
        attempt,
        runSignal,
        timeoutMs: options.trialTimeoutMs,
        bus,
      });
      if ('skip' in trial) return { ...result, outcome: 'skip', reason: trial.skip };

      const { attachments: _, ...event } = trial;
      bus.emit({ type: 'TrialCompleted', caseId: evalCase.id, ...event });
      result.trials.push(trial);
      if (trial.outcome === 'pass') result.passes++;
      if (trial.outcome === 'fail') result.failures++;
      if (trial.outcome === 'error') result.errors++;
    }
    return { ...result, ...caseVerdict(evalCase, result, policy) };
  }

  function finish(): Promise<RunResult> {
    finished ??= (async () => {
      const cases = definition.dataset.cases.flatMap((c) => results.get(c.id) ?? []);
      const checks = (definition.checks ?? []).map((check) =>
        evaluateCheck(check, definition.dataset.cases, results, options.partialChecks ?? 'skip'),
      );
      for (const check of checks) bus.emit({ type: 'CheckCompleted', ...check });
      const summary = summarize(cases, checks, performance.now() - started);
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
 * Runs every case of the eval, then its set checks. When something throws (a filter or a set
 * check's `where`, for example), the run still finishes and closes its reporters, then rethrows.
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
  if (definition.scorers.length === 0) {
    throw new TypeError(`eval "${definition.name}" needs at least one scorer`);
  }
  const { trialTimeoutMs } = options;
  if (
    trialTimeoutMs !== undefined &&
    !(Number.isInteger(trialTimeoutMs) && trialTimeoutMs >= 1 && trialTimeoutMs <= MAX_TIMER_MS)
  ) {
    throw new RangeError(
      `trialTimeoutMs must be an integer from 1 to ${MAX_TIMER_MS}, got ${trialTimeoutMs}`,
    );
  }
  const ids = new Set<string>();
  for (const { id } of definition.dataset.cases) {
    if (ids.has(id))
      throw new TypeError(`dataset "${definition.dataset.id}" has two cases with id "${id}"`);
    ids.add(id);
  }
  return resolvePolicy(definition.policy);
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

function shouldContinue(
  result: CaseResult,
  policy: ResolvedPolicy,
  runSignal: AbortSignal,
): boolean {
  const counted = result.passes + result.failures;
  if (runSignal.aborted || counted >= policy.attempts || result.errors > policy.errorRetries)
    return false;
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

function summarize(cases: CaseResult[], checks: CheckResult[], durationMs: number): RunSummary {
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
  const ok = caseCounts.fail + caseCounts.error + checkCounts.fail + checkCounts.error === 0;
  return { cases: caseCounts, checks: checkCounts, ok, durationMs };
}
