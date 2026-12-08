import { readFileSync } from 'node:fs';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { isInfrastructureError } from '@trialkit/core';
import { expect, it, vi } from 'vitest';
import { type Cassette, recordingFetch, replayFetch } from '../src/index.js';
import { readCassette, writeCassette } from '../src/node/index.js';
import { tempFolder } from './helpers.js';

const fixture = JSON.parse(
  readFileSync(
    new URL('../../../spec/fixtures/replay/capture-failure.json', import.meta.url),
    'utf8',
  ),
) as {
  limitBytes: number;
  cases: {
    name: string;
    media: string;
    hexChunks: string[];
    failure: string | null;
    skipped?: true;
  }[];
};
vi.mock(import('../src/limits.js'), async (original) => ({
  ...(await original()),
  get MAX_STREAM_BYTES() {
    return fixture.limitBytes;
  },
}));

it.each(fixture.cases)('keeps $name failure outside the HTTP exchange', async (row) => {
  const chunks = row.hexChunks.map((hex) => new Uint8Array(Buffer.from(hex, 'hex')));
  const cassette: Cassette = [];
  const saveFailure = new Error('full disk');
  const save = vi.fn(() => {
    if (row.name === 'save-failure') throw saveFailure;
  });
  const upstream = vi.fn(
    async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            for (const chunk of chunks) controller.enqueue(chunk);
            controller.close();
          },
        }),
        { status: 202, headers: { 'content-type': row.media, 'x-live': 'retained' } },
      ),
  );
  const record = recordingFetch(upstream, cassette, { save });
  const response = await record('https://model.test/');
  expect(response.status).toBe(202);
  expect(response.headers.get('x-live')).toBe('retained');
  expect(Buffer.from(await response.arrayBuffer()).toString('hex')).toBe(row.hexChunks.join(''));
  // Let the completed capture report its failure while the recorder is still open.
  await nextTurn();
  const saved = !row.skipped && (row.failure === null || row.name === 'save-failure');
  expect(save).toHaveBeenCalledTimes(saved ? 1 : 0);
  if (row.skipped) {
    // An empty reply is not a capture failure: nothing is recorded and the next request is served.
    expect(await (await record('https://model.test/later')).text()).toBe('');
    await record.close();
    expect(cassette).toEqual([]);
  } else if (row.failure === null) {
    await record.close();
    expect(cassette[0]?.responses).toEqual([{ status: 202, body: { ok: 1 } }]);
  } else {
    const settled = await record('https://model.test/later').catch((error: unknown) => error);
    expect(isInfrastructureError(settled)).toBe(true);
    expect(settled).toHaveProperty('message', expect.stringContaining(row.failure));
    expect(settled).not.toHaveProperty('cause');
    if (row.name === 'save-failure') {
      expect(settled).toHaveProperty('message', expect.stringContaining('Error: full disk'));
    }
    await expect(record.close()).rejects.toBe(settled);
    if (row.name !== 'save-failure') expect(cassette).toEqual([]);
  }
  expect(upstream).toHaveBeenCalledTimes(row.skipped ? 2 : 1);
});

it('preserves request cancellation after a capture failure stops reading', async () => {
  const cancel = new AbortController();
  const reason = new Error('request cancelled');
  const record = recordingFetch(
    async (_, init) =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array(fixture.limitBytes + 1));
            init?.signal?.addEventListener('abort', () => controller.error(reason), { once: true });
          },
        }),
        { headers: { 'content-type': 'text/event-stream' } },
      ),
    [],
  );
  const response = await record('https://model.test/', { signal: cancel.signal });
  const reader = response.body?.getReader();
  if (reader === undefined) throw new Error('missing live body');
  expect((await reader.read()).value).toHaveLength(fixture.limitBytes + 1);
  await expect(record.close()).rejects.toThrow(/decoded-response cap/);
  const pending = reader.read();
  cancel.abort(reason);
  await expect(pending).rejects.toBe(reason);
});

it('returns the original response when it cannot be cloned for capture', async () => {
  const response = new Response('data: ok', { headers: { 'content-type': 'text/event-stream' } });
  const reader = response.body?.getReader();
  if (reader === undefined) throw new Error('missing live body');
  const rows: Cassette = [];
  const record = recordingFetch(async () => response, rows);
  try {
    expect(await record('https://model.test/')).toBe(response);
    expect(new TextDecoder().decode((await reader.read()).value)).toBe('data: ok');
    await expect(record.close()).rejects.toThrow(/cannot clone response for capture.*TypeError/);
    expect(rows).toEqual([]);
  } finally {
    reader.releaseLock();
  }
});

