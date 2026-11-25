import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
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
const temporary = tempFolder('trialkit-replay-fixtures-');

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
    expect(cassette[0]?.request.url).toBe(host.asciiUrl);
    for (const url of [host.url, host.asciiUrl]) {
      expect(await (await replayFetch(cassette)(url)).text()).toBe(JSON.stringify(host.reply));
    }
  });
});
