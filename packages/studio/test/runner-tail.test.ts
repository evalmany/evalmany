import { EventEmitter, getEventListeners } from 'node:events';
import type { EvalmanyEvent } from '@evalmany/core';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { inputHash, selectedDatasetHash } from '../src/case-hash.js';
import { resolveRunOptions } from '../src/child/options.js';
import { runTestFile } from '../src/child/runner.js';

const io = vi.hoisted(() => ({ open: vi.fn(), spawn: vi.fn() }));
vi.mock('node:child_process', () => ({ spawn: io.spawn }));
vi.mock('node:fs/promises', () => ({
  mkdir: async () => undefined,
  open: io.open,
  readFile: async () => 'run\n',
  writeFile: async () => undefined,
}));

const cases = [{ id: 'a', input: 'one' }];
const config = { prompt: 'first 🧪 last' };
const options = resolveRunOptions({}, { test: true });
const base = { schemaVersion: 1, runId: 'run', time: '2026-11-13T00:00:00.000Z' } as const;
const events: EvalmanyEvent[] = [
  {
    ...base,
    type: 'RunStarted',
    evalName: 'recorded',
    dataset: { id: 'recorded', hash: selectedDatasetHash(cases), size: 1 },
    library: { name: 'evalmany', version: '0.1.0' },
    policy: { trials: 1, verdict: 'all', earlyStop: true, errorRetries: 0 },
    labels: options.labels,
    config,
    configHash: inputHash(config),
  },
  {
    ...base,
    type: 'CaseCompleted',
    caseId: 'a',
    outcome: 'pass',
    passes: 1,
    failures: 0,
    errors: 0,
    inputHash: inputHash('one'),
  },
  {
    ...base,
    type: 'RunCompleted',
    summary: {
      cases: { pass: 1, fail: 0, error: 0, skip: 0, xfail: 0, xpass: 0 },
      checks: { pass: 0, fail: 0, error: 0, skip: 0 },
      ok: true,
      durationMs: 1,
      usage: { inputTokens: 0, outputTokens: 0 },
    },
  },
];
const bytes = Buffer.from(`${events.map((event) => JSON.stringify(event)).join('\n')}\n`);

function startTail() {
  const pipe = { pipe: vi.fn() };
  const child = Object.assign(new EventEmitter(), { stdout: pipe, stderr: pipe });
  io.spawn.mockReturnValue(child);
  let contents: Buffer = Buffer.alloc(0);
  const read = vi.fn(async (buffer: Buffer, start: number, length: number, offset: number) => ({
    bytesRead: contents.copy(buffer, start, offset, Math.min(contents.length, offset + length)),
  }));
  const close = vi.fn(async () => undefined);
  io.open.mockImplementation(async () => {
    if (contents.length === 0) throw Object.assign(new Error('not present'), { code: 'ENOENT' });
    return { read, close };
  });
  const emit = vi.fn(async (_event: EvalmanyEvent) => undefined);
  const { signal } = new AbortController();
  const result = runTestFile({
    test: { runner: 'node-test', file: 'unused.test.mjs' },
    studioFile: 'unused.studio.ts',
    request: {
      protocol: 1,
      action: 'run',
      config,
      cases,
      trials: 1,
      dir: 'runs',
      tempDir: 'scratch',
    },
    cases,
    allCases: cases,
    options,
    signal,
    emit,
  });
  function write(data: Buffer): void {
    contents = data;
  }
  return { child, read, close, emit, signal, result, write };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
});

afterEach(() => vi.useRealTimers());

it('reuses one read buffer across idle polls and drains the last complete line on close', async () => {
  const tail = startTail();
  await vi.advanceTimersByTimeAsync(0);
  await vi.advanceTimersToNextTimerAsync();
  expect(io.open).toHaveBeenCalledTimes(2);

  const split = bytes.indexOf(Buffer.from('🧪')) + 2;
  tail.write(bytes.subarray(0, split));
  await vi.advanceTimersToNextTimerAsync();
  expect(tail.emit).not.toHaveBeenCalled();
  const reads = tail.read.mock.calls.length;
  for (let idle = 0; idle < 3; idle++) {
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersToNextTimerAsync();
  }
  expect(tail.read).toHaveBeenCalledTimes(reads + 3);

  const lastLine = bytes.lastIndexOf(10, bytes.length - 2) + 1;
  tail.write(bytes.subarray(0, lastLine));
  await vi.advanceTimersToNextTimerAsync();
  expect(tail.emit.mock.calls.flat()).toEqual(events.slice(0, -1));

  tail.write(bytes);
  tail.child.emit('exit', 0, null);
  await vi.advanceTimersByTimeAsync(0);
  expect(tail.emit).toHaveBeenCalledTimes(events.length - 1);
  expect(vi.getTimerCount()).toBe(2);
  const beforeClose = tail.read.mock.calls.length;
  tail.child.emit('close', 0);
  const timersAfterClose = vi.getTimerCount();
  await expect(tail.result).resolves.toMatchObject({ runId: 'run' });
  expect(tail.read).toHaveBeenCalledTimes(beforeClose + 2);
  expect(new Set(tail.read.mock.calls.map(([buffer]) => buffer)).size).toBe(1);
  expect(timersAfterClose).toBe(1);
  expect(tail.emit.mock.calls.flat()).toEqual(events);
  expect(tail.close).toHaveBeenCalledOnce();
  expect(tail.child.eventNames()).toEqual([]);
  expect(getEventListeners(tail.signal, 'abort')).toEqual([]);
  expect(vi.getTimerCount()).toBe(0);
});

it('wakes on a spawn error without leaving a poll or process listeners behind', async () => {
  const tail = startTail();
  const error = new Error('runner could not start');
  await vi.advanceTimersByTimeAsync(0);
  expect(vi.getTimerCount()).toBe(1);
  tail.child.emit('error', error);
  const timersAfterError = vi.getTimerCount();
  await expect(tail.result).rejects.toBe(error);
  expect(timersAfterError).toBe(0);
  expect(tail.close).not.toHaveBeenCalled();
  expect(tail.child.eventNames()).toEqual([]);
  expect(getEventListeners(tail.signal, 'abort')).toEqual([]);
});

it('does not forward the last event when the runner closes without its final newline', async () => {
  const tail = startTail();
  tail.write(bytes.subarray(0, -1));
  await vi.advanceTimersByTimeAsync(0);
  tail.child.emit('exit', 0, null);
  tail.child.emit('close', 0);
  await expect(tail.result).rejects.toThrow('test runner event file ended without a newline');
  expect(tail.emit.mock.calls.flat()).toEqual(events.slice(0, -1));
  expect(vi.getTimerCount()).toBe(0);
});
