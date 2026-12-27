import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { responseContentType } from '../src/headers.js';
import { type Cassette, recordingFetch, replayFetch } from '../src/index.js';
import { readCassette, writeCassette } from '../src/node/index.js';
import { tempFolder } from './helpers.js';

const directory = fileURLToPath(new URL('../../../spec/fixtures/replay/', import.meta.url));
interface Call {
  method: string;
  url: string;
  headers?: Record<string, string>;
  text?: string;
  response: { status: number; headers: Record<string, string>; text?: string; chunks?: string[] };
  expected: string;
}
interface Recording {
  file: string;
  writer: string;
  matchHeaders: string[];
  redactQuery: string[];
  calls: Call[];
}
const manifest = JSON.parse(readFileSync(join(directory, 'manifest.json'), 'utf8')) as {
  valid: string[];
  invalid: { file: string; error: { typescript: string }; problem: string }[];
  recordings: Recording[];
};
const temporary = tempFolder('evalmany-replay-fixtures-');

function init(call: Call): RequestInit {
  return {
    method: call.method,
    ...(call.headers === undefined ? {} : { headers: call.headers }),
    ...(call.text === undefined ? {} : { body: call.text }),
  };
}

function upstream(call: Call): Response {
  const { status, headers, text, chunks } = call.response;
  const body =
    chunks === undefined
      ? text
      : new ReadableStream<Uint8Array>({
          start(controller) {
            for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
            controller.close();
          },
        });
  return new Response(body, { status, headers });
}