it.each(['default', 'bytes'] as const)(
  'never saves a different answer when live %s chunks transfer to a byte stream',
  async (kind) => {
    const path = `${tempFolder('replay-transfer-')}/cassette.json`;
    const url = 'https://model.test/';
    const release = Promise.withResolvers<void>();
    const first = Promise.withResolvers<void>();
    const start = async (
      source: ReadableStreamDefaultController<Uint8Array> | ReadableByteStreamController,
    ) => {
      source.enqueue(new Uint8Array([49]));
      await release.promise;
      source.enqueue(new Uint8Array([50]));
      source.close();
    };
    const stream =
      kind === 'bytes'
        ? new ReadableStream({ type: 'bytes', start })
        : new ReadableStream<Uint8Array>({ start });
    const upstreamResponse = new Response(stream, {
      headers: { 'content-type': 'application/json' },
    });
    const upstream = vi.fn<typeof fetch>(async () => upstreamResponse);
    const rows: Cassette = [];
    const save = vi.fn((cassette: Cassette) => writeCassette(path, cassette));
    const record = recordingFetch(upstream, rows, { save });
    const live = await record(url);
    expect(live).toBe(upstreamResponse);
    const reader = live.body?.getReader();
    if (reader === undefined) throw new Error('missing upstream body');
    await nextTurn();
    const bridge = new ReadableStream({
      type: 'bytes',
      async start(output) {
        const head = await reader.read();
        if (head.done) throw new Error('missing first chunk');
        output.enqueue(head.value);
        const pending = reader.read();
        first.resolve();
        const tail = await pending;
        if (tail.done) throw new Error('missing second chunk');
        output.enqueue(tail.value); // Native enqueue transfers the backing buffer.
        expect(await reader.read()).toMatchObject({ done: true });
        output.close();
      },
    });
    await first.promise;
    release.resolve();
    expect(await new Response(bridge).json()).toBe(12);
    await nextTurn();
    const failure = await record.close().then(
      () => undefined,
      (cause: unknown) => cause,
    );
    if (kind === 'default' && failure !== undefined) {
      expect(isInfrastructureError(failure)).toBe(true);
      expect(failure).toHaveProperty('message', expect.stringMatching(/cannot capture response/));
      expect(save).not.toHaveBeenCalled();
      expect(rows).toEqual([]);
      await expect(record(url)).rejects.toBe(failure);
      expect(upstream).toHaveBeenCalledOnce();
    } else {
      expect(failure).toBeUndefined();
      expect(save).toHaveBeenCalledOnce();
      expect(await (await replayFetch(readCassette(path))(url)).json()).toBe(12);
    }
  },
);

it.each(['application/json', 'text/event-stream'])(
  'reports a %s save failure despite a later request abort',
  async (media) => {
    const abort = new AbortController();
    const saving = Promise.withResolvers<void>();
    const save = Promise.withResolvers<void>();
    const failure = new TypeError(`disk failed after deadline: ${'x'.repeat(4096)}`, {
      cause: new Uint8Array(4096),
    });
    const url = `data:${media},123`;
    const upstream = vi.fn<typeof fetch>((_, init) => fetch(url, init));
    const record = recordingFetch(upstream, [], {
      save: () => {
        saving.resolve();
        return save.promise;
      },
    });
    const live = record('https://model.test/', { signal: abort.signal });
    await saving.promise;
    const closed = record.close().catch((error: unknown) => error);
    try {
      const response = await live;
      expect(response.url).toBe(url);
      expect(response.bodyUsed).toBe(false);
      expect(await response.text()).toBe('123');
      abort.abort(new Error('SDK deadline during save'));
      expect(upstream).toHaveBeenCalledOnce();
    } finally {
      save.reject(failure);
      await closed;
    }
    const held = await closed;
    expect(held).toHaveProperty('message', expect.stringContaining('TypeError: disk failed'));
    expect(held).not.toHaveProperty('cause');
    expect(String(held).length).toBeLessThan(512);
  },
);

it.each(['application/json', 'text/event-stream'])(
  'delivers %s and reaches EOF without waiting for persistence',
  async (media) => {
    const saving = Promise.withResolvers<void>();
    const save = Promise.withResolvers<void>();
    const record = recordingFetch(
      async () => new Response('123', { headers: { 'content-type': media } }),
      [],
      {
        save: () => {
          saving.resolve();
          return save.promise;
        },
      },
    );
    const reply = record('https://model.test/').then((response) => response.text());
    await saving.promise;
    try {
      expect(await Promise.race([reply, nextTurn()])).toBe('123');
    } finally {
      save.resolve();
      await record.close();
      await reply;
    }
  },
);

it('still propagates abort while reading JSON before save', async () => {
  const cancel = new AbortController();
  const reading = Promise.withResolvers<void>();
  const reason = new Error('request cancelled before EOF');
  const save = vi.fn();
  const record = recordingFetch(
    async (_, init) =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            init?.signal?.addEventListener('abort', () => controller.error(reason), { once: true });
          },
          pull() {
            reading.resolve();
          },
        }),
        { headers: { 'content-type': 'application/json' } },
      ),
    [],
    { save },
  );
  const live = await record('https://model.test/', { signal: cancel.signal });
  const rejected = expect(live.text()).rejects.toBe(reason);
  await reading.promise;
  cancel.abort(reason);
  await rejected;
  await record.close();
  expect(save).not.toHaveBeenCalled();
});

it.each(['application/json', 'text/event-stream'])(
  'discards an aborted %s capture even when upstream ignores the Request signal',
  async (media) => {
    const abort = new AbortController();
    const stream = Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>();
    const rows: Cassette = [];
    const save = vi.fn();
    const encoder = new TextEncoder();
    const record = recordingFetch(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(encoder.encode('['));
              stream.resolve(controller);
            },
          }),
          { headers: { 'content-type': media } },
        ),
      rows,
      { save },
    );
    const response = await record(new Request('https://model.test/', { signal: abort.signal }));
    const reader = response.body?.getReader();
    if (!reader) throw new Error('missing live body');
    expect(new TextDecoder().decode((await reader.read()).value)).toBe('[');
    abort.abort(new Error('aborted before the final chunk'));
    const upstreamController = await stream.promise;
    upstreamController.enqueue(encoder.encode('1]'));
    upstreamController.close();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe('1]');
    expect((await reader.read()).done).toBe(true);
    await record.close();
    expect(rows).toEqual([]);
    expect(save).not.toHaveBeenCalled();
  },
);
