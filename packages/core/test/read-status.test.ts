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
}[];
it.each(rows)('retains file status: $name', async (row) => {
  const path = join(await tempDir(), 'events.jsonl');
  await writeFile(
    path,
    row.text ??
      (await readFile(new URL(`../../../spec/fixtures/${row.file}`, import.meta.url), 'utf8')),
  );
  const files = [];
  for await (const file of readRuns([path])) files.push(file);
  const found = files[0];
  expect(found && 'status' in found ? found.status : null).toBe(row.status);
  expect(found?.unreadTail).toEqual(row.unreadTail);
});
