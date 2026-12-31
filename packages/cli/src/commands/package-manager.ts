import { spawnSync } from 'node:child_process';
import type { PackageManager } from './init/options.js';

export function runManager(pm: PackageManager, args: readonly string[], cwd: string) {
  if (process.platform !== 'win32') return spawnSync(pm, args, { cwd, stdio: 'inherit' });

  const unsafe = /["\r\n\0]/;
  if (unsafe.test(cwd) || args.some((arg) => unsafe.test(arg)))
    throw new Error(
      'Windows package manager arguments and paths cannot contain a double quote, CR, LF or NUL',
    );

  const quoted = args.map((arg) => `"${arg}"`).join(' ');
  // cmd expands the variable once without expanding percent signs inside its value.
  const hasPercent = quoted.includes('%');
  return spawnSync(
    process.env['ComSpec'] ?? 'cmd.exe',
    ['/d', '/v:off', '/s', '/c', `"${pm} ${hasPercent ? '%EVALMANY_PM_ARGS%' : quoted}"`],
    {
      cwd,
      stdio: 'inherit',
      windowsVerbatimArguments: true,
      env: hasPercent ? { ...process.env, EVALMANY_PM_ARGS: quoted } : undefined,
    },
  );
}
