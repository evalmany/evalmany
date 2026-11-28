// The child processes of `verify-packages.mjs` and `install-test.mjs` (npm, pnpm, tsc, attw, tar, the
// runners of the packed consumers) have a time limit. A call that hangs (a package manager that
// waits for the network, a runner that does not exit) would otherwise keep a CI slot until the
// limit of the whole job. A call that times out throws, with `code: 'ETIMEDOUT'`.
// Run a child synchronously with the default timeout. An explicit `options.timeout` overrides it.
import { execFileSync, execSync } from 'node:child_process';

/** The most time that one child process may take. A healthy call takes seconds to two minutes. */
export const CHILD_TIMEOUT_MS = 300_000;

/** The options of a call, with the time limit. The call can set another limit. */
export function withTimeout(options) {
  return { timeout: CHILD_TIMEOUT_MS, ...options };
}

export function exec(command, options) {
  return execSync(command, withTimeout(options));
}

export function execFile(file, args, options) {
  return execFileSync(file, args, withTimeout(options));
}
