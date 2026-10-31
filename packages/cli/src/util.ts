const collator = new Intl.Collator('en', { numeric: true });

/** Orders names for display: `case-2` before `case-10`. */
export function compareNames(a: string, b: string): number {
  return collator.compare(a, b);
}

/** The value of a label, or undefined. Never reads inherited properties such as `constructor`. */
export function label(labels: Record<string, string>, name: string): string | undefined {
  return Object.hasOwn(labels, name) ? labels[name] : undefined;
}
