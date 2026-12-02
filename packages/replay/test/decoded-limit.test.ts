import { readFileSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import { type Cassette, recordingFetch } from '../src/index.js';

const fixture = vi.hoisted(() => ({ testLimitBytes: 64 }));
vi.mock('../src/limits.js', () => ({
  MAX_STREAM_BYTES: fixture.testLimitBytes,
  MAX_DRAIN_MS: 30_000,
}));
const cases = JSON.parse(
  readFileSync(
    new URL('../../../spec/fixtures/replay/decoded-limit.json', import.meta.url),
    'utf8',
  ),
) as { testLimitBytes: number; sizes: number[] };

it.each(cases.sizes)('bounds %i decoded bytes from compressed Fetch content', async (size) => {
  expect(fixture.testLimitBytes).toBe(cases.testLimitBytes);
  const body = 'x'.repeat(size);
  const encoded = await new Response(
    new Blob([body]).stream().pipeThrough(new CompressionStream('gzip')),
  ).arrayBuffer();
  expect(encoded.byteLength).toBeLessThan(cases.testLimitBytes);
  const rows: Cassette = [];
  const saves: number[] = [];
  const record = recordingFetch(
    async () =>
      new Response(new Blob([encoded]).stream().pipeThrough(new DecompressionStream('gzip')), {
        headers: { 'content-type': 'text/event-stream', 'content-encoding': 'gzip' },
      }),
    rows,
    {
      save: () => {
        saves.push(1);
      },
    },
  );
  const response = await record('https://model.test/stream');
  expect(await response.text()).toBe(body);
  if (size > cases.testLimitBytes) {
    await expect(record.close()).rejects.toThrow(/decoded-response cap/);
    expect(rows).toEqual([]);
    expect(saves).toEqual([]);
  } else {
    await record.close();
    expect(saves).toEqual([1]);
  }
});
