import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { type Cassette, recordingFetch, replayFetch } from '../src/index.js';

interface UrlCase {
  url: string;
  canonical: string | null;
  equivalent: string[];
  different: string[];
}

const { cases, nonAsciiHosts, invalid } = JSON.parse(
  readFileSync(new URL('../../../spec/fixtures/replay/urls.json', import.meta.url), 'utf8'),
) as {
  cases: UrlCase[];
  nonAsciiHosts: UrlCase[];
  invalid: string[];
};

for (const row of [...cases, ...nonAsciiHosts]) {
  const canonical = row.canonical;
  if (canonical === null) {
    invalid.push(row.url);
    continue;
  }
  it(`normalizes and selects ${row.url}`, async () => {
    const cassette: Cassette = [];
    const record = recordingFetch(async () => Response.json('reply'), cassette);
    await (await record(row.url)).text();
    await record.close();
    expect(cassette[0]?.request.url).toBe(canonical);
    for (const url of [row.url, canonical, ...row.equivalent]) {
      expect(await (await replayFetch(cassette)(url)).json()).toBe('reply');
      const duplicate: Cassette = [
        ...cassette,
        { request: { method: 'GET', url }, responses: [{ status: 200, body: 'other' }] },
      ];
      expect(() => replayFetch(duplicate)).toThrow(/same request/);
    }
    for (const url of row.different) {
      expect((await replayFetch(cassette)(url)).status).toBe(404);
      const distinct: Cassette = [
        ...cassette,
        { request: { method: 'GET', url }, responses: [{ status: 200, body: 'other' }] },
      ];
      expect(() => replayFetch(distinct)).not.toThrow();
    }
  });
}

for (const url of invalid) {
  it(`refuses invalid normalized URL ${url} before upstream`, async () => {
    let calls = 0;
    const record = recordingFetch(async () => {
      calls++;
      return Response.json('reply');
    }, []);
    await expect(record(url)).rejects.toThrow(TypeError);
    await expect(replayFetch([])(url)).rejects.toThrow(TypeError);
    expect(calls).toBe(0);
  });
}
