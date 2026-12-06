import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { type Cassette, recordingFetch, replayFetch } from '../src/index.js';

interface Row {
  name: string;
  paths: string[];
  recorded: string;
  stored: Record<string, unknown>;
  matches?: string;
  misses: string;
}

const fixture = JSON.parse(
  readFileSync(new URL('../../../spec/fixtures/replay/redact-body.json', import.meta.url), 'utf8'),
) as {
  url: string;
  cases: Row[];
  invalidPaths: string[][];
  keptAsText: { name: string; paths: string[]; body: string }[];
};
const { url } = fixture;
const post = (body: string) => ({ method: 'POST', body });

/** Records one request. `received` holds the text that the upstream got. */
async function record(
  redactBody: string[],
  body: string | Uint8Array,
  mode: 'record' | 'auto',
): Promise<{ cassette: Cassette; received: string[] }> {
  const cassette: Cassette = [];
  const received: string[] = [];
  const recorder = recordingFetch(
    async (input, init) => {
      received.push(await new Request(input, init).text());
      return Response.json('reply');
    },
    cassette,
    { redactBody, mode },
  );
  await (await recorder(url, { method: 'POST', body })).text();
  await recorder.close();
  return { cassette, received };
}

describe('redactBody', () => {
  for (const mode of ['record', 'auto'] as const) {
    describe(`in ${mode} mode`, () => {
      it.each(fixture.cases)('$name', async (row) => {
        const { cassette, received } = await record(row.paths, row.recorded, mode);
        expect(received).toEqual([row.recorded]);
        const { method, url: stored, ...rest } = cassette[0]?.request ?? {};
        expect([method, stored]).toEqual(['POST', url]);
        expect(rest).toEqual(row.stored);

        const replay = replayFetch(cassette, { redactBody: row.paths });
        const answer = async (body: string) => (await replay(url, post(body))).status;
        expect(await answer(row.recorded)).toBe(200);
        if (row.matches !== undefined) {
          const again = replayFetch(cassette, { redactBody: row.paths });
          expect((await again(url, post(row.matches))).status).toBe(200);
        }
        const missing = replayFetch(cassette, { redactBody: row.paths });
        expect((await missing(url, post(row.misses))).status).toBe(404);
      });
    });
  }

  it('keeps the changing value out of the miss message', async () => {
    const row = fixture.cases[0] as Row;
    const { cassette } = await record(row.paths, row.recorded, 'record');
    const body = (await (
      await replayFetch(cassette, { redactBody: row.paths })(url, post(row.misses))
    ).json()) as {
      error: { message: string };
    };
    expect(body.error.message).toContain('REDACTED');
    expect(body.error.message).not.toContain('a1');
  });

  it('sends the original body upstream and leaves the caller body unchanged', async () => {
    const row = fixture.cases[0] as Row;
    const bytes = new TextEncoder().encode(row.recorded);
    const copy = bytes.slice();
    const { received } = await record(row.paths, bytes, 'record');
    expect(received).toEqual([row.recorded]);
    expect(bytes).toEqual(copy);

    const upstream: string[] = [];
    const recorder = recordingFetch(
      async (input) => {
        upstream.push(await (input as Request).text());
        return Response.json('reply');
      },
      [],
      { redactBody: row.paths },
    );
    const request = new Request(url, { method: 'POST', body: row.recorded });
    await (await recorder(request)).text();
    expect(upstream).toEqual([row.recorded]);
  });

  it.each(fixture.invalidPaths)('refuses the paths %j at creation', (...paths) => {
    const message =
      /redactBody must hold JSON paths such as "metadata.request_id", got ".*" at index \d/;
    expect(() => recordingFetch(async () => Response.json(1), [], { redactBody: paths })).toThrow(
      message,
    );
    expect(() => replayFetch([], { redactBody: paths })).toThrow(message);
  });

  it('refuses a hole in the list of paths, naming its index, in every entry point', () => {
    const sparse = ['id'];
    sparse[2] = 'token';
    const message = /redactBody must hold JSON paths.* at index 1$/;
    expect(() => replayFetch([], { redactBody: sparse })).toThrow(message);
    expect(() => recordingFetch(async () => Response.json(1), [], { redactBody: sparse })).toThrow(
      message,
    );
  });

  it('refuses a value that is not an array of strings', () => {
    for (const value of ['a.b', [1], [undefined], {}]) {
      expect(() => replayFetch([], { redactBody: value as string[] })).toThrow(/redactBody/);
    }
  });

  it.each(fixture.keptAsText)(
    'refuses a JSON body that a cassette keeps as text when a path is set: $name',
    async ({ paths, body }) => {
      let calls = 0;
      const recorder = recordingFetch(
        async () => {
          calls++;
          return Response.json('reply');
        },
        [],
        { redactBody: paths },
      );
      await expect(recorder(url, post(body))).rejects.toThrow(/redactBody/);
      expect(calls).toBe(0);
      const replay = replayFetch([], { redactBody: paths });
      await expect(replay(url, post(body))).rejects.toThrow(/redactBody/);
    },
  );

  it('keeps such a body as text when no path is set', async () => {
    const { cassette } = await record([], fixture.keptAsText[0]?.body ?? '', 'record');
    expect(cassette[0]?.request).toHaveProperty('text');
  });
});
