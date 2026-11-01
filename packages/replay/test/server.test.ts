import { afterEach, describe, expect, it } from 'vitest';
import { type Cassette, recordingFetch, replayFetch } from '../src/index.js';
import { type Answer, type LocalServer, startServer } from './helpers.js';

const servers: LocalServer[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

/** A server with a few routes, on this machine. The global `fetch` calls it over HTTP. */
async function apiServer(): Promise<LocalServer> {
  let flaky = 0;
  const server = await startServer((call, n): Answer => {
    const path = new URL(call.url).pathname;
    if (path === '/flaky') {
      // An overloaded server: the first call fails, and the second works.
      return ++flaky === 1
        ? { status: 503, body: '{"error":{"message":"overloaded"}}' }
        : { body: '{"ok":true}' };
    }
    if (path === '/stream') return { type: 'text/event-stream', body: 'data: one\n\n' };
    return { body: JSON.stringify({ n, method: call.method, body: call.body }) };
  });
  servers.push(server);
  return server;
}

describe('against a local HTTP server', () => {
  it('records the calls, replays them when the server is gone, and answers 404 for a request that has no recording', async () => {
    const server = await apiServer();
    const cassette: Cassette = [];
    const send = (fetch: typeof globalThis.fetch, path: string, body?: string) =>
      fetch(`${server.url}${path}`, body === undefined ? undefined : { method: 'POST', body });

    // The recording. The caller sees every response: the 503 and the stream too.
    const recording = recordingFetch(globalThis.fetch, cassette);
    expect((await send(recording, '/flaky', '{}')).status).toBe(503);
    expect(await (await send(recording, '/flaky', '{}')).json()).toEqual({ ok: true });
    const recorded = [
      await (await send(recording, '/answer', '{"q":"a"}')).json(),
      await (await send(recording, '/answer', '{"q":"a"}')).json(),
      await (await send(recording, '/answer', '{"q":"b"}')).json(),
      await (await send(recording, '/models?b=2&a=1')).json(),
    ];
    expect(await (await send(recording, '/stream')).text()).toBe('data: one\n\n');

    // The cassette has the 2xx JSON responses only: not the 503, and not the stream.
    expect(
      cassette.map(({ request, responses }) => [
        `${request.method} ${new URL(request.url).pathname}`,
        responses.length,
      ]),
    ).toEqual([
      ['POST /flaky', 1],
      ['POST /answer', 2],
      ['POST /answer', 1],
      ['GET /models', 1],
    ]);

    // The replay. The server is gone, so only the cassette can answer.
    const callsMade = server.calls.length;
    await server.close();
    await expect(send(globalThis.fetch, '/answer', '{}')).rejects.toThrow();
    const replay = replayFetch(cassette);
    const replayed = [
      await (await send(replay, '/answer', '{ "q": "a" }')).json(),
      await (await send(replay, '/answer', '{"q":"a"}')).json(),
      await (await send(replay, '/answer', '{"q":"b"}')).json(),
      await (await send(replay, '/models?a=1&b=2')).json(),
    ];
    expect(replayed).toEqual(recorded);
    expect(await (await send(replay, '/flaky', '{}')).json()).toEqual({ ok: true });

    // A request that has no recording gets a 404 with a body that says so.
    const missing = await send(replay, '/answer', '{"q":"c"}');
    expect(missing.status).toBe(404);
    const { error } = (await missing.json()) as { error: { message: string } };
    expect(error.message).toContain(`POST ${server.url}/answer with the body {"q":"c"}`);
    expect(server.calls).toHaveLength(callsMade);
  });

  it('sends the call to the server as the caller made it, and gives back the response of the server', async () => {
    const server = await apiServer();
    const recording = recordingFetch(globalThis.fetch, [], { matchHeaders: ['x-tenant'] });

    const response = await recording(`${server.url}/answer?b=2&a=1`, {
      method: 'POST',
      headers: { 'x-tenant': 'one', 'content-type': 'application/json' },
      body: '{ "q" : "a" }',
    });

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/json');
    expect(await response.json()).toEqual({ n: 1, method: 'POST', body: '{ "q" : "a" }' });
    const [call] = server.calls;
    expect(call?.url).toBe(`${server.url}/answer?b=2&a=1`);
    expect(call?.headers['x-tenant']).toBe('one');
  });
});
