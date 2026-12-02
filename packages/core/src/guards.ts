import { wakeDeadline } from './deadline.js';
import { SuiteEnded } from './errors.js';
import type { StartRunOptions } from './options.js';
import type { RunSummary } from './types.js';
import type { UsageCounter } from './usage.js';

/** A guard that stops a run: its deadline, its error limit, or refused cumulative usage. */
type GuardCause = 'runTimeout' | 'maxErrors' | 'error';

/** What keeps the next trial from starting: a guard, the signal of the run or the token budget. */
type StopCause = GuardCause | 'signal' | 'tokenBudget';

/**
 * What stops the work of a run early: its guards, its signal and its token budget, and the reason
 * of each. `stoppedBy` keeps the first cause that cut a running trial or kept a case or a trial
 * from starting. A run that used its budget up exactly, or that was aborted after its last case,
 * is complete: it has no cause.
 */
export interface Guards {
  /** The signal of the run: it aborts when the signal of the options does, or when a guard stops the run. */
  readonly signal: AbortSignal;
  readonly stoppedBy: RunSummary['stoppedBy'];
  /** Cuts active work on a sibling's error, unless an earlier cutoff won. */
  abort(reason: unknown): void;
  /** Records why the run stops, when no cause came first and finish has not started. */
  stop(cause: NonNullable<RunSummary['stoppedBy']>): void;
  budgetReached(): boolean;
  /** Observes run cancellation independently of a deadline check. */
  observeCaller(): void;
  /** Observes the caller signal and the deadline, bounded by the local trial deadline if given. */
  expire(now?: number, noLaterThan?: number): void;
  /**
   * Why a case cannot start now, or undefined: a guard stopped the run, the signal of the run or of
   * the case aborted, or the budget is used up. A cause of the run goes into `stoppedBy`; the signal
   * of one case stops that case only.
   */
  blocked(caseSignal: AbortSignal | undefined, now?: number): string | undefined;
  /** What counted as a run-wide stop. A case abort by itself is local. */
  stopCause(caseSignal?: AbortSignal): StopCause | undefined;
  /** The reason of a cause of `stopCause`, other than the signal. */
  reasonOf(cause: Exclude<StopCause, 'signal'>): string;
  /**
   * A trial lost its work to the abort of the run, because the work had not settled. A guard that
   * did this is a cause of `stoppedBy`. Work that settled keeps its result and is no cause.
   */
  trialCut(): void;
  /** Counts a trial that ended in `error`, and stops the run at `maxErrors`. */
  countError(): void;
  /** Stops work after a usage refusal; records a cause only where work is actually cut or blocked. */
  usageOverflow(): void;
  /** Tracks active trials so finishing the run cannot disconnect their caller signal. */
  enterTrial(): void;
  leaveTrial(): void;
  /** Freezes stop evidence and disarms the run deadline, without disconnecting active trials. */
  end(): void;
}

export function startGuards(
  options: StartRunOptions,
  used: UsageCounter,
  clock: { now(): number },
  started: number,
): Guards {
  const guard = new AbortController();
  const { signal } = guard;
  // A caller's listener can stop propagation on its signal, but not on this private view.
  const source = options.signal;
  const caller = source ? AbortSignal.any([source]) : undefined;
  const budget = options.tokenBudget ?? undefined;
  let stoppedBy: RunSummary['stoppedBy'];
  let cause: GuardCause | undefined;
  let ended = false;
  let errorTrials = 0;
  let active = 0;
  const stop = (by: NonNullable<RunSummary['stoppedBy']>) => {
    if (!ended) stoppedBy ??= by;
  };
  const guardReason = () => {
    if (cause === 'runTimeout') return `run timed out after ${options.runTimeoutMs} ms`;
    if (cause === 'error') return 'run stopped after usage overflow';
    return `error limit of ${options.maxErrors} reached`;
  };
  const budgetReached = () => budget !== undefined && used.totalTokens >= budget;
  const deadline = options.runTimeoutMs == null ? undefined : started + options.runTimeoutMs;
  const observeCaller = () => {
    if (!signal.aborted && caller?.aborted) guard.abort(caller.reason);
  };
  if (caller?.aborted) observeCaller();
  else caller?.addEventListener('abort', observeCaller);
  const expire = (now = clock.now(), noLaterThan = Infinity) => {
    observeCaller();
    if (!signal.aborted && deadline !== undefined && deadline <= noLaterThan && now > deadline)
      halt('runTimeout');
  };
  const budgetReason = () => `token budget of ${budget} reached`;
  function halt(next: GuardCause): void {
    if (cause !== undefined || ended || signal.aborted) return;
    cause = next;
    const error = new DOMException(
      guardReason(),
      next === 'runTimeout' ? 'TimeoutError' : 'AbortError',
    );
    // Core made the deadline, not user code: an adapter points at the eval declaration.
    delete error.stack;
    guard.abort(error);
  }
  const trialCut = () => {
    if (cause !== undefined) stop(cause);
    else if (signal.aborted && !(signal.reason instanceof SuiteEnded)) stop('signal');
  };
  const stopCause = (caseSignal?: AbortSignal, now?: number): StopCause | undefined => {
    const caseAborted = caseSignal?.aborted === true;
    // A case that is already cancelled cannot be the work a new run deadline stops.
    if (caseAborted) observeCaller();
    else expire(now);
    if (cause !== undefined) return cause;
    if (signal.aborted) return signal.reason instanceof SuiteEnded ? undefined : 'signal';
    return !caseAborted && budgetReached() ? 'tokenBudget' : undefined;
  };
  const reasonOf = (by: Exclude<StopCause, 'signal'>) =>
    by === 'tokenBudget' ? budgetReason() : guardReason();
  const clearRunTimer =
    deadline === undefined
      ? undefined
      : wakeDeadline(clock, deadline, (now) => {
          expire(now);
          return signal.aborted || ended;
        });
  return {
    signal,
    abort: (reason) => guard.abort(reason),
    get stoppedBy() {
      return stoppedBy;
    },
    stop,
    budgetReached,
    observeCaller,
    expire,
    blocked(caseSignal, now) {
      const by = stopCause(caseSignal, now);
      if (by !== undefined) {
        stop(by);
        return by === 'signal' ? 'run aborted' : reasonOf(by);
      }
      if (signal.aborted) return 'run aborted';
      return caseSignal?.aborted ? 'case aborted' : undefined;
    },
    stopCause,
    reasonOf,
    trialCut,
    countError() {
      if (options.maxErrors == null) return;
      errorTrials++;
      if (errorTrials >= options.maxErrors) halt('maxErrors');
    },
    usageOverflow() {
      halt('error');
    },
    enterTrial() {
      if (caller) active++;
    },
    leaveTrial() {
      if (caller && --active === 0 && ended) caller.removeEventListener('abort', observeCaller);
    },
    end() {
      ended = true;
      if (active === 0) caller?.removeEventListener('abort', observeCaller);
      clearRunTimer?.();
    },
  };
}
