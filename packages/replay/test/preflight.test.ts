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

it('buffers a streamed Request without consuming the body forwarded to upstream', async () => {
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
    expect(input).toBe(source);
    expect(await source.text()).toBe('firstsecond');
    return Response.json('reply');
  }, cassette);
  await fetch(source);
  expect(cassette[0]?.request.text).toBe('firstsecond');
  const replayed = await replayFetch(cassette)(url, { method: 'POST', body: 'firstsecond' });
  expect(await replayed.json()).toBe('reply');
});

it('honors an effective non-multipart override on a Request body', async () => {
  const cassette: Cassette = [];
  const source = new Request(url, {
    method: 'POST',
    headers: { 'content-type': 'multipart/form-data' },
    body: 'text',
  });
  await recordingFetch(async () => Response.json('reply'), cassette)(source, {
    headers: { 'content-type': 'text/plain' },
  });
  expect(cassette[0]?.request.text).toBe('text');
});

it('aborts a pending Request clone read before upstream, even if the source stalls', async () => {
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
