import { expect, it } from 'vitest';
import { batches, EntryCursor, MlflowApi } from '../src/client.js';
import { fakeMlflow } from './fake-mlflow.js';
import { host, onlyRun } from './helpers.js';

it('serializes each metric once before sending its request body', async () => {
  const server = fakeMlflow({ experiments: [{ id: '7', name: 'once' }] });
  const api = new MlflowApi(host, undefined, () => server.fetch, 1000);
  const { id: runId } = await api.createRun({
    experimentId: '7',
    name: 'once',
    startTime: 0,
    tags: new EntryCursor([]),
  });
  const counts = Array<number>(2500).fill(0);
  const metrics = counts.map((_, i) => ({
    key: `metric${i}`,
    value: i,
    timestamp: 0,
    step: 0,
    toJSON() {
      counts[i] = (counts[i] ?? 0) + 1;
      return { key: this.key, value: this.value, timestamp: this.timestamp, step: this.step };
    },
  }));
  for (const body of batches({ metrics: new EntryCursor(metrics) }, runId)) {
    await api.logBatch(body);
  }
  expect(new Set(counts)).toEqual(new Set([1]));
  expect(onlyRun(server).metrics).toHaveLength(2500);
});

it('serializes tags once across creation overflow and log-batch boundaries', async () => {
  const server = fakeMlflow({
    experiments: [{ id: '7', name: 'once' }],
    truncateLongValues: false,
  });
  const api = new MlflowApi(host, undefined, () => server.fetch, 1000);
  const counts = Array<number>(150).fill(0);
  const tags = counts.map((_, i) => ({
    key: `tag${i}`,
    value: '"'.repeat(8000),
    toJSON() {
      counts[i] = (counts[i] ?? 0) + 1;
      return { key: this.key, value: this.value };
    },
  }));
  const cursor = new EntryCursor(tags);
  const { id: runId } = await api.createRun({
    experimentId: '7',
    name: 'once',
    startTime: 0,
    tags: cursor,
  });
  for (const body of batches({ tags: cursor }, runId)) {
    await api.logBatch(body);
  }
  expect(new Set(counts)).toEqual(new Set([1]));
  expect(onlyRun(server).tags.size).toBe(150);
});
