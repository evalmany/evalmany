import { readFileSync } from 'node:fs';
import { setImmediate as nextTurn } from 'node:timers/promises';
import OpenAI from 'openai';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type Cassette, recordingFetch, replayFetch } from '../src/index.js';

const fixture = JSON.parse(
  readFileSync(new URL('../../../spec/fixtures/replay/stream-close.json', import.meta.url), 'utf8'),
) as {
  maxDecodedBytes: number;
  url: string;
  contentType: string;
  chunks: string[];
  closeAfter: number;
};
const encoder = new TextEncoder();

afterEach(() => vi.useRealTimers());

function upstream(): Response {
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of fixture.chunks) controller.enqueue(encoder.encode(chunk));
        controller.close();
      },
    }),
    { headers: { 'content-type': fixture.contentType } },
  );
}

function sdkStream(fetch: typeof globalThis.fetch) {
  const client = new OpenAI({
    apiKey: 'unused',
    baseURL: 'https://model.test/v1',
    fetch,
    maxRetries: 0,
  });
  return client.chat.completions.create({
    model: 'fake',
    messages: [{ role: 'user', content: 'charged twice' }],
    stream: true,
  });
}

async function readSdkStream(fetch: typeof globalThis.fetch): Promise<string> {
  const stream = await sdkStream(fetch);
  let text = '';
  for await (const chunk of stream) text += chunk.choices[0]?.delta.content ?? '';
  return text;
}

const nativeJson: typeof fetch = () => fetch('data:application/json,42');

it('keeps Fetch response headers immutable', async () => {
  const record = recordingFetch(nativeJson, []);
  const response = await record(fixture.url);
  expect(() => response.headers.set('x-probe', 'value')).toThrow(TypeError);
  expect(await response.text()).toBe('42');
  await record.close();
});

it('allows a BYOB reader on a native Fetch reply', async () => {
  const record = recordingFetch(nativeJson, []);
  const response = await record(fixture.url);
  const reader = response.body?.getReader({ mode: 'byob' });
  if (reader === undefined) throw new Error('missing live byte stream');
  expect((await reader.read(new Uint8Array(8))).value).toEqual(encoder.encode('42'));
  expect((await reader.read(new Uint8Array(8))).done).toBe(true);
  await record.close();
});

it('keeps chunks isolated when the caller clones a native Fetch reply', async () => {
  const rows: Cassette = [];
  const record = recordingFetch(nativeJson, rows);
  const response = await record(fixture.url);
  const clone = response.clone();
  const reader = response.body?.getReader();
  if (reader === undefined) throw new Error('missing live body');
  const next = await reader.read();
  if (next.done) throw new Error('missing live chunk');
  next.value[0] = 120;
  expect(await clone.text()).toBe('42');
  expect((await reader.read()).done).toBe(true);
  await record.close();
  expect(rows[0]?.responses).toEqual([{ status: 200, body: 42 }]);
});

it('reports an upstream trailer error through an idle reader.closed', async () => {
  const controllerReady = Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>();
  const record = recordingFetch(
    async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode(fixture.chunks[0] ?? ''));
            controllerReady.resolve(controller);
          },
        }),
        { headers: { 'content-type': fixture.contentType } },
      ),
    [],
  );
  const reader = (await record(fixture.url)).body?.getReader();
  if (reader === undefined) throw new Error('missing live body');
  expect((await reader.read()).done).toBe(false);
  const source = await controllerReady.promise;
  const reason = new Error('upstream trailer failed');
  const closed = reader.closed.catch((error: unknown) => error);
  source.error(reason);
  expect(await Promise.race([closed, nextTurn('pending')])).toBe(reason);
  await expect(record.close()).rejects.toThrow('upstream trailer failed');
});

