// The part of smoke.mjs that runs the same file in Bun and in Deno, so that a test can call it with
// a fake `spawn`.
import { spawnSync } from 'node:child_process';

// A healthy run takes about a second. Bun 1.3 does not exit while a top-level await waits for a
// timer that does not keep the process alive: it hangs until this timeout.
const CHILD_TIMEOUT_MS = 30_000;

/** True in CI: the variable `CI` is set, and not to `0` or `false`. */
export function inCi(env = process.env) {
  return !['', '0', 'false'].includes(env.CI ?? '');
}

/**
 * Runs `file` in Bun and in Deno, each as a plain script with no test runner that keeps the process
 * alive. Returns true when it passed in both. A runtime that is not installed is skipped on a
 * developer's machine. In CI it fails the check: CI installs both, so a missing one would let the
 * check pass after it ran in fewer runtimes than the docs name.
 */
export function runInOtherRuntimes(
  file,
  { env = process.env, spawn = spawnSync, log = console.log } = {},
) {
  let ok = true;
  for (const [command, args] of [
    ['bun', [file]],
    ['deno', ['run', '-A', file]],
  ]) {
    const { error, status } = spawn(command, args, { stdio: 'inherit', timeout: CHILD_TIMEOUT_MS });
    if (error?.code === 'ENOENT') {
      const ci = inCi(env);
      log(
        ci
          ? `✗ ${command}: not installed, and the check in CI must run in it`
          : `- ${command}: not installed, skipped`,
      );
      ok &&= !ci;
    } else if (error?.code === 'ETIMEDOUT') {
      log(`✗ ${command}: did not finish in ${CHILD_TIMEOUT_MS / 1000} s`);
      ok = false;
    } else if (error || status !== 0) {
      ok = false;
    }
  }
  return ok;
}
