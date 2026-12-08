import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setImmediate } from 'node:timers/promises';
import { afterEach, describe, expect, it } from 'vitest';
import { type Cassette, recordingFetch, replayFetch } from '../src/index.js';

interface StreamServer {
  url: string;
  release(): void;
  close(): Promise<void>;
}

const servers: StreamServer[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

/** A local server that sends each text chunk only after the test reads the previous one. */
async function startStreamServer(
  contentType: string,
  chunks: readonly string[],
): Promise<StreamServer> {
  let gate = Promise.withResolvers<void>();
  let closing: Promise<void> | undefined;
  const server = createServer(async (_request, response) => {
    response.writeHead(202, {
      'content-type': contentType,
      'x-replay-id': 'stream-1',
      authorization: 'response-credential',
      'set-cookie': 'session=private',
      'openai-organization': 'private-organization',
    });
    for (const [position, chunk] of chunks.entries()) {
      response.write(chunk);
      if (position < chunks.length - 1) {
        await gate.promise;
        gate = Promise.withResolvers<void>();
      }
    }
    response.end();
  });
  const listening = Promise.withResolvers<void>();
  server.listen(0, '127.0.0.1', () => listening.resolve());
  await listening.promise;
  const { port } = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${port}`,
    release: () => gate.resolve(),
    close: () => {
      if (closing === undefined) {
        const closed = Promise.withResolvers<void>();
        closing = closed.promise;
        server.close(() => closed.resolve());
        server.closeAllConnections();
      }
      return closing;
    },
  };
}

/** Reads each server chunk before allowing the server to write the next one. */
async function readLiveChunks(
  response: Response,
  server: StreamServer,
  count: number,
): Promise<string[]> {
  if (response.body === null) throw new Error('The response has no body.');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const chunks: string[] = [];
  for (let position = 0; position < count; position += 1) {
    const next = await reader.read();
    if (next.done || next.value === undefined)
      throw new Error('The stream ended before its chunk.');
    chunks.push(decoder.decode(next.value));
    if (position < count - 1) server.release();
  }
  if (!(await reader.read()).done) throw new Error('The stream has an unexpected chunk.');
  return chunks;
}

/** A small SSE consumer, like an SDK consumer that reads data events from a response stream. */
async function consumeSse(response: Response): Promise<{ chunks: string[]; events: string[] }> {
  if (response.body === null) throw new Error('The response has no body.');
  const decoder = new TextDecoder();
  const chunks: string[] = [];
  const events: string[] = [];
  let text = '';
  for await (const chunk of response.body) {
    const part = decoder.decode(chunk, { stream: true });
    chunks.push(part);
    text = takeSseEvents(text + part, events);
  }
  takeSseEvents(text + decoder.decode(), events);
  return { chunks, events };
}

function takeSseEvents(text: string, events: string[]): string {
  let remainder = text;
  let end = remainder.indexOf('\n\n');
  while (end !== -1) {
    const event = remainder.slice(0, end);
    const data = event
      .split('\n')
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trimStart())
      .join('\n');
    if (data !== '') events.push(data);
    remainder = remainder.slice(end + 2);
    end = remainder.indexOf('\n\n');
  }
  return remainder;
}

async function readChunks(response: Response): Promise<string[]> {
  if (response.body === null) throw new Error('The response has no body.');
  const decoder = new TextDecoder();
  const chunks: string[] = [];
  for await (const chunk of response.body) chunks.push(decoder.decode(chunk));
  return chunks;
}

async function recordedStream(contentType: string, chunks: readonly string[]) {
  const server = await startStreamServer(contentType, chunks);
  servers.push(server);
  const cassette: Cassette = [];
  let saves = 0;
  const url = `${server.url}/stream`;
  const record = recordingFetch(globalThis.fetch, cassette, {
    save: () => {
      saves += 1;
    },
  });
  const live = await record(url);
  const liveChunks = await readLiveChunks(live, server, chunks.length);
  await record.close();
  await server.close();
  const replayed = await replayFetch(cassette)(url);
  return { cassette, liveChunks, replayed, saves, url };
}

describe('streaming responses', () => {
  it('records SSE chunks with only content-type, then replays them for an SSE consumer', async () => {
    const chunks = [
      'data: {"type":"text-delta","text":"one"}\n\n',
      'data: {"type":"text-delta","text":"two"}\n\n',
      'data: [DONE]\n\n',
    ];
    const { cassette, liveChunks, replayed, saves, url } = await recordedStream(
      'text/event-stream',
      chunks,
    );

    expect(liveChunks).toEqual(chunks);
    expect(cassette).toMatchObject([
      {
        request: { method: 'GET', url },
        responses: [
          {
            status: 202,
            headers: { 'content-type': 'text/event-stream' },
            chunks,
          },
        ],
      },
    ]);
    expect(JSON.parse(JSON.stringify(cassette))).toEqual(cassette);
    const recording = cassette[0]?.responses[0];
    expect(recording && 'headers' in recording ? recording.headers : undefined).toEqual({
      'content-type': 'text/event-stream',
    });
    expect(saves).toBe(1);
    expect(replayed.status).toBe(202);
    expect(replayed.headers.get('content-type')).toBe('text/event-stream');
    expect(replayed.headers.get('x-replay-id')).toBeNull();
    expect(await consumeSse(replayed)).toEqual({
      chunks,
      events: [
        '{"type":"text-delta","text":"one"}',
        '{"type":"text-delta","text":"two"}',
        '[DONE]',
      ],
    });
  });

  it.each(['application/x-ndjson', 'application/ndjson', 'application/json-seq'])(
    'records %s chunks and replays their byte chunk order',
    async (media) => {
      const chunks = ['{"choice":{"text":"one"}}\n', '{"choice":{"text":"two"}}\n'];
      const cassette: Cassette = [];
      const encoder = new TextEncoder();
      let saves = 0;
      const real: typeof fetch = async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
              controller.close();
            },
          }),
          {
            status: 202,
            headers: {
              'content-type': media,
              'x-replay-id': 'json-1',
            },
          },
        );
      const url = 'https://api.example.test/v1/stream';
      const record = recordingFetch(real, cassette, {
        save: () => {
          saves += 1;
        },
      });
      const live = await record(url);

      expect(await readChunks(live)).toEqual(chunks);
      await record.close();
      expect(cassette).toMatchObject([
        {
          request: { method: 'GET', url },
          responses: [{ status: 202, chunks }],
        },
      ]);
      expect(saves).toBe(1);
      const replayed = await replayFetch(cassette)(url);
      expect(replayed.headers.get('content-type')).toBe(media);
      expect(await readChunks(replayed)).toEqual(chunks);
    },
  );
});

for (const cancel of [false, true]) {
  it(`retains buffered live chunks after a background save failure, cancel=${cancel}`, async () => {
    const failed = Promise.withResolvers<void>();
    const cause = new Error('stream save failed');
    const encoder = new TextEncoder();
    const fetch = recordingFetch(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(encoder.encode('first'));
              controller.enqueue(encoder.encode('second'));
              controller.close();
            },
          }),
          { headers: { 'content-type': 'text/event-stream' } },
        ),
      [],
      {
        save: () => {
          failed.resolve();
          throw cause;
        },
      },
    );
    const response = await fetch('https://model.test/stream');
    await failed.promise;
    // Let capture report its error before requesting a new live response.
    await setImmediate();
    const failure = await fetch('https://model.test/later').catch((error: unknown) => error);
    expect(failure).toHaveProperty('message', expect.stringContaining(cause.message));
    expect(failure).not.toHaveProperty('cause');
    const reader = response.body?.getReader();
    if (reader === undefined) throw new Error('missing live stream');
    if (cancel) {
      await expect(reader.cancel()).resolves.toBeUndefined();
    } else {
      expect(new TextDecoder().decode((await reader.read()).value)).toBe('first');
      expect(new TextDecoder().decode((await reader.read()).value)).toBe('second');
      expect((await reader.read()).done).toBe(true);
    }
    await expect(fetch.close()).rejects.toBe(failure);
  });
}
