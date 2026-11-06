// The HTTP interface: routes, refusals, a free port, and a close that releases the port. No model.
import { afterEach, expect, test } from 'vitest';
import dataset from '../evals/notes.json' with { type: 'json' };
import { routeNote } from '../src/route.ts';
import { type RunningServer, startRouter } from '../src/server.ts';

const servers: RunningServer[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

async function serve(): Promise<RunningServer> {
  const server = await startRouter();
  servers.push(server);
  return server;
}

function post(server: RunningServer, note: string) {
  return fetch(`${server.url}/route`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ note }),
  });
}

function postRaw(server: RunningServer, body: string) {
  return fetch(`${server.url}/route`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body,
  });
}

test('routes each note of the dataset and gives each response its own request id', async () => {
  const server = await serve();
  const ids: string[] = [];
  for (const { input } of dataset.cases) {
    const response = await post(server, input);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('application/json');
    expect(await response.json()).toEqual(routeNote(input));
    const id = response.headers.get('x-request-id');
    expect(id).toBeTruthy();
    if (id) ids.push(id);
  }
  expect(new Set(ids).size).toBe(ids.length);
});

test('keeps the note unchanged, including spaces around it', async () => {
  const server = await serve();
  const note = '  I was charged twice for my March invoice.  ';
  const response = await post(server, note);
  expect(await response.json()).toEqual(routeNote(note));
});

test('answers a health check, including one with a query string', async () => {
  const server = await serve();
  const health = await fetch(`${server.url}/health`);
  const queried = await fetch(`${server.url}/health?ready=1`);
  expect(health.status).toBe(200);
  expect(await health.json()).toEqual({ status: 'ok' });
  expect(queried.status).toBe(200);
  expect(await queried.json()).toEqual({ status: 'ok' });
  expect(health.headers.get('x-request-id')).not.toBe(queried.headers.get('x-request-id'));
});

test.each([
  ['not json', 'the body is not JSON'],
  ['[]', 'the body must be {"note":"<text>"}'],
  ['{}', 'the body must be {"note":"<text>"}'],
  ['{"note":42}', 'the body must be {"note":"<text>"}'],
  ['{"note":"   "}', 'the body must be {"note":"<text>"}'],
])('refuses %s with 400', async (body, message) => {
  const server = await serve();
  const response = await postRaw(server, body);
  expect(response.status).toBe(400);
  expect(response.headers.get('x-request-id')).toBeTruthy();
  expect(await response.json()).toEqual({ error: message });
});

test('refuses a body over 64 KiB', async () => {
  const server = await serve();
  const response = await postRaw(server, JSON.stringify({ note: 'a'.repeat(64 * 1024) }));
  expect(response.status).toBe(413);
  expect(await response.json()).toEqual({ error: 'the body is too large' });
});

test('answers an unknown path with 404 and the wrong method with 405', async () => {
  const server = await serve();
  const missing = await fetch(`${server.url}/missing`);
  const wrong = await fetch(`${server.url}/route`);
  expect(missing.status).toBe(404);
  expect(await missing.json()).toEqual({ error: 'not found' });
  expect(wrong.status).toBe(405);
  expect(await wrong.json()).toEqual({ error: 'use POST' });
});

test('listens on a free port, and two services do not share one', async () => {
  const first = await serve();
  const second = await serve();
  expect(first.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
  expect(second.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
  expect(second.url).not.toBe(first.url);
  expect((await fetch(`${first.url}/health`)).status).toBe(200);
  expect((await fetch(`${second.url}/health`)).status).toBe(200);
});

test('answers 502 when the model fails or its reply is not a route', async () => {
  const failed = await startRouter(0, {
    async complete() {
      throw new Error('overloaded');
    },
  });
  servers.push(failed);
  const first = await post(failed, 'I was charged twice for my March invoice.');
  expect(first.status).toBe(502);
  expect(await first.json()).toEqual({ error: 'the model call failed' });

  const unreadable = await startRouter(0, {
    async complete() {
      return 'not json';
    },
  });
  servers.push(unreadable);
  const second = await post(unreadable, 'I was charged twice for my March invoice.');
  expect(second.status).toBe(502);
  expect(await second.json()).toEqual({ error: 'the model reply is not JSON' });
});

test('closes the port, and a second close resolves', async () => {
  const server = await startRouter();
  const { url } = server;
  await server.close();
  await expect(fetch(`${url}/health`)).rejects.toThrow();
  await server.close();
});
