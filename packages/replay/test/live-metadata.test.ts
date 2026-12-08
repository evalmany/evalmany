import { once } from 'node:events';
import { createServer } from 'node:http';
import { expect, it } from 'vitest';
import { type Cassette, recordingFetch, replayFetch } from '../src/index.js';

async function checkMetadata(original: Response, requestUrl: string): Promise<void> {
  const rows: Cassette = [];
  const record = recordingFetch(async () => original, rows);
  const live = await record(requestUrl);
  expect(live === original).toBe(true);
  expect(original.bodyUsed).toBe(false);
  const copy = live.clone();
  const nested = copy.clone();
  for (const response of [live, copy, nested]) {
    expect(response.url).toBe(original.url);
    expect(response.type).toBe(original.type);
    expect(response.redirected).toBe(original.redirected);
  }
  expect(await live.text()).toBe('data: ok\n\n');
  expect(await copy.text()).toBe('data: ok\n\n');
  expect(await nested.text()).toBe('data: ok\n\n');
  await record.close();
  const replay = await replayFetch(rows)(requestUrl);
  expect(replay.url).toBe('');
  expect(replay.redirected).toBe(false);
}

it('retains native data-response metadata on live streams and their clones', async () => {
  const original = await globalThis.fetch('data:text/event-stream,data%3A%20ok%0A%0A');
  expect(original.type).toBe('basic');
  await checkMetadata(original, 'https://model.test/events');
});

it('preserves native abort while the upstream HTTP stream is open', async () => {
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.write('data: open\n\n');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const abort = new AbortController();
  const rows: Cassette = [];
  const recorder = recordingFetch(globalThis.fetch, rows);
  try {
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('missing local port');
    const response = await recorder(`http://127.0.0.1:${address.port}`, { signal: abort.signal });
    const reader = response.body?.getReader();
    if (reader === undefined) throw new Error('missing live body');
    expect((await reader.read()).done).toBe(false);
    abort.abort();
    await expect(reader.read()).rejects.toHaveProperty('name', 'AbortError');
    await recorder.close();
    expect(rows).toEqual([]);
  } finally {
    const closed = Promise.withResolvers<void>();
    server.close((error) => (error ? closed.reject(error) : closed.resolve()));
    server.closeAllConnections();
    await closed.promise;
  }
});

it('retains a native live stream final URL and redirected flag through clones', async () => {
  const server = createServer((request, response) => {
    if (request.url === '/start') {
      response.writeHead(302, { location: '/stream' });
      response.end();
    } else {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.end('data: ok\n\n');
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('missing local port');
    const url = `http://127.0.0.1:${address.port}/start`;
    const original = await globalThis.fetch(url);
    expect(original.redirected).toBe(true);
    expect(original.url).toContain('/stream');
    await checkMetadata(original, url);
  } finally {
    const closed = Promise.withResolvers<void>();
    server.close((error) => (error ? closed.reject(error) : closed.resolve()));
    await closed.promise;
  }
});
