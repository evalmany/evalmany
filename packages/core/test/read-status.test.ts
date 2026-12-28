import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { readRuns } from '../src/node/index.js';
import { readSpec, tempDir } from './helpers.js';

const rows = readSpec('fixtures/read-status.json') as {
  name: string;
  text?: string;
  file?: string;
  status: string | null;
  unreadTail?: { line: number; reason: string };
  duplicate?: boolean;
  rejectCompletion?: string;
}[];
it.each(rows)('retains file status: $name', async (row) => {
  const dir = await tempDir();
  const path = join(dir, 'events.jsonl');
  const text =
    row.text ??
    (await readFile(new URL(`../../../spec/fixtures/${row.file}`, import.meta.url), 'utf8'));
  await writeFile(path, text);
  const paths = [path];
  if (row.duplicate) {
    const first = join(dir, 'before.jsonl');
    await writeFile(first, text);
    paths.unshift(first);
  }
  const files = [];
  for await (const file of readRuns(paths, {
    check: (event) => (event.type === 'RunCompleted' ? row.rejectCompletion : undefined),
  }))
    files.push(file);
  const found = files.at(-1);
  if (row.duplicate) expect(found?.runs).toHaveLength(0);
  expect(found && 'status' in found ? found.status : null).toBe(row.status);
  expect(found?.unreadTail).toEqual(row.unreadTail);
});
