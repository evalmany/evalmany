import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { type Cassette, recordingFetch } from '../src/index.js';
import { readCassette } from '../src/node/index.js';

const fixture = JSON.parse(
  readFileSync(new URL('../../../spec/fixtures/replay/utf8.json', import.meta.url), 'utf8'),
) as { cases: { name: string; hex: string; record: boolean }[] };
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
