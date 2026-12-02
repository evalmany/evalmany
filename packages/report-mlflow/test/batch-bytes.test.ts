import { readFileSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import { batches, type Entry, EntryCursor, MlflowApi } from '../src/client.js';
import { fakeMlflow } from './fake-mlflow.js';

const fixtures = JSON.parse(
  readFileSync(new URL('../../../spec/fixtures/mlflow-batch-bytes.json', import.meta.url), 'utf8'),
) as { name: string; text: string; repeat: number; tags: number; params: number }[];
const encoder = new TextEncoder();

it.each(fixtures)('delivers all fields within encoded byte limits: $name', async (row) => {
  const server = fakeMlflow({
    experiments: [{ id: '1', name: 'bytes' }],
    truncateLongValues: false,
  });
  const sizes: number[] = [];
  const api = new MlflowApi(
    'http://mlflow.test',
    undefined,
    () => async (url, init) => {
      if (url.endsWith('/runs/log-batch')) sizes.push(encoder.encode(init.body).length);
      return server.fetch(url, init);
    },
    1000,
  );
  const { id: runId } = await api.createRun({
    experimentId: '1',
    name: 'bytes',
    startTime: 0,
    tags: new EntryCursor([]),
  });
  const tags = Array.from({ length: row.tags }, (_, i) => ({
    key: `tag${i}`,
    value: row.text.repeat(row.repeat),
  }));
  const params = Array.from({ length: row.params }, (_, i) => ({
    key: `param${i}`,
    value: row.text.repeat(Math.min(row.repeat, 6000)),
  }));
  for (const body of batches(
    { tags: new EntryCursor(tags), params: new EntryCursor(params) },
    runId,
  )) {
    await api.logBatch(body);
  }
  expect(sizes.length).toBeGreaterThan(1);
  expect(sizes.every((size) => size <= 1_000_000)).toBe(true);
  const run = server.runs[0];
  expect(run).toBeDefined();
  expect([...(run?.tags ?? [])]).toEqual(tags.map(({ key, value }) => [key, value]));
  expect([...(run?.params ?? [])]).toEqual(params.map(({ key, value }) => [key, value]));
});

it('counts bounded work instead of moving each remaining metric suffix', () => {
  const metrics = Array.from({ length: 8000 }, (_, i) => ({
    key: `m${i}`,
    value: i,
    timestamp: 0,
    step: 0,
  }));
  let moved = 0;
  const original = Array.prototype.splice;
  const spy = vi.spyOn(Array.prototype, 'splice').mockImplementation(function (
    this: unknown[],
    start: number,
    count?: number,
    ...items: unknown[]
  ) {
    if (start === 0 && typeof this[0] === 'object' && this[0] !== null && 'timestamp' in this[0]) {
      moved += Math.max(0, this.length - (count ?? 0));
    }
    return original.call(this, start, count ?? 0, ...items);
  });
  try {
    Array.from(batches({ metrics: new EntryCursor(metrics) }, 'run-id'));
  } finally {
    spy.mockRestore();
  }
  expect(moved).toBeLessThanOrEqual(metrics.length);
});

it('fits exactly 1 MB including the run id and splits the next byte', async () => {
  const server = fakeMlflow({ experiments: [{ id: '1', name: 'bytes' }] });
  const sizes: number[] = [];
  const api = new MlflowApi(
    'http://mlflow.test',
    undefined,
    () => async (url, init) => {
      if (url.endsWith('/runs/log-batch')) sizes.push(encoder.encode(init.body).length);
      return server.fetch(url, init);
    },
    1000,
  );
  const { id: runId } = await api.createRun({
    experimentId: '1',
    name: 'bytes',
    startTime: 0,
    tags: new EntryCursor([]),
  });
  const tags: Entry[] = Array.from({ length: 62 }, (_, i) => ({
    key: `t${i}`,
    value: '"'.repeat(8000),
  }));
  const boundary = { key: 'boundary', value: '' };
  tags.push(boundary);
  const room = 1_000_000 - encoder.encode(JSON.stringify({ run_id: runId, tags })).length;
  expect(room).toBeGreaterThan(0);
  expect(room).toBeLessThanOrEqual(8000);
  boundary.value = 'x'.repeat(room);
  tags.push({ key: 'next', value: 'x' });
  for (const body of batches({ tags: new EntryCursor(tags) }, runId)) {
    await api.logBatch(body);
  }
  expect(sizes).toEqual([
    1_000_000,
    encoder.encode(JSON.stringify({ run_id: runId, tags: tags.slice(63) })).length,
  ]);
  expect(server.runs[0]?.tags.size).toBe(tags.length);
});

it('includes UTF-8 run-id bytes and refuses an entry that cannot fit', () => {
  const runId = '漢'.repeat(100);
  const tags = [{ key: 'large', value: '"'.repeat(500_000) }];
  expect(() => Array.from(batches({ tags: new EntryCursor(tags) }, runId))).toThrow(
    /log-batch entry requires \d+ bytes, limit is 1000000; shorten its value or run_id/,
  );
});
