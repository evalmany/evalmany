import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import {
  type Cassette,
  type CassetteEntry,
  type CassetteResponse,
  recordingFetch,
  replayFetch,
} from '../src/index.js';
import { readCassette, writeCassette } from '../src/node/index.js';

type Shape =
  | 'reversed-entries'
  | 'reversed-responses'
  | 'object-subclass'
  | 'toJSON'
  | 'getter'
  | 'non-finite'
  | 'cycle';

const refusals = JSON.parse(
  readFileSync(new URL('../../../spec/fixtures/replay/plain-inputs.json', import.meta.url), 'utf8'),
) as { shape: Shape; path: string }[];

class Reversed<T> extends Array<T> {
  override [Symbol.iterator]() {
    return this.toReversed().values();
  }
}

class SeedEntry {
  constructor(
    readonly request: CassetteEntry['request'],
    readonly responses: CassetteResponse[],
  ) {}
}

function invalidCassette(shape: Shape, touched: () => void): Cassette {
  const request = { method: 'GET', url: 'https://model.test/' };
  const reply = { status: 200, body: 'seed' };
  const row = { request, responses: [reply] };
  switch (shape) {
    case 'reversed-entries':
      return new Reversed<CassetteEntry>(row);
    case 'reversed-responses':
      return [{ request, responses: new Reversed(reply, { status: 200, body: 'second' }) }];
    case 'object-subclass':
      return [new SeedEntry(request, [reply])];
    case 'toJSON':
      Object.defineProperty(request, 'toJSON', {
        value: () => {
          touched();
          row.request = { method: request.method, url: request.url };
          request.url = 'https://model.test/detached';
          return row.request;
        },
      });
      break;
    case 'getter':
      Object.defineProperty(reply, 'body', {
        enumerable: true,
        get: () => {
          touched();
          return 'seed';
        },
      });
      break;
    case 'non-finite':
      return [{ request, responses: [{ status: 200, body: Number.POSITIVE_INFINITY }] }];
    case 'cycle': {
      const rows: unknown[] = [];
      rows.push({ request, responses: [{ status: 200, body: rows }] });
      return rows as Cassette;
    }
  }
  return [row];
}

it.each(refusals)('refuses $shape before invoking any caller code', ({ shape, path }) => {
  const touched = vi.fn();
  const upstream = vi.fn(async () => Response.json('live'));
  const save = vi.fn();
  for (const factory of [
    replayFetch,
    (rows: Cassette) => recordingFetch(upstream, rows, { save }),
    (rows: Cassette) => recordingFetch(upstream, rows, { mode: 'auto', save }),
  ]) {
    expect(() => factory(invalidCassette(shape, touched))).toThrow(
      expect.objectContaining({
        name: 'TypeError',
        message: expect.stringContaining(path),
      }),
    );
  }
  expect(touched).not.toHaveBeenCalled();
  expect(upstream).not.toHaveBeenCalled();
  expect(save).not.toHaveBeenCalled();
});

it('accepts a null-prototype object as plain JSON, as the file writer does', async () => {
  const body = Object.assign(Object.create(null) as Record<string, unknown>, { a: 1 });
  const url = 'https://model.test/';
  const replay = replayFetch([
    { request: { method: 'POST', url, body }, responses: [{ status: 200, body: 'seed' }] },
  ]);
  const response = await replay(url, { method: 'POST', body: '{"a":1}' });
  expect(await response.json()).toBe('seed');
});

const fixture = JSON.parse(
  readFileSync(
    new URL('../../../spec/fixtures/replay/seeded-append.json', import.meta.url),
    'utf8',
  ),
) as {
  url: string;
  alpha: { prompt: string };
  bravo: { prompt: string };
  seed: { status: number; body: string };
  live: { status: number; body: string };
  extra: { label: string };
  afterFirstCapture: Record<'record' | 'auto', string[]>;
  cases: { alias: 'responses' | 'request.body' }[];
};

