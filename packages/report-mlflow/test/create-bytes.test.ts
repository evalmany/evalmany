import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { EntryCursor, MlflowApi } from '../src/client.js';
import { mlflowReporter } from '../src/index.js';
import { fakeMlflow } from './fake-mlflow.js';
import { host, onlyRun, runWith } from './helpers.js';

const rows = JSON.parse(
  readFileSync(new URL('../../../spec/fixtures/mlflow-batch-bytes.json', import.meta.url), 'utf8'),
) as { name: string; text: string; repeat: number }[];

it.each(rows)('keeps creation and delivery under 1 MB without losing tags: $name', async (row) => {
  const server = fakeMlflow({
    experiments: [{ id: '7', name: 'bytes' }],
    truncateLongValues: false,
  });
  const sizes: { path: string; bytes: number }[] = [];
  const reporter = mlflowReporter({
    host,
    experimentId: '7',
    fetch: async (url, init) => {
      sizes.push({
        path: new URL(url).pathname,
        bytes: new TextEncoder().encode(init.body).length,
      });
      return server.fetch(url, init);
    },
  });
  const labels = Object.fromEntries(
    Array.from({ length: 100 }, (_, i) => [`label${i}`, row.text.repeat(row.repeat)]),
  );
  const { result } = await runWith(reporter, undefined, { labels });
  expect(result.reporterErrors).toEqual([]);
  expect(sizes.find(({ path }) => path.endsWith('/runs/create'))?.bytes).toBeLessThanOrEqual(
    1_000_000,
  );
  expect(sizes.every(({ bytes }) => bytes <= 1_000_000)).toBe(true);
  const run = onlyRun(server);
  for (const [name, value] of Object.entries(labels))
    expect(run.tags.get(`trialkit.label.${name}`)).toBe(value);
  expect(run.status).toBe('FINISHED');
});

it('refuses an oversized creation envelope before transport access', async () => {
  const server = fakeMlflow({ experiments: [{ id: '7', name: 'bytes' }] });
  const api = new MlflowApi(host, undefined, () => server.fetch, 1000);
  await expect(
    api.createRun({
      experimentId: '7',
      name: '"'.repeat(500_000),
      startTime: 0,
      tags: new EntryCursor([]),
    }),
  ).rejects.toThrow(/runs\/create.*1000000.*shorten/);
  expect(server.calls).toEqual([]);
});

it('refuses an oversized initial tag after the creation prefix before any run request', async () => {
  const server = fakeMlflow({ experiments: [{ id: '7', name: 'bytes' }] });
  const reporter = mlflowReporter({ host, experimentId: '7', fetch: server.fetch });
  const row = rows[0];
  if (row === undefined) throw new Error('missing quoted value fixture');
  const labels = Object.fromEntries(
    Array.from({ length: 101 }, (_, i) => [
      `label${i}`,
      i === 100 ? row.text.repeat(500_001) : 'short',
    ]),
  );
  const { result } = await runWith(reporter, undefined, { labels });
  expect(result.reporterErrors[0]?.message).toMatch(/log-batch entry.*1000000/);
  expect(server.calls.map(({ path }) => path)).toEqual([]);
});
