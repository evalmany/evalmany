// The child processes of `verify-packages.mjs` and `install-test.mjs` (npm, pnpm, tsc, attw, tar, the
// runners of the packed consumers) have a time limit. A call that hangs (a package manager that
// waits for the network, a runner that does not exit) would otherwise keep a CI slot until the
// limit of the whole job. A call that times out throws, with `code: 'ETIMEDOUT'` and a message that
// names the command and the limit, so a log shows which step hung.
// Run a child synchronously with the default timeout. An explicit `options.timeout` overrides it.
import { execFileSync, execSync } from 'node:child_process';

/** The most time that one child process may take. A healthy call takes seconds to two minutes. */
export const CHILD_TIMEOUT_MS = 300_000;

/** The options of a call, with the time limit. The call can set another limit. */
export function withTimeout(options) {
  return { timeout: CHILD_TIMEOUT_MS, ...options };
}

/** Names the command and the limit in a timeout error, which Node reports only as `spawnSync ... ETIMEDOUT`. */
function named(call, command, options) {
  try {
    return call();
  } catch (error) {
    if (error?.code === 'ETIMEDOUT') {
      error.message = `${command} did not finish within ${options.timeout / 1000} s (${error.message})`;
    }
    throw error;
  }
}

export function exec(command, options) {
  const limited = withTimeout(options);
  return named(() => execSync(command, limited), command, limited);
}

export function execFile(file, args, options) {
  const limited = withTimeout(options);
  return named(() => execFileSync(file, args, limited), [file, ...args].join(' '), limited);
}
