import { expect, it } from 'vitest';
import { type Cassette, recordingFetch, replayFetch } from '../src/index.js';

const url = 'https://model.test/';
function seeded(): Cassette {
  return [
    { request: { method: 'POST', url, text: 'one' }, responses: [{ status: 200, body: 'saved' }] },
  ];
}

it.each(['replay', 'auto', 'record'] as const)(
  'does not reserve or call upstream after %s preflight aborts',
  async (mode) => {
    let calls = 0;
    const upstream: typeof globalThis.fetch = async () => {
      calls++;
      return Response.json('live');
    };
    const fetch =
      mode === 'replay' ? replayFetch(seeded()) : recordingFetch(upstream, seeded(), { mode });
    const controller = new AbortController();
    const reason = new Error('cancelled');
    const cancelled = fetch(url, { method: 'POST', body: 'one', signal: controller.signal });
    queueMicrotask(() => controller.abort(reason));
    await expect(cancelled).rejects.toBe(reason);
    expect(calls).toBe(0);
    expect(await (await fetch(url, { method: 'POST', body: 'one' })).json()).toBe(
      mode === 'record' ? 'live' : 'saved',
    );
  },
);

it('rejects a cancelled queued slot before its predecessor finishes without consuming a reply', async () => {
  const start = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const body = new ReadableStream<Uint8Array>({
    async start(stream) {
      start.resolve();
      await release.promise;
      stream.enqueue(new TextEncoder().encode('other'));
      stream.close();
    },
  });
  const request = new Request(url, { method: 'POST', body, duplex: 'half' } as RequestInit);
  const replay = replayFetch(seeded());
  const first = replay(request);
  await start.promise;
  const controller = new AbortController();
  const reason = new Error('cancelled queue');
  const cancelled = replay(url, { method: 'POST', body: 'one', signal: controller.signal });
  controller.abort(reason);
  try {
    const turn = Promise.withResolvers<string>();
    setImmediate(() => turn.resolve('still pending'));
    const result = await Promise.race([
      cancelled.then(
        () => 'resolved',
        (error: unknown) => error,
      ),
      turn.promise,
    ]);
    expect(result).toBe(reason);
  } finally {
    release.resolve();
    await first;
  }
  expect(await (await replay(url, { method: 'POST', body: 'one' })).json()).toBe('saved');
});

it.each(['replay', 'auto'] as const)(
  'consumes a saved %s reply only when the call can receive it',
  async (mode) => {
    for (let turn = 0; turn < 10; turn++) {
      let calls = 0;
      const upstream: typeof globalThis.fetch = async () => {
        calls++;
        return Response.json('live');
      };
      const fetch =
        mode === 'replay' ? replayFetch(seeded()) : recordingFetch(upstream, seeded(), { mode });
      const controller = new AbortController();
      const reason = new Error(`cancelled at turn ${turn}`);
      const pending = fetch(url, { method: 'POST', body: 'one', signal: controller.signal });
      const aborted = Promise.withResolvers<void>();
      let remaining = turn;
      const abort = () => {
        if (remaining-- > 0) {
          queueMicrotask(abort);
        } else {
          controller.abort(reason);
          aborted.resolve();
        }
      };
      queueMicrotask(abort);
      const outcome = await pending.then(
        (response) => ({ response }),
        (error: unknown) => ({ error }),
      );
      await aborted.promise;
      expect(calls).toBe(0);
      if ('error' in outcome) {
        expect(outcome.error).toBe(reason);
        expect(await (await fetch(url, { method: 'POST', body: 'one' })).json()).toBe('saved');
        expect(calls).toBe(0);
      } else {
        expect(await outcome.response.json()).toBe('saved');
      }
      if (mode === 'replay') {
        expect((await fetch(url, { method: 'POST', body: 'one' })).status).toBe(404);
      }
    }
  },
);
