import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { type Cassette, recordingFetch, replayFetch } from '../src/index.js';
import { readCassette } from '../src/node/index.js';

const fixture = JSON.parse(
  readFileSync(new URL('../../../spec/fixtures/replay/utf8.json', import.meta.url), 'utf8'),
) as {
  cases: { name: string; hex: string; record: boolean }[];
  streams: {
    name: string;
    hexChunks: string[];
    emptyChunkCount?: number;
    textChunks: string[] | null;
  }[];
};
for (const row of fixture.cases) {
  it(`strictly decodes recorded JSON: ${row.name}`, async () => {
    const bytes = Buffer.from(row.hex, 'hex');
    const rows: Cassette = [];
    const saves: number[] = [];
    const record = recordingFetch(
      async () => new Response(bytes, { headers: { 'content-type': 'application/json' } }),
      rows,
      {
        save: () => {
          saves.push(1);
        },
      },
    );
    expect(new Uint8Array(await (await record('https://model.test/')).arrayBuffer())).toEqual(
      new Uint8Array(bytes),
    );
    if (row.record) await record.close();
    else await expect(record.close()).rejects.toThrow(/UTF-8/);
    expect(rows).toHaveLength(Number(row.record));
    expect(saves).toHaveLength(Number(row.record));
  });
  it(`strictly decodes a cassette file: ${row.name}`, () => {
    const root = mkdtempSync(join(tmpdir(), 'replay-utf8-'));
    const path = join(root, 'cassette.json');
    const prefix =
      '{"version":1,"entries":[{"request":{"method":"GET","url":"https://model.test/"},"responses":[{"status":200,"body":';
    const body = Buffer.from(row.hex, 'hex');
    const bom = row.name === 'leading-bom' ? body.subarray(0, 3) : Buffer.alloc(0);
    const value = row.name === 'leading-bom' ? body.subarray(3) : body;
    writeFileSync(path, Buffer.concat([bom, Buffer.from(prefix), value, Buffer.from('}]}]}')]));
    try {
      if (row.record) expect(readCassette(path)).toHaveLength(1);
      else {
        let error: unknown;
        try {
          readCassette(path);
        } catch (caught) {
          error = caught;
        }
        expect(error).toBeInstanceOf(Error);
        expect((error as Error).message).toContain(path);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}

it.each(fixture.streams)('strictly decodes a stream with $name UTF-8', async (row) => {
  const url = 'https://model.test/stream';
  const chunks = row.hexChunks.map((chunk) => Buffer.from(chunk, 'hex'));
  const wire = Buffer.concat(chunks);
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let i = 0; i < (row.emptyChunkCount ?? 0); i++) controller.enqueue(new Uint8Array());
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
  const rows: Cassette = [];
  const saves: number[] = [];
  const record = recordingFetch(
    async () => new Response(stream, { headers: { 'content-type': 'text/event-stream' } }),
    rows,
    {
      save: () => {
        saves.push(1);
      },
    },
  );
  const live = await record(url);
  expect(Buffer.from(await live.arrayBuffer())).toEqual(wire);
  if (row.textChunks === null) {
    await expect(record.close()).rejects.toThrow(/UTF-8/);
    expect(rows).toEqual([]);
    expect(saves).toEqual([]);
    return;
  }
  await record.close();
  expect(saves).toEqual([1]);
  expect(rows[0]?.responses).toEqual([
    { status: 200, headers: { 'content-type': 'text/event-stream' }, chunks: row.textChunks },
  ]);
  expect(Buffer.from(await (await replayFetch(rows)(url)).arrayBuffer())).toEqual(wire);
});
