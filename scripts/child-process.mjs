// Bound tool invocations so a hung package manager or compiler cannot hold a CI job open.
import { execFileSync, execSync } from 'node:child_process';

/** CI requires tools that developers can omit locally. */
export function inCi(env = process.env) {
  return !['', '0', 'false'].includes(env.CI ?? '');
}

/** pnpm sets npm_execpath to either a native executable or a JavaScript entry point. */
export function pnpmCommand() {
  const entry = process.env.npm_execpath;
  if (!entry) throw new Error('No npm_execpath. Run this command with pnpm.');
  return /\.[cm]?js$/i.test(entry) ? [process.execPath, entry] : [entry];
}

/** Default timeout for a packaging command. A caller can override it. */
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
    error.command = command;
    if (error?.code === 'ETIMEDOUT') {
      error.timeoutMs = options.timeout;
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

const TAIL_SIZE = 2_000;

function outputTail(value) {
  if (!value?.length) return '';
  const text = Buffer.isBuffer(value)
    ? value.subarray(-TAIL_SIZE).toString('utf8')
    : value.slice(-TAIL_SIZE);
  return `${value.length > TAIL_SIZE ? '…\n' : ''}${text.trimEnd()}`;
}

function exitReason({ command, code, status, signal, timeoutMs }) {
  if (code === 'ETIMEDOUT') return `${command} did not finish within ${timeoutMs / 1000} s`;
  if (typeof status === 'number') return `${command} exited with ${status}`;
  if (signal) return `${command} stopped by ${signal}${code ? ` (${code})` : ''}`;
  return `${command} could not run (${code ?? 'unknown error'})`;
}

/** Give the exit reason first. Node's error message can repeat an unbounded stderr. */
export function formatChildFailure(error) {
  const reason = error?.command ? exitReason(error) : String(error?.message ?? error);
  return [reason, outputTail(error?.stdout), outputTail(error?.stderr)].filter(Boolean).join('\n');
}
