import { Buffer } from 'node:buffer';
import type * as fsPromises from 'node:fs/promises';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import type { RunResult } from '../src/index.js';
import { runEval } from '../src/index.js';
import { jsonlFile, readRuns } from '../src/node/index.js';
import { scriptedEval, tempDir } from './helpers.js';

const state = vi.hoisted(() => ({ chunks: [] as Buffer[], calls: 0, closed: 0, fail: false }));
vi.mock('node:fs/promises', async (original) => ({
  ...(await original<typeof fsPromises>()),
  open: async () => ({
    async write(value: string | Uint8Array, offset = 0, length?: number) {
      if (state.fail && state.calls > 0) throw new Error('disk full after partial write');
      const buffer =
        typeof value === 'string'
          ? Buffer.from(value)
          : Buffer.from(value.buffer, value.byteOffset, value.byteLength);
      const remaining = length ?? buffer.length;
      const bytesWritten = state.calls++ === 0 ? buffer.indexOf(Buffer.from('💫')) + 1 : remaining;
      state.chunks.push(Buffer.from(buffer.subarray(offset, offset + bytesWritten)));
      return { bytesWritten, buffer: value };
    },
    async close() {
      state.closed++;
    },
  }),
}));

it.each([false, true])('handles a UTF-8 short write with later failure %s', async (fail) => {
  Object.assign(state, { chunks: [], calls: 0, closed: 0, fail });
  const result = await runEval(
    { ...scriptedEval({ a: ['pass'] }), name: '💫 run' },
    { reporters: [jsonlFile({ path: 'unused.jsonl' })] },
  );
  expect(state.closed).toBe(1);
  if (fail) {
    expect(result.reporterErrors).toHaveLength(1);
    expect(state.calls).toBe(1);
  } else {
    expect(result.reporterErrors).toEqual([]);
    const path = join(await tempDir(), 'run.jsonl');
    await writeFile(path, Buffer.concat(state.chunks));
    for await (const read of readRuns([path])) {
      expect(read.problems).toEqual([]);
      expect(read.runs).toHaveLength(1);
    }
  }
});

it('writes JSONL without a global Buffer', async () => {
  Object.assign(state, { chunks: [], calls: 0, closed: 0, fail: false });
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'Buffer');
  Reflect.deleteProperty(globalThis, 'Buffer');
  let result: RunResult;
  try {
    result = await runEval(
      { ...scriptedEval({ a: ['pass'] }), name: '💫 without Node globals' },
      { reporters: [jsonlFile({ path: 'unused.jsonl' })] },
    );
  } finally {
    if (descriptor !== undefined) Object.defineProperty(globalThis, 'Buffer', descriptor);
  }
  expect(result.reporterErrors).toEqual([]);
  expect(state.closed).toBe(1);
  expect(Buffer.concat(state.chunks).toString('utf8')).toContain('"type":"RunCompleted"');
});
