const collator = new Intl.Collator('en', { numeric: true });

/** What the reports write for a label or a value that is missing. */
export const MISSING = '-';

/** What the reports write between the values of a series name: `gpt-5.2 · low`. */
export const SEPARATOR = ' · ';

/** Orders names for display: `case-2` before `case-10`. */
export function compareNames(a: string, b: string): number {
  return collator.compare(a, b);
}

/** Orders runs by start time, oldest first. Two runs that started at the same time order by id. */
export function byStartTime(
  a: { time: string; runId: string },
  b: { time: string; runId: string },
): number {
  return Date.parse(a.time) - Date.parse(b.time) || compareNames(a.runId, b.runId);
}

/** The value of a label, or undefined. Never reads inherited properties such as `constructor`. */
export function label(labels: Record<string, string>, name: string): string | undefined {
  return Object.hasOwn(labels, name) ? labels[name] : undefined;
}

export function sum<T>(items: readonly T[], value: (item: T) => number): number {
  return items.reduce((total, item) => total + value(item), 0);
}