it('releases a pending native body cancel at close', async () => {
  const controllerReady = Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>();
  const cancel = vi.fn();
  const record = recordingFetch(
    async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode(fixture.chunks[0] ?? ''));
            controllerReady.resolve(controller);
          },
          cancel,
        }),
        { headers: { 'content-type': fixture.contentType } },
      ),
    [],
  );
  const reader = (await record(fixture.url)).body?.getReader();
  if (reader === undefined) throw new Error('missing live body');
  expect((await reader.read()).done).toBe(false);
  const cancelled = reader.cancel().then(() => 'cancelled');
  const before = await Promise.race([cancelled, nextTurn('pending')]);
  const closed = record.close().catch((error: unknown) => error);
  try {
    expect(before).toBe('pending');
    expect(await Promise.race([closed, nextTurn()])).toHaveProperty(
      'message',
      expect.stringContaining('response not fully read before close'),
    );
    expect(await Promise.race([cancelled, nextTurn()])).toBe('cancelled');
    expect(cancel).toHaveBeenCalledOnce();
  } finally {
    if (cancel.mock.calls.length === 0) (await controllerReady.promise).close();
    await cancelled;
    await closed;
  }
});

it('releases a live body cancel after request abort despite an earlier listener', async () => {
  const abort = new AbortController();
  abort.signal.addEventListener('abort', (event) => event.stopImmediatePropagation());
  const cancel = vi.fn();
  const live = new Response(new ReadableStream<Uint8Array>({ cancel }), {
    headers: { 'content-type': fixture.contentType },
  });
  const rows: Cassette = [];
  const save = vi.fn();
  const record = recordingFetch(async () => live, rows, { save });
  const response = await record(fixture.url, { signal: abort.signal });
  expect(response).toBe(live);
  abort.abort();
  const cancelled = response.body?.cancel().then(() => 'cancelled');
  try {
    expect(await Promise.race([cancelled, nextTurn('pending')])).toBe('cancelled');
    expect(cancel).toHaveBeenCalledOnce();
    expect(rows).toEqual([]);
    expect(save).not.toHaveBeenCalled();
  } finally {
    await record.close();
    await cancelled;
  }
});

it('bounds the unfinished-capture error and omits every query value', async () => {
  const record = recordingFetch(
    async () =>
      new Response(new ReadableStream<Uint8Array>(), {
        headers: { 'content-type': fixture.contentType },
      }),
    [],
    { redactQuery: ['token'] },
  );
  const url = `${fixture.url}/${'x'.repeat(10_000)}?q=private-query&token=secret`;
  const response = await record(url, { method: 'POST' });
  const failure = await record.close().catch((error: unknown) => error);
  await response.body?.cancel();
  expect(failure).toHaveProperty(
    'message',
    expect.stringMatching(/POST https:\/\/model\.test\/v1\/stream\/x+.*response not fully read/),
  );
  expect(String(failure)).not.toMatch(/private-query|secret|REDACTED|\?/);
  expect(String(failure).length).toBeLessThan(512);
  await expect(record(fixture.url)).rejects.toBe(failure);
});

