import { Buffer } from 'node:buffer';
import type * as fsPromises from 'node:fs/promises';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import type { RunResult } from '../src/index.js';
import { runEval } from '../src/index.js';
import { jsonlFile, readRuns } from '../src/node/index.js';
import { memoryReporter, scriptedEval, tempDir } from './helpers.js';

interface Hold {
  type: string;
  entered(): void;
  release: Promise<void>;
}

const state = vi.hoisted(() => ({
  chunks: [] as Buffer[],
  calls: 0,
  closed: 0,
  fail: false,
  firstWrite: undefined as number | undefined,
  closeFails: false,
  hold: undefined as Hold | undefined,
}));

function firstWriteBytes(buffer: Buffer): number {
  return state.firstWrite ?? buffer.indexOf(Buffer.from('💫')) + 1;
}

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
      const hold = state.hold;
      if (offset === 0 && hold && buffer.includes(`"type":"${hold.type}"`)) {
        hold.entered();
        await hold.release;
      }
      const bytesWritten = state.calls++ === 0 ? firstWriteBytes(buffer) : remaining;
      state.chunks.push(Buffer.from(buffer.subarray(offset, offset + bytesWritten)));
      return { bytesWritten, buffer: value };
    },
    async close() {
      state.closed++;
      if (state.closeFails) throw new Error('close failed');
    },
  }),
}));

it.each([false, true])('handles a UTF-8 short write with later failure %s', async (fail) => {
  Object.assign(state, { chunks: [], calls: 0, closed: 0, fail });
  const witness = memoryReporter();
  const result = await runEval(
    { ...scriptedEval({ a: ['pass'] }), name: '💫 run' },
    { reporters: [jsonlFile({ path: 'unused.jsonl' }), witness] },
  );
  expect(state.closed).toBe(1);
  if (fail) {
    expect(result.reporterErrors).toHaveLength(1);
    expect(state.calls).toBe(1);
  } else {
    expect(result.reporterErrors).toEqual([]);
    const bytes = Buffer.concat(state.chunks);
    const expected = witness.events.map((event) => `${JSON.stringify(event)}\n`).join('');
    expect(bytes).toEqual(Buffer.from(expected));
    const path = join(await tempDir(), 'run.jsonl');
    await writeFile(path, bytes);
    for await (const read of readRuns([path])) {
      expect(read.problems).toEqual([]);
      expect(read.runs).toHaveLength(1);
      expect(read.runs[0]?.complete).toBe(true);
    }
  }
});

it('reports a zero-byte write instead of retrying it', async () => {
  Object.assign(state, { chunks: [], calls: 0, closed: 0, fail: false, firstWrite: 0 });
  try {
    const result = await runEval(
      { ...scriptedEval({ a: ['pass'] }), name: '💫 run' },
      { reporters: [jsonlFile({ path: 'unused.jsonl' })] },
    );
    expect(result.reporterErrors.map(({ message }) => message)).toEqual([
      'jsonlFile: write made no progress',
    ]);
    expect(state.calls).toBe(1);
    expect(state.closed).toBe(1);
  } finally {
    state.firstWrite = undefined;
  }
});

it.each([false, true])('keeps the first error when close fails (write fails: %s)', async (fail) => {
  Object.assign(state, { chunks: [], calls: 0, closed: 0, fail, closeFails: true });
  try {
    const result = await runEval(
      { ...scriptedEval({ a: ['pass'] }), name: '💫 run' },
      { reporters: [jsonlFile({ path: 'unused.jsonl' })] },
    );
    expect(result.reporterErrors).toHaveLength(1);
    const message = fail ? 'disk full after partial write' : 'close failed';
    expect(result.reporterErrors[0]?.message).toBe(message);
    expect(state.closed).toBe(1);
  } finally {
    state.closeFails = false;
  }
});

it.each(['RunStarted', 'RunCompleted'])('closes after an already-issued %s write', async (type) => {
  const entered = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  Object.assign(state, {
    chunks: [],
    calls: 0,
    closed: 0,
    fail: false,
    hold: { type, entered: entered.resolve, release: released.promise },
  });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const reporter = jsonlFile({ path: 'unused.jsonl' });
  const definition = () => ({ ...scriptedEval({ a: ['pass'] }), name: '💫 run' });
  try {
    const running = runEval(definition(), { reporters: [reporter] });
    await entered.promise;
    await vi.advanceTimersByTimeAsync(120_000);
    expect((await running).reporterErrors[0]?.message).toMatch(/did not settle/);
    expect(state.closed).toBe(0);
    released.resolve();
    // Drain already-queued promise work without waiting for a second deadline.
    await vi.advanceTimersByTimeAsync(0);
    expect(state.closed).toBe(1);
    const terminalWritten = Buffer.concat(state.chunks).includes('"type":"RunCompleted"');
    expect(terminalWritten).toBe(type === 'RunCompleted');
    if (type === 'RunStarted') expect(state.calls).toBe(1);

    state.hold = undefined;
    expect((await runEval(definition(), { reporters: [reporter] })).reporterErrors).toEqual([]);
    expect(state.closed).toBe(2);
  } finally {
    state.hold = undefined;
    released.resolve();
    vi.useRealTimers();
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
