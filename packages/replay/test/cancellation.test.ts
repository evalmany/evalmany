import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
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

it.each(['replay', 'auto'] as const)('rejects invalid signals before %s dispatch', async (mode) => {
  let upstreamCalls = 0;
  const auto = recordingFetch(
    async () => {
      upstreamCalls++;
      return Response.json('unexpected upstream call');
    },
    seeded(),
    { mode: 'auto' },
  );
  const fetch = mode === 'auto' ? auto : replayFetch(seeded());
  const query = { method: 'POST', body: 'one' };
  for (const value of [new EventTarget(), new AbortController(), false]) {
    const signal = value as unknown as AbortSignal;
    await expect(globalThis.fetch('data:text/plain,ok', { signal })).rejects.toHaveProperty(
      'name',
      'TypeError',
    );
    await expect(fetch(url, { ...query, signal })).rejects.toMatchObject({
      name: 'TypeError',
      message: expect.stringMatching(/signal.*AbortSignal/),
    });
  }
  expect(await (await fetch(url, query)).json()).toBe('saved');
  expect(upstreamCalls).toBe(0);
  await auto.close();
});

it.each([false, true])('keeps an auto reply on abort (sealed=%s)', async (sealed) => {
  let calls = 0;
  const record = recordingFetch(
    async () => {
      calls++;
      return Response.json('live');
    },
    seeded(),
    { mode: 'auto' },
  );
  const controller = new AbortController();
  const { signal } = controller;
  signal.addEventListener('abort', (event) => event.stopImmediatePropagation());
  if (sealed) Object.seal(signal);
  const reason = new Error('cancelled');
  const query = { method: 'POST', body: 'one' };
  const pending = record(url, { ...query, signal });
  controller.abort(reason);
  await expect(pending).rejects.toBe(reason);
  expect(await (await record(url, query)).json()).toBe('saved');
  expect(calls).toBe(0);
  await record.close();
});

it('releases completed replay timeout signals and contexts before their deadline', () => {
  const script = `
    import assert from 'node:assert/strict';
    import { AsyncLocalStorage } from 'node:async_hooks';
    import { setImmediate as tick } from 'node:timers/promises';
    import { replayFetch } from '@trialkit/replay';
    const replay = replayFetch([]);
    const storage = new AsyncLocalStorage();
    async function sample(useReplay) {
      const refs = [];
      for (let index = 0; index < 16; index++) {
        const context = { index };
        await storage.run(context, () => {
          const signal = AbortSignal.timeout(60_000);
          refs.push([new WeakRef(signal), new WeakRef(context)]);
          if (useReplay) return replay('https://model.test/', { signal });
        });
      }
      return refs;
    }
    const control = await sample(false);
    const used = await sample(true);
    for (let step = 0; step < 6; step++) {
      await tick();
      globalThis.gc();
    }
    const alive = (refs, index) => refs.filter((pair) => pair[index].deref() !== undefined).length;
    const counts = [0, 1].map((index) => [alive(control, index), alive(used, index)]);
    for (const [baseline, afterReplay] of counts) {
      assert.ok(baseline < 3 && afterReplay <= baseline + 1, JSON.stringify(counts));
    }
  `;
  const child = spawnSync(process.execPath, ['--expose-gc', '--input-type=module', '-e', script], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    encoding: 'utf8',
    timeout: 10_000,
  });
  expect(child.status, `${child.error ?? ''}${child.stderr}`).toBe(0);
});

it.each([false, true])('cancels queued abort promptly (sealed=%s)', async (sealed) => {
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
  controller.signal.addEventListener('abort', (event) => event.stopImmediatePropagation());
  if (sealed) {
    // Node can compose a sealed signal if its native dependent set already exists.
    AbortSignal.any([controller.signal]);
    Object.seal(controller.signal);
    expect(() => AbortSignal.any([controller.signal])).not.toThrow();
  }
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