describe('shared stream close and recording bounds', () => {
  it('records trailing bytes after the caller cancels at [DONE]', async () => {
    const cassette: Cassette = [];
    let saves = 0;
    const saved = Promise.withResolvers<void>();
    const record = recordingFetch(async () => upstream(), cassette, {
      save: () => {
        saves += 1;
        saved.resolve();
      },
    });
    const response = await record(fixture.url);
    const reader = response.body?.getReader();
    if (!reader) throw new Error('missing response stream');
    const seen: string[] = [];
    for (let position = 0; position < fixture.closeAfter; position += 1) {
      const next = await reader.read();
      seen.push(new TextDecoder().decode(next.value));
    }
    await reader.cancel();
    await saved.promise;
    await record.close();
    expect(seen).toEqual(fixture.chunks.slice(0, fixture.closeAfter));
    expect(saves).toBe(1);
    expect(await (await replayFetch(cassette)(fixture.url)).text()).toBe(fixture.chunks.join(''));
  });

  it.each([false, true])('retains failed trailer reads (cancel=%s)', async (early) => {
    const cassette: Cassette = [];
    const fail = Promise.withResolvers<(error: Error) => void>();
    const failure = new RangeError(`trailer read failed: ${'x'.repeat(4096)}`, {
      cause: new Uint8Array(4096),
    });
    const record = recordingFetch(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(encoder.encode('data: [DONE]\n\n'));
              fail.resolve((error) => controller.error(error));
            },
          }),
          { headers: { 'content-type': fixture.contentType } },
        ),
      cassette,
    );
    const response = await record(fixture.url);
    const reader = response.body?.getReader();
    if (!reader) throw new Error('missing response stream');
    expect((await reader.read()).done).toBe(false);
    const end = early
      ? expect(reader.cancel()).resolves.toBeUndefined()
      : expect(reader.read()).rejects.toBe(failure);
    (await fail.promise)(failure);
    await end;
    await nextTurn();
    const held = await record('https://model.test/next').catch((error: unknown) => error);
    expect(held).toHaveProperty(
      'message',
      expect.stringContaining('RangeError: trailer read failed'),
    );
    expect(held).not.toHaveProperty('cause');
    expect(String(held).length).toBeLessThan(512);
    await expect(record.close()).rejects.toBe(held);
    expect(cassette).toEqual([]);
  });

  it('runs a real npm OpenAI stream through recording and replay with trailing bytes', async () => {
    const cassette: Cassette = [];
    const saved = Promise.withResolvers<void>();
    const record = recordingFetch(async () => upstream(), cassette, {
      save: () => saved.resolve(),
    });
    expect(await readSdkStream(record)).toBe('billing');
    await saved.promise;
    await record.close();
    expect(await readSdkStream(replayFetch(cassette))).toBe('billing');
    const recorded = cassette[0]?.responses[0];
    expect(recorded && 'chunks' in recorded ? recorded.chunks.join('') : undefined).toBe(
      fixture.chunks.join(''),
    );
  });

  it('cancels both branches when the OpenAI stream iterator aborts', async () => {
    const rows: Cassette = [];
    const source = Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>();
    const cancel = vi.fn();
    const save = vi.fn();
    const record = recordingFetch(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(encoder.encode(fixture.chunks[0] ?? ''));
              source.resolve(controller);
            },
            cancel,
          }),
          { headers: { 'content-type': fixture.contentType } },
        ),
      rows,
      { save },
    );
    const stream = await sdkStream(record);
    const iterator = stream[Symbol.asyncIterator]();
    const first = await iterator.next();
    expect(first).toMatchObject({ value: { choices: [{ delta: { content: 'billing' } }] } });
    const end = iterator.return?.();
    try {
      expect(await Promise.race([end, nextTurn('pending')])).toMatchObject({ done: true });
      expect(stream.controller.signal.aborted).toBe(true);
      expect(cancel).toHaveBeenCalledOnce();
    } finally {
      if (cancel.mock.calls.length === 0) (await source.promise).error(new Error('test cleanup'));
      await record.close();
    }
    expect(rows).toEqual([]);
    expect(save).not.toHaveBeenCalled();
  });

  it('discards an endless stream within the shared decoded-byte cap', async () => {
    const cassette: Cassette = [];
    const release = Promise.withResolvers<void>();
    const chunk = new Uint8Array(64 * 1024).fill(120);
    const expected = fixture.maxDecodedBytes / chunk.length;
    const stopped = Promise.withResolvers<boolean>();
    let reads = 0;
    const record = recordingFetch(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            async pull(controller) {
              reads += 1;
              if (reads === 1) controller.enqueue(encoder.encode(fixture.chunks[0] ?? ''));
              else {
                await release.promise;
                if (reads > expected + 2) {
                  controller.close();
                  stopped.resolve(false);
                } else controller.enqueue(chunk);
              }
            },
            cancel() {
              stopped.resolve(true);
            },
          }),
          { headers: { 'content-type': fixture.contentType } },
        ),
      cassette,
    );
    const response = await record(fixture.url);
    const reader = response.body?.getReader();
    if (!reader) throw new Error('missing response stream');
    await reader.read();
    const cancelled = reader.cancel();
    release.resolve();
    expect(await stopped.promise).toBe(true);
    await cancelled;
    await expect(record.close()).rejects.toThrow(
      /16 MiB decoded-response cap.*cassette was not saved/,
    );
    expect(cassette).toEqual([]);
    expect(reads).toBeGreaterThanOrEqual(expected);
    expect(reads).toBeLessThanOrEqual(expected + 2);
  });

  it.each([false, true])('closes an unfinished capture (cancel=%s)', async (early) => {
    const cassette: Cassette = [];
    const save = vi.fn();
    const finish = Promise.withResolvers<() => void>();
    const first = fixture.chunks[0] ?? '';
    const tail = fixture.chunks.slice(1).join('');
    const original = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(first));
          finish.resolve(() => {
            controller.enqueue(encoder.encode(tail));
            controller.close();
          });
        },
      }),
      { headers: { 'content-type': fixture.contentType } },
    );
    const sibling = original.clone();
    const siblingText = sibling.text();
    const record = recordingFetch(async () => original, cassette, {
      save,
      redactQuery: ['token'],
    });
    const url = `${fixture.url}?token=private`;
    const reader = (await record(url, { method: 'POST' })).body?.getReader();
    if (!reader) throw new Error('missing response stream');
    await reader.read();
    const cancelled = early ? reader.cancel() : undefined;
    const closed = record.close().catch((error: unknown) => error);
    try {
      const failure = await Promise.race([closed, nextTurn()]);
      expect(failure).toHaveProperty(
        'message',
        expect.stringMatching(/POST https:\/\/model\.test\/v1\/stream: response not fully read/),
      );
      expect(String(failure)).not.toContain('private');
      expect(cassette).toEqual([]);
    } finally {
      (await finish.promise)();
      await cancelled;
      await closed;
    }
    if (!early) {
      expect(new TextDecoder().decode((await reader.read()).value)).toBe(tail);
      expect((await reader.read()).done).toBe(true);
    }
    expect(await siblingText).toBe(first + tail);
    expect(cassette).toEqual([]);
    expect(save).not.toHaveBeenCalled();
  });

  it('lets the live reader cancel before a pending save settles', async () => {
    vi.useFakeTimers();
    const saving = Promise.withResolvers<void>();
    const save = Promise.withResolvers<void>();
    const failure = new Error('disk failed after drain');
    const record = recordingFetch(async () => upstream(), [], {
      save: () => {
        saving.resolve();
        return save.promise;
      },
    });
    const reader = (await record(fixture.url)).body?.getReader();
    if (!reader) throw new Error('missing response stream');
    let cancelled = false;
    const close = reader.cancel().then(() => {
      cancelled = true;
    });
    await saving.promise;
    const closed = record.close().catch((error: unknown) => error);
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(cancelled).toBe(true);
    } finally {
      save.reject(failure);
      await close;
      await closed;
    }
    expect(await closed).toHaveProperty('message', expect.stringContaining(failure.message));
  });

  it.each(['explicit', 'source', 'null override'] as const)(
    'preserves the %s signal at the upstream response boundary',
    async (kind) => {
      const cassette: Cassette = [];
      const finish = Promise.withResolvers<() => void>();
      const abort = new AbortController();
      let calls = 0;
      let saves = 0;
      const source = new Request(fixture.url, { signal: abort.signal });
      const record = recordingFetch(
        async (input, init) => {
          calls++;
          const signal =
            init?.signal === undefined && input instanceof Request ? input.signal : init?.signal;
          return new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(encoder.encode(fixture.chunks[0] ?? ''));
                finish.resolve(() => controller.close());
                signal?.addEventListener('abort', () => controller.error(signal.reason), {
                  once: true,
                });
              },
            }),
            { headers: { 'content-type': fixture.contentType } },
          );
        },
        cassette,
        {
          save: () => {
            saves++;
          },
        },
      );
      const response = await record(
        kind === 'explicit' ? fixture.url : source,
        kind === 'source' ? undefined : { signal: kind === 'explicit' ? abort.signal : null },
      );
      const reader = response.body?.getReader();
      if (!reader) throw new Error('missing response stream');
      expect((await reader.read()).done).toBe(false);
      const reason = new Error('request aborted while draining');
      if (kind === 'null override') {
        abort.abort(reason);
        (await finish.promise)();
        expect((await reader.read()).done).toBe(true);
        await record.close();
        expect(saves).toBe(1);
        expect(cassette).toHaveLength(1);
      } else {
        const settled = expect(reader.read()).rejects.toBe(reason);
        abort.abort(reason);
        await settled;
        await record.close();
        expect(saves).toBe(0);
        expect(cassette).toEqual([]);
      }
      expect(calls).toBe(1);
    },
  );
});
