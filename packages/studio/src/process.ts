import { type ChildProcess, spawn } from 'node:child_process';
import { MAX_TIMER_MS } from '@trialkit/core/internal';

export const DEFAULT_RUN_TIMEOUT_MS = 600_000;

/** The grace for a test runner to exit after its run limit or `RunCompleted`. */
export const RUNNER_CLEANUP_MS = 1_000;

/**
 * How long the server waits after the run limit that a child announced before it aborts the child.
 * Core ends the run at its own limit, which starts inside the child, and keeps the partial run.
 * The wait covers the cleanup of the runner and the last writes of the child. The abort is the
 * backstop for a child that does not stop itself, for example one that blocks its event loop.
 */
export const RUN_GRACE_MS = RUNNER_CLEANUP_MS + 4_000;

/** Whether `value` is a `runTimeoutMs` that a timer takes: an integer from 1 to MAX_TIMER_MS. */
export function isRunTimeoutMs(value: unknown): value is number {
  return (
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= MAX_TIMER_MS
  );
}

export const MAX_LINE_BYTES = 2 * 1024 * 1024;
export const MAX_EVENTS = 10_000;
export const MAX_EVENT_BYTES = 16 * 1024 * 1024;

/**
 * Kills the Windows process tree, or one detached POSIX process group. A test runner has its own
 * group: the action child's abort handler stops it before the supervisor's one-second kill.
 * Returns the Windows taskkill process so a caller can confirm that its cleanup killed the tree.
 */
export function killTree(pid: number | undefined): ChildProcess | undefined {
  if (pid === undefined) return undefined;
  if (process.platform === 'win32') {
    const killer = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    killer.on('error', () => {});
    return killer;
  }
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    // Best-effort cleanup. A process group may already be gone; kill failures are ignored here.
  }
  return undefined;
}
