import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { type Cassette, recordingFetch, replayFetch } from '../src/index.js';
import { readCassette, writeCassette } from '../src/node/index.js';
import { tempFolder } from './helpers.js';

const fixture = JSON.parse(
  readFileSync(
    new URL('../../../spec/fixtures/replay/request-depths.json', import.meta.url),
    'utf8',
  ),
) as { url: string; requests: { levels: number; storedAs: string; whitespaceStatus: number }[] };

for (const mode of ['record', 'auto'] as const) {
  for (const row of fixture.requests) {
    it(`${mode} handles exactly ${row.levels} request levels`, async () => {
      const text = `${'['.repeat(row.levels)}0${']'.repeat(row.levels)}`;
      const cassette: Cassette = [];
      let calls = 0;
      const record = recordingFetch(
        async () => {
          calls++;
          return Response.json('reply');
        },
        cassette,
        { mode },
      );
      await (await record(fixture.url, { method: 'POST', body: text })).text();
      await record.close();
      expect(calls).toBe(1);
      expect(cassette[0]?.request).toHaveProperty(row.storedAs);
      const path = join(tempFolder('evalmany-request-depth-'), 'cassette.json');
      writeCassette(path, cassette);
      const saved = readCassette(path);
      expect(
        (await replayFetch(saved)(fixture.url, { method: 'POST', body: ` ${text}\n` })).status,
      ).toBe(row.whitespaceStatus);
      expect(
        await (await replayFetch(saved)(fixture.url, { method: 'POST', body: text })).json(),
      ).toBe('reply');
    });
  }
}
