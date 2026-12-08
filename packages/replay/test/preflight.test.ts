import { setImmediate } from 'node:timers/promises';
import { afterEach, expect, it, vi } from 'vitest';
import { type Cassette, recordingFetch, replayFetch } from '../src/index.js';

const url = 'https://model.test/v1';
afterEach(() => vi.useRealTimers());

for (const mode of ['record', 'auto', 'replay'] as const) {
  for (const bytes of [false, true]) {
    it(`${mode} refuses effective multipart headers for explicit bytes=${bytes}`, async () => {
      let calls = 0;
      const cassette: Cassette = [];
      const fetch =
        mode === 'replay'
          ? replayFetch(cassette)
          : recordingFetch(
              async () => {
                calls++;
                return Response.json('reply');
              },
              cassette,
              { mode },
            );
      const body = bytes ? new TextEncoder().encode('multipart text') : 'multipart text';
      await expect(
        fetch(url, { method: 'POST', headers: { 'content-type': 'multipart/form-data' }, body }),
      ).rejects.toThrow(/multipart/);
      const source = new Request(url, { method: 'POST', body: 'original' });
      await expect(
        fetch(source, { headers: { 'content-type': 'multipart/form-data' }, body }),
      ).rejects.toThrow(/multipart/);
      expect(calls).toBe(0);
      expect(cassette).toEqual([]);
    });
  }
}

function streamedRequest(stream: ReadableStream<Uint8Array>, signal?: AbortSignal): Request {
  return new Request(url, { method: 'POST', body: stream, signal, duplex: 'half' } as RequestInit);
}

it('leaves hits, refusals, and a caller-owned Request body unread', async () => {
  const cassette: Cassette = [];
  const source = streamedRequest(
    new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('first'));
        controller.enqueue(new TextEncoder().encode('second'));
        controller.close();
      },
    }),
  );
  const fetch = recordingFetch(async (input) => {
    const upstream = new Request(input);
    expect(await upstream.text()).toBe('firstsecond');
    return Response.json('reply');
  }, cassette);
  await (await fetch(source)).text();
  await fetch.close();
  expect(cassette[0]?.request.text).toBe('firstsecond');
  expect(source.bodyUsed).toBe(false);
  const replayer = recordingFetch(
    async () => {
      throw new Error('unexpected upstream');
    },
    cassette,
    { mode: 'auto' },
  );
  const replayed = await replayer(source);
  expect(await replayed.json()).toBe('reply');
  expect(source.bodyUsed).toBe(false);

  const refused = new Request(url, {
    method: 'POST',
    body: 'not buffered',
    headers: { 'content-type': 'multipart/form-data' },
  });
  await expect(replayer(refused)).rejects.toThrow(/multipart/);
  expect(refused.bodyUsed).toBe(false);
  expect(await refused.text()).toBe('not buffered');
  expect(await source.text()).toBe('firstsecond');
  await replayer.close();
});

it('honors an effective non-multipart override on a Request body', async () => {
  const cassette: Cassette = [];
  const source = new Request(url, {
    method: 'POST',
    headers: { 'content-type': 'multipart/form-data' },
    body: 'text',
  });
  const record = recordingFetch(async () => Response.json('reply'), cassette);
  const response = await record(source, {
    headers: { 'content-type': 'text/plain' },
  });
  await response.text();
  await record.close();
  expect(cassette[0]?.request.text).toBe('text');
});

it('forwards a sealed caller signal with native Fetch', async () => {
  const signal = Object.seal(new AbortController().signal);
  const record = recordingFetch((_input, init) => {
    expect(init?.signal).toBe(signal);
    return globalThis.fetch('data:text/plain,ok', init);
  }, []);
  const response = await record('https://model.test/', { signal });
  expect(await response.text()).toBe('ok');
  await record.close();
});

