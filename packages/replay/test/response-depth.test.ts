import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { type Cassette, recordingFetch, replayFetch } from '../src/index.js';
import { readCassette, writeCassette } from '../src/node/index.js';
import { tempFolder } from './helpers.js';

const fixture = JSON.parse(
  readFileSync(
    new URL('../../../spec/fixtures/replay/response-depths.json', import.meta.url),
    'utf8',
  ),
) as { url: string; responses: { levels: number; rewriteSha256: string }[] };

for (const row of fixture.responses) {
  it(`reads, replays, records and rewrites ${row.levels} response levels`, async () => {
    const body = `${'['.repeat(row.levels)}0${']'.repeat(row.levels)}`;
    const path = join(tempFolder('trialkit-deep-response-'), 'cassette.json');
    writeFileSync(
      path,
      `{"version":1,"entries":[{"request":{"method":"GET","url":"${fixture.url}"},"responses":[{"status":200,"body":${body}}]}]}`,
    );
    const cassette = readCassette(path);
    expect(await (await replayFetch(cassette)(fixture.url)).text()).toBe(body);
    writeCassette(path, cassette);
    expect(createHash('sha256').update(readFileSync(path)).digest('hex')).toBe(row.rewriteSha256);
    const recorded: Cassette = [];
    const record = recordingFetch(
      async () => new Response(body, { headers: { 'content-type': 'application/json' } }),
      recorded,
      { save: (value) => writeCassette(path, value) },
    );
    expect(await (await record(fixture.url)).text()).toBe(body);
    await record.close();
    expect(await (await replayFetch(recorded)(fixture.url)).text()).toBe(body);
    expect(createHash('sha256').update(readFileSync(path)).digest('hex')).toBe(row.rewriteSha256);
  });
}
