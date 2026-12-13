import { readFileSync } from 'node:fs';

/** The shared fixture `spec/fixtures/redteam/<name>`, parsed. The caller states its shape. */
export function readFixture<T>(name: string): T {
  const file = new URL(`../../../spec/fixtures/redteam/${name}`, import.meta.url);
  return JSON.parse(readFileSync(file, 'utf8')) as T;
}

/** The message of the `TypeError` that the call throws. Fails when the call does not throw. */
export function messageOf(call: () => unknown): string {
  try {
    call();
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    return error.message;
  }
  throw new Error('expected the call to throw');
}
