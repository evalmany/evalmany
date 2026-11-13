import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { contentLines } from '../src/node/read.js';

// Two readers of JSON Lines files that take turns, as two consumers that await between lines do.
// Each reader keeps its own position in its text: a line end pattern that the readers shared held
// the position of the reader that ran last.
const files = ['read-runs/clean.jsonl', 'read-cases/valid.jsonl'].map((path) =>
  fileURLToPath(new URL(`../../../spec/fixtures/${path}`, import.meta.url)),
);

async function linesOf(file: string): Promise<string[]> {
  const lines: string[] = [];
  for await (const { text } of contentLines(file)) lines.push(text);
  return lines;
}

describe('contentLines', () => {
  it('gives each of two readers that take turns the lines of its own file', async () => {
    const [first, second] = files as [string, string];
    const expected = [await linesOf(first), await linesOf(second)];
    expect(expected[0]?.length).toBeGreaterThan(1);
    expect(expected[1]?.length).toBeGreaterThan(1);
    const readers = [contentLines(first), contentLines(second)];
    const got: string[][] = [[], []];
    const done = [false, false];
    while (!(done[0] && done[1])) {
      for (const [index, reader] of readers.entries()) {
        if (done[index]) continue;
        const next = await reader.next();
        if (next.done) done[index] = true;
        else got[index]?.push(next.value.text);
      }
    }
    expect(got).toEqual(expected);
  });
});
