import type * as fs from 'node:fs';
import { readFileSync } from 'node:fs';
import type * as fsPromises from 'node:fs/promises';
import { basename, join } from 'node:path';
import { Readable } from 'node:stream';
import { expect, it, vi } from 'vitest';
import { readRuns } from '../src/node/read.js';

const state = vi.hoisted(() => ({ width: 0, opened: 0, history: '' }));
const root = join(process.cwd(), 'wide-review');
vi.mock('node:fs/promises', async (original) => ({
  ...(await original<typeof fsPromises>()),
  stat: async () => ({ isFile: () => false }),
  realpath: async (path: string) => path,
  readdir: async (directory: string) =>
    directory === root
      ? [{ name: 'nested', isDirectory: () => true }]
      : Array.from({ length: state.width }, (_, index) => ({
          name: `${String(state.width - index).padStart(6, '0')}.jsonl`,
          isDirectory: () => false,
          isFile: () => true,
        })),
}));
vi.mock('node:fs', async (original) => ({
  ...(await original<typeof fs>()),
  createReadStream: (path: string) => {
    state.opened++;
    return Readable.from([
      state.history.replaceAll('00000000-0000-4000-8000-000000000001', basename(path)),
    ]);
  },
}));
state.history = readFileSync(
  new URL('../../../spec/fixtures/read-runs/clean.jsonl', import.meta.url),
  'utf8',
);

it.each([64, 256])(
  'appends %s discovered paths individually without spreading a listing into a call',
  async (width) => {
    state.width = width;
    state.opened = 0;
    let appended = 0;
    const push = Array.prototype.push;
    // A mock wrapper itself uses push to record calls, so observe this primitive directly.
    Array.prototype.push = function (this: unknown[], ...items: unknown[]) {
      if (
        items.some(
          (item) => typeof item === 'string' && item.startsWith(root) && item.endsWith('.jsonl'),
        )
      ) {
        if (items.length !== 1)
          throw new Error('a directory listing was spread into a function call');
        appended++;
      }
      return push.apply(this, items);
    };
    const files: string[] = [];
    try {
      // Repeated roots exercise final real-path deduplication without any real history files.
      for await (const file of readRuns([root, root])) {
        expect(file.problems).toEqual([]);
        expect(file.runs).toHaveLength(1);
        files.push(file.file);
      }
      expect(state.opened).toBe(width);
      expect(files).toEqual(files.toSorted());
      // Two input roots plus the consumer's file list each append each path once.
      expect(appended).toBe(width * 3);
    } finally {
      Array.prototype.push = push;
    }
  },
);