describe('the shared cassette format', () => {
  it.each(manifest.valid)('accepts %s', (file) => {
    expect(() => replayFetch(readCassette(join(directory, file)))).not.toThrow();
  });

  it('matches without extra JSON fields and preserves them inside entries only', async () => {
    const file = join(directory, 'extra-fields.json');
    const cassette = readCassette(file);
    const { entries } = JSON.parse(readFileSync(file, 'utf8')) as { entries: Cassette };
    const response = await replayFetch(cassette)('https://model.test/extras');
    expect(response.status).toBe(200);
    expect(await response.json()).toBe('kept');
    const path = join(temporary, 'extra-fields.json');
    writeCassette(path, cassette);
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ version: 1, entries });
  });

  it.each(manifest.invalid)('rejects $file with its specified error class', (row) => {
    let caught: unknown;
    try {
      readCassette(join(directory, row.file));
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).constructor.name).toBe(row.error.typescript);
    expect((caught as Error).message).toContain(row.problem);
  });

  it.each(
    manifest.invalid.filter(
      ({ file }) => file.startsWith('stream-header-') || file === 'legacy-fetch-text-key.json',
    ),
  )(
    'refuses $file before upstream, saving, or replacing the previous file',
    ({ file, problem }) => {
      const { entries } = JSON.parse(readFileSync(join(directory, file), 'utf8')) as {
        entries: Cassette;
      };
      const path = join(temporary, `kept-${file}`);
      writeCassette(path, []);
      const previous = readFileSync(path);
      const fetch = vi.fn<typeof globalThis.fetch>();
      const save = vi.fn();
      expect(() => replayFetch(entries)).toThrow(problem);
      expect(() => recordingFetch(fetch, entries, { save })).toThrow(problem);
      expect(() => writeCassette(path, entries)).toThrow(problem);
      expect(fetch).not.toHaveBeenCalled();
      expect(save).not.toHaveBeenCalled();
      expect(readFileSync(path)).toEqual(previous);
    },
  );

  it('replays decoded chunks with an explicit identity encoding', async () => {
    const replay = replayFetch(readCassette(join(directory, 'stream-identity.json')));
    const reply = await replay('https://model.test/stream');
    expect(reply.headers.get('content-encoding')).toBe('IdEnTiTy');
    expect(await reply.text()).toBe('data: ok\n\n');
  });

  it('does not trim U+0085 from the response media type', async () => {
    const { contentType, body } = JSON.parse(
      readFileSync(join(directory, 'response-media.json'), 'utf8'),
    ) as { contentType: string; body: string };
    const cassette: Cassette = [];
    const live = new Response(body, { headers: { 'content-type': contentType } });
    const save = vi.fn();
    const reply = await recordingFetch(async () => live, cassette, { save })(
      'https://model.test/response-media',
    );
    expect(reply).toBe(live);
    expect(await reply.text()).toBe(body);
    expect(cassette).toEqual([]);
    expect(save).not.toHaveBeenCalled();
  });

  const coalesced = JSON.parse(readFileSync(join(directory, 'response-media.json'), 'utf8'))
    .repeated as { name: string; fields: string[]; body: string; record: boolean }[];
  it.each(coalesced)('checks every response media field: $name', async (row) => {
    for (const fields of [row.fields, [...row.fields].reverse()]) {
      const rows: Cassette = [];
      const live = new Response(row.body, {
        headers: fields.map((value) => ['Content-Type', value]),
      });
      const save = vi.fn();
      const record = recordingFetch(
        async (input) => (input === 'https://model.test/first' ? live : Response.json('next')),
        rows,
        { save },
      );
      const response = await record('https://model.test/first');
      expect(response.headers.get('content-type')).toBe(live.headers.get('content-type'));
      expect(await response.text()).toBe(row.body);
      expect(await (await record('https://model.test/next')).json()).toBe('next');
      await record.close();
      expect(rows).toHaveLength(Number(row.record) + 1);
      expect(rows.some(({ request }) => request.url === 'https://model.test/first')).toBe(
        row.record,
      );
      expect(save).toHaveBeenCalledTimes(Number(row.record) + 1);
    }
  });

  it('trims field boundaries without trimming spaces inside a quoted parameter', async () => {
    const field = `text/event-stream; note="a${' '.repeat(2048)}b"`;
    const rows: Cassette = [];
    const record = recordingFetch(
      async () =>
        new Response('data: ok\n\n', {
          headers: { 'content-type': `${field}\t , \tTEXT/EVENT-STREAM` },
        }),
      rows,
    );
    const live = await record('https://model.test/stream');
    expect(await live.text()).toBe('data: ok\n\n');
    await record.close();
    expect(rows[0]?.responses[0]).toMatchObject({ headers: { 'content-type': field } });
  });

  it('trims four times as much quoted whitespace without quadratic CPU', { timeout: 0 }, () => {
    const bestCpu = (size: number) => {
      const value = `text/event-stream; note="a${' '.repeat(size)}b"\t , \tTEXT/EVENT-STREAM`;
      responseContentType(value);
      return Math.min(
        ...[0, 1, 2].map(() => {
          const started = process.cpuUsage();
          let repetitions = 0;
          let used = 0;
          // A single parse is below Windows' CPU-clock resolution.
          do {
            if (responseContentType(value)?.media !== 'text/event-stream') {
              throw new Error('stream media type not recognized');
            }
            repetitions += 1;
            const cpu = process.cpuUsage(started);
            used = cpu.user + cpu.system;
          } while (used < 150_000 && repetitions < 60_000);
          return used / repetitions;
        }),
      );
    };
    expect(bestCpu(8192) / bestCpu(2048)).toBeLessThan(8);
  });

  it.each(manifest.recordings)('replays the $writer cassette byte-for-byte', async (recording) => {
    const replay = replayFetch(readCassette(join(directory, recording.file)), {
      matchHeaders: recording.matchHeaders,
      redactQuery: recording.redactQuery,
    });
    for (const call of recording.calls) {
      const response = await replay(call.url, init(call));
      expect(response.status).toBe(call.response.status);
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(
        new TextEncoder().encode(call.expected),
      );
      expect(response.headers.get('content-type')).toBe(
        call.response.chunks === undefined
          ? 'application/json'
          : call.response.headers['content-type'],
      );
    }
  });

  it('pins a cassette actually recorded and written by TypeScript', async () => {
    const recording = manifest.recordings.find(({ writer }) => writer === 'typescript');
    if (recording === undefined) throw new Error('missing TypeScript recording fixture');
    const cassette: Cassette = [];
    let position = 0;
    const real: typeof fetch = async () => {
      const call = recording.calls[position++];
      if (call === undefined) throw new Error('unexpected upstream call');
      return upstream(call);
    };
    const record = recordingFetch(real, cassette, {
      matchHeaders: recording.matchHeaders,
      redactQuery: recording.redactQuery,
    });
    for (const call of recording.calls) await (await record(call.url, init(call))).arrayBuffer();
    await record.close();
    const path = join(temporary, 'typescript.json');
    writeCassette(path, cassette);
    expect(readFileSync(path)).toEqual(readFileSync(join(directory, recording.file)));
  });
  it('records Unicode hosts as IDNA 2008 punycode and replays either form', async () => {
    const host = JSON.parse(readFileSync(join(directory, 'hosts.json'), 'utf8')) as {
      url: string;
      asciiUrl: string;
      reply: string;
    };
    const cassette: Cassette = [];
    const record = recordingFetch(async () => Response.json(host.reply), cassette);
    expect(await (await record(host.url)).json()).toBe(host.reply);
    await record.close();
    expect(cassette[0]?.request.url).toBe(host.asciiUrl);
    for (const url of [host.url, host.asciiUrl]) {
      expect(await (await replayFetch(cassette)(url)).text()).toBe(JSON.stringify(host.reply));
    }
  });
});