it.each([false, true])('aborts a stalled clone read (sealed=%s)', async (sealed) => {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const abort = new AbortController();
  const reason = new Error('cancel request preflight');
  let calls = 0;
  let result: unknown;
  const source = streamedRequest(
    new ReadableStream({
      async pull(controller) {
        started.resolve();
        await release.promise;
        controller.close();
      },
    }),
    abort.signal,
  );
  if (sealed) Object.seal(source.signal);
  const pending = recordingFetch(async () => {
    calls++;
    return Response.json('reply');
  }, [])(source).then(
    (value) => {
      result = value;
    },
    (error: unknown) => {
      result = error;
    },
  );
  try {
    await started.promise;
    abort.abort(reason);
    await setImmediate();
    expect(result).toBe(reason);
    expect(calls).toBe(0);
  } finally {
    release.resolve();
    await pending;
    await source.body?.cancel();
  }
});

it.each([false, true])('keeps the seed during preflight abort (sealed=%s)', async (sealed) => {
  const ready = Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>();
  const source = streamedRequest(
    new ReadableStream({ start: (controller) => ready.resolve(controller) }),
  );
  let calls = 0;
  const record = recordingFetch(
    async () => {
      calls++;
      return Response.json('live');
    },
    [
      {
        request: { method: 'POST', url, text: 'one' },
        responses: [{ status: 200, body: 'saved' }],
      },
    ],
    { mode: 'auto' },
  );
  const abort = new AbortController();
  const { signal } = abort;
  signal.addEventListener('abort', (event) => event.stopImmediatePropagation());
  if (sealed) Object.seal(signal);
  const reason = new Error('cancelled');
  const pending = record(source, { signal }).catch((error: unknown) => error);
  const body = await ready.promise;
  try {
    // The caller suppresses the abort event and deliberately keeps the body open.
    await setImmediate();
    abort.abort(reason);
    body.enqueue(new TextEncoder().encode('one'));
    expect(await Promise.race([pending, setImmediate('still waiting')])).toBe(reason);
  } finally {
    body.close();
    expect(await pending).toBe(reason);
    expect(await source.text()).toBe('one');
  }
  expect(await (await record(url, { method: 'POST', body: 'one' })).json()).toBe('saved');
  expect(calls).toBe(0);
  await record.close();
});

it('close cancels a stalled preflight without consuming the caller body', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let calls = 0;
  const source = streamedRequest(
    new ReadableStream({
      async pull(controller) {
        started.resolve();
        await release.promise;
        controller.enqueue(new TextEncoder().encode('caller body'));
        controller.close();
      },
    }),
  );
  const record = recordingFetch(async () => {
    calls++;
    return Response.json('reply');
  }, []);
  const pending = record(source).catch((error: unknown) => error);
  try {
    await started.promise;
    await setImmediate();
    expect(vi.getTimerCount()).toBe(1);
    await record.close();
    expect(await Promise.race([pending, setImmediate('still waiting')])).toHaveProperty(
      'message',
      expect.stringContaining('recorder is closed'),
    );
    expect(source.bodyUsed).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    expect(calls).toBe(0);
  } finally {
    release.resolve();
    await pending;
    expect(await source.text()).toBe('caller body');
  }
});

it('bounds buffered Request bodies before upstream access', async () => {
  let calls = 0;
  const source = streamedRequest(
    new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(16 * 1024 * 1024 + 1));
        controller.close();
      },
    }),
  );
  await expect(
    recordingFetch(async () => {
      calls++;
      return Response.json('reply');
    }, [])(source),
  ).rejects.toThrow(/16 MiB.*Request.*body|Request.*body.*16 MiB/);
  expect(calls).toBe(0);
  await source.body?.cancel();
});

it('bounds a Request body that never completes with a preflight deadline', async () => {
  vi.useFakeTimers();
  const started = Promise.withResolvers<void>();
  const source = streamedRequest(
    new ReadableStream({
      pull() {
        started.resolve();
      },
    }),
  );
  let calls = 0;
  const pending = recordingFetch(async () => {
    calls++;
    return Response.json('reply');
  }, [])(source);
  const rejected = expect(pending).rejects.toThrow(/30 s.*Request.*body|Request.*body.*30 s/);
  await started.promise;
  await vi.advanceTimersByTimeAsync(30_000);
  await rejected;
  expect(calls).toBe(0);
  await source.body?.cancel();
});
