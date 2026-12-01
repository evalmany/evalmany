import { readFileSync } from 'node:fs';
import OpenAI from 'openai';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type Cassette, recordingFetch, replayFetch } from '../src/index.js';

const fixture = JSON.parse(
  readFileSync(new URL('../../../spec/fixtures/replay/stream-close.json', import.meta.url), 'utf8'),
) as {
  maxDecodedBytes: number;
  maxDrainSeconds: number;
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

describe('shared stream close and recording bounds', () => {
  it('records trailing bytes after the caller cancels at [DONE]', async () => {
    const cassette: Cassette = [];
    let saves = 0;
    const response = await recordingFetch(async () => upstream(), cassette, {
      save: () => {
        saves += 1;
      },
    })(fixture.url);
    const reader = response.body?.getReader();
    if (!reader) throw new Error('missing response stream');
    const seen: string[] = [];
    for (let position = 0; position < fixture.closeAfter; position += 1) {
      const next = await reader.read();
      seen.push(new TextDecoder().decode(next.value));
    }
    await reader.cancel();
    expect(seen).toEqual(fixture.chunks.slice(0, fixture.closeAfter));
    expect(saves).toBe(1);
    expect(await (await replayFetch(cassette)(fixture.url)).text()).toBe(fixture.chunks.join(''));
  });

  it('runs a real npm OpenAI stream through recording and replay with trailing bytes', async () => {
    const cassette: Cassette = [];
    for (const record of [true, false]) {
      const fetch = record
        ? recordingFetch(async () => upstream(), cassette)
        : replayFetch(cassette);
      const client = new OpenAI({
        apiKey: 'unused',
        baseURL: 'https://model.test/v1',
        fetch,
        maxRetries: 0,
      });
      const stream = await client.chat.completions.create({
        model: 'fake',
        messages: [{ role: 'user', content: 'charged twice' }],
        stream: true,
      });
      let text = '';
      for await (const chunk of stream) text += chunk.choices[0]?.delta.content ?? '';
      expect(text).toBe('billing');
    }
    const recorded = cassette[0]?.responses[0];
    expect(recorded && 'chunks' in recorded ? recorded.chunks.join('') : undefined).toBe(
      fixture.chunks.join(''),
    );
  });

  it('discards an endless stream within the shared decoded-byte cap', async () => {
    const cassette: Cassette = [];
    const release = Promise.withResolvers<void>();
    const chunk = new Uint8Array(64 * 1024).fill(120);
    let reads = 0;
    let canceled = false;
    const response = await recordingFetch(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            async pull(controller) {
              reads += 1;
              if (reads === 1) controller.enqueue(encoder.encode(fixture.chunks[0] ?? ''));
              else {
                await release.promise;
                controller.enqueue(chunk);
              }
            },
            cancel() {
              canceled = true;
            },
          }),
          { headers: { 'content-type': fixture.contentType } },
        ),
      cassette,
    )(fixture.url);
    const reader = response.body?.getReader();
    if (!reader) throw new Error('missing response stream');
    await reader.read();
    const close = reader.cancel();
    const rejected = expect(close).rejects.toThrow(
      /16 MiB decoded-response cap.*cassette was not saved/,
    );
    release.resolve();
    await rejected;
    expect(cassette).toEqual([]);
    expect(canceled).toBe(true);
    const expected = fixture.maxDecodedBytes / chunk.length;
    expect(reads).toBeGreaterThanOrEqual(expected);
    expect(reads).toBeLessThanOrEqual(expected + 2);
  });

  it('discards a stalled early-close drain at the shared thirty-second cap', async () => {
    vi.useFakeTimers();
    const cassette: Cassette = [];
    const waiting = Promise.withResolvers<void>();
    let first = true;
    const response = await recordingFetch(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            async pull(controller) {
              if (first) {
                first = false;
                controller.enqueue(encoder.encode(fixture.chunks[0] ?? ''));
              } else await waiting.promise;
            },
            cancel() {
              waiting.resolve();
            },
          }),
          { headers: { 'content-type': fixture.contentType } },
        ),
      cassette,
    )(fixture.url);
    const reader = response.body?.getReader();
    if (!reader) throw new Error('missing response stream');
    await reader.read();
    const rejected = expect(reader.cancel()).rejects.toThrow(
      /30 s early-close drain cap.*cassette was not saved/,
    );
    await vi.advanceTimersByTimeAsync(fixture.maxDrainSeconds * 1000);
    await rejected;
    expect(cassette).toEqual([]);
  });

  it('honors an earlier request abort while the upstream ignores its signal', async () => {
    const cassette: Cassette = [];
    const waiting = Promise.withResolvers<void>();
    const abort = new AbortController();
    let first = true;
    const response = await recordingFetch(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            async pull(controller) {
              if (first) {
                first = false;
                controller.enqueue(encoder.encode(fixture.chunks[0] ?? ''));
              } else await waiting.promise;
            },
            cancel() {
              waiting.resolve();
            },
          }),
          { headers: { 'content-type': fixture.contentType } },
        ),
      cassette,
    )(fixture.url, { signal: abort.signal });
    const reader = response.body?.getReader();
    if (!reader) throw new Error('missing response stream');
    await reader.read();
    const reason = new Error('request aborted while draining');
    const rejected = expect(reader.cancel()).rejects.toBe(reason);
    abort.abort(reason);
    await rejected;
    expect(cassette).toEqual([]);
  });
});