it.each(
  fixture.cases.flatMap(({ alias }) =>
    (['record', 'auto'] as const).map((mode) => ({ alias, mode })),
  ),
)('isolates aliased $alias in $mode after reopening', async ({ alias, mode }) => {
  const { url, seed, live, extra } = fixture;
  const expected = fixture.afterFirstCapture[mode];
  const bravo = { request: { method: 'POST', url, body: fixture.bravo }, responses: [seed], extra };
  const alpha = {
    request: { method: 'POST', url, body: alias === 'request.body' ? bravo : fixture.alpha },
    responses: alias === 'responses' ? bravo.responses : [seed],
  };
  const cassette: Cassette = [alpha, bravo];
  const post = (body: unknown): RequestInit => ({ method: 'POST', body: JSON.stringify(body) });
  const alphaInit = post(alpha.request.body);
  const bravoInit = post(bravo.request.body);
  const root = mkdtempSync(join(tmpdir(), 'replay-seeded-append-'));
  const path = join(root, 'cassette.json');
  try {
    const upstream = vi.fn<typeof fetch>(async (input, init) => {
      expect(await new Request(input, init).json()).toEqual(fixture.bravo);
      return Response.json(live.body, { status: live.status });
    });
    let saved = Promise.withResolvers<void>();
    const save = vi.fn((changed: Cassette) => {
      try {
        expect(changed).toBe(cassette);
        writeCassette(path, changed);
      } finally {
        saved.resolve();
      }
    });
    const record = recordingFetch(upstream, cassette, { mode, save });
    expect(cassette[1]).toBe(bravo);
    if (mode === 'auto') {
      expect(await (await record(url, bravoInit)).json()).toBe(seed.body);
      expect(cassette[1]).toBe(bravo);
    }
    expect(await (await record(url, bravoInit)).json()).toBe(live.body);
    await saved.promise;
    expect(upstream).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledTimes(1);

    const reopened = readCassette(path);
    const replay = replayFetch(reopened);
    if (alias === 'request.body') {
      const altered = await replay(url, post({ ...bravo, responses: reopened[1]?.responses }));
      expect(altered.status, await altered.text()).toBe(404);
    }
    expect(await (await replay(url, alphaInit)).json()).toBe(seed.body);
    const exhausted = await replay(url, alphaInit);
    expect(exhausted.status, await exhausted.text()).toBe(404);
    for (const body of expected) expect(await (await replay(url, bravoInit)).json()).toBe(body);
    expect((await replay(url, bravoInit)).status).toBe(404);
    expect(reopened.map((entry) => entry.responses.length)).toEqual([1, expected.length]);
    expect(reopened[1]).toMatchObject({ extra });

    expect(cassette[0]).toBe(alpha);
    expect(cassette[1]).not.toBe(bravo);
    expect(cassette[1]?.responses).not.toBe(bravo.responses);
    expect(cassette[1]?.responses[0]).not.toBe(seed);
    expect(cassette[1]?.responses[0]).toEqual(mode === 'auto' ? seed : live);
    expect(bravo.responses).toEqual([seed]);

    const owned = cassette[1];
    const replies = owned?.responses;
    saved = Promise.withResolvers<void>();
    expect(await (await record(url, bravoInit)).json()).toBe(live.body);
    await saved.promise;
    expect(upstream).toHaveBeenCalledTimes(2);
    expect(save).toHaveBeenCalledTimes(2);
    expect(cassette[1]).toBe(owned);
    expect(cassette[1]?.responses).toBe(replies);
    expect(replies).toHaveLength(expected.length + 1);

    if (alias === 'request.body') {
      upstream.mockImplementationOnce(async () => Response.json('answer-alpha'));
      if (mode === 'auto') expect(await (await record(url, alphaInit)).json()).toBe(seed.body);
      expect(await (await record(url, alphaInit)).json()).toBe('answer-alpha');
    }
    await record.close();
    if (alias === 'request.body') {
      const final = replayFetch(readCassette(path));
      if (mode === 'auto') expect(await (await final(url, alphaInit)).json()).toBe(seed.body);
      expect(await (await final(url, alphaInit)).json()).toBe('answer-alpha');
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
