import type { StdioOptions } from 'node:child_process';
import { spawnSync } from 'node:child_process';
import type { PackageManager } from './init/options.js';

export function runManager(
  pm: PackageManager,
  args: readonly string[],
  cwd: string,
  stdio: StdioOptions = 'inherit',
) {
  // Windows package-manager shims need cmd; preserve quoted arguments through its outer quotes.
  const windows = process.platform === 'win32';
  const command = windows ? (process.env['ComSpec'] ?? 'cmd.exe') : pm;
  const argv = windows
    ? ['/d', '/s', '/c', `"${pm} ${args.map((arg) => `"${arg}"`).join(' ')}"`]
    : args;
  return spawnSync(command, argv, { cwd, stdio, windowsVerbatimArguments: windows });
}
