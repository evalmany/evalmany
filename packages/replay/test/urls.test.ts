import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { canonicalUrl } from '../src/cassette.js';
import { type Cassette, recordingFetch, replayFetch } from '../src/index.js';
import { readCassette, writeCassette } from '../src/node/index.js';

interface UrlCase {
  url: string;
  canonical: string | null;
  equivalent: string[];
  different: string[];
}

const { cases, nonAsciiHosts, invalid, queryUtf8 } = JSON.parse(
  readFileSync(new URL('../../../spec/fixtures/replay/urls.json', import.meta.url), 'utf8'),
) as {
  cases: UrlCase[];
  nonAsciiHosts: UrlCase[];
  invalid: string[];
  queryUtf8: { url: string; canonical: string; invalid: string[] };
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

it('preserves path carets without changing a WHATWG punycode host', async () => {
  // Doubling the tilde makes this A-label invalid in Node 22.
  const url = 'https://xn--a~-cja.test/a^b';
  const cassette: Cassette = [];
  const record = recordingFetch(async () => Response.json('reply'), cassette);
  await (await record(url)).text();
  await record.close();
  expect(cassette[0]?.request.url).toBe(url);
  expect(await (await replayFetch(cassette)(url)).json()).toBe('reply');
});

it('keeps a literal path caret when the runtime URL parser escapes it', () => {
  // Node 22 keeps `^`; other runtimes write `%5E`. Stub the escaping parser to test both.
  const escapeCaret = (text: string) => text.replaceAll('^', '%5E');
  class EscapingUrl extends URL {}
  for (const name of ['href', 'pathname'] as const) {
    const read = Object.getOwnPropertyDescriptor(URL.prototype, name)?.get as () => string;
    Object.defineProperty(EscapingUrl.prototype, name, {
      get(this: URL) {
        return escapeCaret(read.call(this));
      },
    });
  }
  vi.stubGlobal('URL', EscapingUrl);
  try {
    expect(canonicalUrl('https://model.test/a^b?q=^')).toBe('https://model.test/a^b?q=%5E');
    expect(canonicalUrl('https://model.test/a%5Eb')).toBe('https://model.test/a%5Eb');
  } finally {
    vi.unstubAllGlobals();
  }
});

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

it('refuses invalid query octets without consuming the genuine U+FFFD reply', async () => {
  const url = new URL(queryUtf8.url);
  const cassette: Cassette = [];
  const upstream: typeof globalThis.fetch = async (input) => {
    expect(new Request(input).url).toBe(url.href);
    return Response.json('genuine');
  };
  const dir = mkdtempSync(join(tmpdir(), 'replay-query-'));
  const path = join(dir, 'cassette.json');
  try {
    const record = recordingFetch(upstream, cassette);
    for (const invalidUrl of queryUtf8.invalid) {
      await expect(record(invalidUrl)).rejects.toThrow('query must be UTF-8');
    }
    expect(await (await record(url)).json()).toBe('genuine');
    await record.close();
    expect(cassette[0]?.request.url).toBe(queryUtf8.canonical);
    writeCassette(path, cassette);
    const seed = readCassette(path);
    const replay = replayFetch(seed);
    const auto = recordingFetch(
      async () => {
        throw new Error('auto should serve the genuine seed');
      },
      seed,
      { mode: 'auto' },
    );
    for (const fetch of [replay, auto]) {
      for (const invalidUrl of [...queryUtf8.invalid].reverse()) {
        await expect(fetch(invalidUrl)).rejects.toThrow('query must be UTF-8');
      }
      expect(await (await fetch(url)).json()).toBe('genuine');
    }
    await auto.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it('refuses ambiguous old query keys at every cassette boundary', () => {
  const cassette: Cassette = [
    { request: { method: 'GET', url: queryUtf8.url }, responses: [{ status: 200, body: 'old' }] },
  ];
  const dir = mkdtempSync(join(tmpdir(), 'replay-query-legacy-'));
  const path = join(dir, 'cassette.json');
  try {
    writeFileSync(path, JSON.stringify({ version: 1, entries: cassette }));
    for (const operation of [
      () => readCassette(path),
      () => writeCassette(path, cassette),
      () => replayFetch(cassette),
      () => recordingFetch(globalThis.fetch, cassette, { mode: 'auto' }),
    ]) {
      expect(operation).toThrow(/request\.url .*re-record from an empty cassette/);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
