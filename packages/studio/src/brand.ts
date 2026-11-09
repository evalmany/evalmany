// A WeakSet leaves the user's definition unchanged, including when it is frozen.
const definitions = new WeakSet<object>();

export function markStudio(definition: object): void {
  definitions.add(definition);
}

export function isStudio(value: unknown): boolean {
  return typeof value === 'object' && value !== null && definitions.has(value);
}
