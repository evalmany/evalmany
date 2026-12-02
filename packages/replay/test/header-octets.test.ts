import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { type Cassette, recordingFetch, replayFetch } from '../src/index.js';
import { readCassette } from '../src/node/index.js';

it('reads Python-compatible Latin-1 header octets from the shared cassette', async () => {
  const rows = readCassette(
    fileURLToPath(new URL('../../../spec/fixtures/replay/header-octets.json', import.meta.url)),
  );
  const response = await replayFetch(rows)('https://model.test/stream');
  expect(response.headers.get('content-type')).toBe('text/event-stream; note="\u00e9"');
  expect(await response.text()).toBe('data: ok\n\n');
});

const fixture = JSON.parse(
  readFileSync(
    new URL('../../../spec/fixtures/replay/request-header-octets.json', import.meta.url),
    'utf8',
  ),
) as {
  url: string;
  name: string;
  ignored: { name: string; octets: number[] };
  cases: { octets: number[][]; value: string; reply: string }[];
};

it.each(['record', 'auto'] as const)(
  'matches selected header octets independently of ignored headers in %s',
  async (mode) => {
    const rows: Cassette = [];
    const headersFor = (octets: number[][], ignored = false) => {
      const headers = new Headers();
      for (const value of octets) headers.append(fixture.name, String.fromCharCode(...value));
      if (ignored) {
        headers.set(fixture.ignored.name, String.fromCharCode(...fixture.ignored.octets));
      }
      return headers;
    };
    const record = recordingFetch(
      async (input, init) => {
        const value = new Request(input, init).headers.get(fixture.name);
        return Response.json(fixture.cases.find((row) => row.value === value)?.reply);
      },
      rows,
      { mode, matchHeaders: [fixture.name] },
    );
    for (const row of fixture.cases) {
      expect(await (await record(fixture.url, { headers: headersFor(row.octets) })).json()).toBe(
        row.reply,
      );
    }
    await record.close();
    expect(rows.map((row) => row.request.headers?.[fixture.name])).toEqual(
      fixture.cases.map((row) => row.value),
    );
    for (const ignored of [false, true]) {
      const replay = replayFetch(rows, { matchHeaders: [fixture.name] });
      expect(
        (
          await replay(fixture.url, {
            headers: headersFor((fixture.cases[0]?.octets ?? []).toReversed(), ignored),
          })
        ).status,
      ).toBe(404);
      for (const row of fixture.cases.toReversed()) {
        expect(
          await (await replay(fixture.url, { headers: headersFor(row.octets, ignored) })).json(),
        ).toBe(row.reply);
      }
    }
  },
);
