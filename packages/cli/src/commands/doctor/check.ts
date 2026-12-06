export type Status = 'ok' | 'warn' | 'fail';

/** One line of the doctor report. Every status but `ok` has a one-line fix. */
export interface Check {
  name: string;
  status: Status;
  message: string;
  fix?: string;
}

export const passed = (name: string, message: string): Check => ({
  name,
  status: 'ok',
  message,
});

export const problem = (
  status: 'warn' | 'fail',
  name: string,
  message: string,
  fix: string,
): Check => ({ name, status, message, fix });

/** `1 file`, `2 files`. */
export const count = (n: number, noun: string): string => `${n} ${noun}${n === 1 ? '' : 's'}`;

/** The first few items in one line, and how many more there are. */
export function listed(items: readonly string[], limit = 3): string {
  const rest = items.length - limit;
  return `${items.slice(0, limit).join('; ')}${rest > 0 ? `; and ${rest} more` : ''}`;
}

/** The worst status: `fail`, then `warn`, then `ok`. */
export function worst(checks: readonly Check[]): Status {
  if (checks.some((check) => check.status === 'fail')) return 'fail';
  return checks.some((check) => check.status === 'warn') ? 'warn' : 'ok';
}

/** One line per check, and the fix of each problem on the line below it. */
export function renderChecks(checks: readonly Check[]): string {
  const width = Math.max(...checks.map((check) => check.name.length));
  return checks
    .map(({ status, name, message, fix }) => {
      const line = `${status.padEnd(4)}  ${name.padEnd(width)}  ${message}\n`;
      return fix === undefined ? line : `${line}${' '.repeat(6 + width + 2)}fix: ${fix}\n`;
    })
    .join('');
}
