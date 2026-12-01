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
  /** Records why the run stops, when no cause came first. */
  stop(cause: NonNullable<RunSummary['stoppedBy']>): void;
  budgetReached(): boolean;
  /** Checks the absolute deadline even when synchronous work kept its timer from running. */
  expire(): void;
  /**
   * Why a case cannot start now, or undefined: a guard stopped the run, the signal of the run or of
   * the case aborted, or the budget is used up. A cause of the run goes into `stoppedBy`; the signal
   * of one case stops that case only.
   */
  blocked(caseSignal: AbortSignal | undefined): string | undefined;
  /** What keeps the next trial from starting. The signal of one case is no cause: it stops that case only. */
  stopCause(): StopCause | undefined;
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
  /** Ends the guards when the run finishes: the deadline stops, and no guard stops the run later. */
  end(): void;
}

export function startGuards(options: StartRunOptions, used: UsageCounter): Guards {
  const guard = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, guard.signal]) : guard.signal;
  const budget = options.tokenBudget ?? undefined;
  let stoppedBy: RunSummary['stoppedBy'];
  let cause: GuardCause | undefined;
  let ended = false;
  let errorTrials = 0;
  const stop = (by: NonNullable<RunSummary['stoppedBy']>) => {
    stoppedBy ??= by;
  };
  const guardReason = () => {
    if (cause === 'runTimeout') return `run timed out after ${options.runTimeoutMs} ms`;
    if (cause === 'error') return 'run stopped after usage overflow';
    return `error limit of ${options.maxErrors} reached`;
  };
  const budgetReached = () => budget !== undefined && used.totalTokens >= budget;
  const clock = performance;
  const deadline = options.runTimeoutMs == null ? undefined : clock.now() + options.runTimeoutMs;
  const expire = () => {
    if (deadline !== undefined && clock.now() > deadline) halt('runTimeout');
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
  // A ref'd timer also bounds a run in a plain Node.js process with no other handles.
  const clearRunTimer = globalThis.clearTimeout;
  const runTimer =
    options.runTimeoutMs == null
      ? undefined
      : setTimeout(() => halt('runTimeout'), options.runTimeoutMs);
  return {
    signal,
    get stoppedBy() {
      return stoppedBy;
    },
    stop,
    budgetReached,
    expire,
    blocked(caseSignal) {
      expire();
      if (cause !== undefined) {
        stop(cause);
        return guardReason();
      }
      if (signal.aborted) {
        if (!(signal.reason instanceof SuiteEnded)) stop('signal');
        return 'run aborted';
      }
      if (caseSignal?.aborted) return 'case aborted';
      if (!budgetReached()) return undefined;
      stop('tokenBudget');
      return budgetReason();
    },
    stopCause() {
      expire();
      if (cause !== undefined) return cause;
      if (signal.aborted) return signal.reason instanceof SuiteEnded ? undefined : 'signal';
      return budgetReached() ? 'tokenBudget' : undefined;
    },
    reasonOf: (by) => (by === 'tokenBudget' ? budgetReason() : guardReason()),
    trialCut() {
      if (cause !== undefined) stop(cause);
      else if (signal.aborted && !(signal.reason instanceof SuiteEnded)) stop('signal');
    },
    countError() {
      if (options.maxErrors == null) return;
      errorTrials++;
      if (errorTrials >= options.maxErrors) halt('maxErrors');
    },
    usageOverflow() {
      halt('error');
    },
    end() {
      ended = true;
      clearRunTimer(runTimer);
    },
  };
}
