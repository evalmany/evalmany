import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isInfrastructureError } from '@evalmany/core';
import { expect, it, vi } from 'vitest';
import { recordingFetch, replayFetch } from '../src/index.js';
import {
  type CassetteFetchOptions,
  cassetteFetch,
  readCassette,
  writeCassette,
} from '../src/node/index.js';
import { tempFolder } from './helpers.js';

type Setup = {
  mode: CassetteFetchOptions['mode'];
  file: 'seeded' | 'longer' | 'missing' | 'invalid';
} & ({ replies: string[]; calls: number } | { error: string });

const { cases: setup, fileAdvice } = JSON.parse(
  readFileSync(new URL('../../../spec/fixtures/replay/setup.json', import.meta.url), 'utf8'),
) as { cases: Setup[]; fileAdvice: string };
const temporary = tempFolder('evalmany-cassette-fetch-');
const url = 'https://model.test/';

function setupFile(path: string, file: Setup['file']) {
  const other = {
    request: { method: 'GET', url: `${url}other` },
    responses: [{ status: 200, body: 'kept' }],
  };
  if (file === 'seeded' || file === 'longer') {
    const seed = file === 'longer' ? ['saved', 'stale'] : ['saved'];
    writeCassette(path, [
      { request: { method: 'GET', url }, responses: seed.map((body) => ({ status: 200, body })) },
      other,
    ]);
    return [other];
  }
  if (file === 'invalid') {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, '{');
  }
  return [];
}

it.each(setup)('$mode with a $file file', async (row) => {
  const path = join(temporary, `${row.mode}-${row.file}`, 'cassette.json');
  const untouched = setupFile(path, row.file);
  const contents = () => (existsSync(path) ? readFileSync(path, 'utf8') : undefined);
  const before = contents();
  const upstream = vi.fn(async () => Response.json('upstream'));
  const options = { mode: row.mode, path, fetch: upstream, hint: 'Run `pnpm record`.' };
  if ('error' in row) {
    expect(() => cassetteFetch(options)).toThrow(row.error);
    expect(upstream).not.toHaveBeenCalled();
    if (row.file === 'missing') {
      expect(() => cassetteFetch(options)).toThrow(TypeError);
      expect(() => cassetteFetch(options)).toThrow(`${fileAdvice} ${options.hint}`);
    }
    return;
  }
  const transport = cassetteFetch(options);
  for (const expected of row.replies) {
    const response = await transport(url);
    if (expected === 'miss') {
      expect(response.status).toBe(404);
      const {
        error: { message },
      } = (await response.json()) as { error: { message: string } };
      expect(message.endsWith(`${fileAdvice} ${options.hint}`)).toBe(true);
    } else {
      expect(await response.json()).toBe(expected);
    }
  }
  expect(upstream).toHaveBeenCalledTimes(row.calls);
  expect(contents()).toBe(before);
  await transport.close();
  if (row.mode === 'record' || row.mode === 'auto') {
    const responses = row.replies.map((body) => ({ status: 200, body }));
    expect(readCassette(path)).toEqual([
      { request: { method: 'GET', url }, responses },
      ...untouched,
    ]);
    writeFileSync(path, 'not rewritten');
    await transport.close();
    expect(readFileSync(path, 'utf8')).toBe('not rewritten');
  } else {
    expect(contents()).toBe(before);
  }
});

it('validates mode, path, and option names without creating a cassette', () => {
  const path = join(temporary, 'unused.json');
  const options = { mode: 'live', path } as const;
  expect(() =>
    cassetteFetch({ ...options, mode: 'append' } as unknown as CassetteFetchOptions),
  ).toThrow(/mode.*append/);
  expect(() => cassetteFetch({ ...options, mode: 'record', path: '' })).toThrow(/path/);
  const typo = { ...options, matchHeader: ['x-tenant'] };
  expect(() => cassetteFetch(typo)).toThrow(/matchHeader/);
  const save = { ...options, save: vi.fn() };
  expect(() => cassetteFetch(save)).toThrow(/save/);
  expect(existsSync(path)).toBe(false);
});

it.each([
  { kind: 'directory', suffix: '', exists: true },
  { kind: 'separator', suffix: '/', exists: true },
  { kind: 'dot', suffix: '/.', exists: true },
  { kind: 'dot-dot', suffix: '/..', exists: true },
  { kind: 'separator after a new name', suffix: '/', exists: false },
  { kind: 'dot-dot after a new name', suffix: '/..', exists: false },
])('rejects a $kind cassette path at setup', ({ kind, suffix, exists }) => {
  const file = join(temporary, `directory-spelling-${kind.replaceAll(' ', '-')}.json`);
  if (exists) writeCassette(file, []);
  const path = suffix === '' ? temporary : `${file}${suffix}`;
  expect(() => cassetteFetch({ mode: 'record', path })).toThrow(/path must name a file/);
  if (exists) expect(readCassette(file)).toEqual([]);
  else expect(existsSync(file)).toBe(false);
});

it('uses the same matching and redaction options for both modes', async () => {
  const path = join(temporary, 'matching.json');
  const matching = { path, matchHeaders: ['x-tenant'], redactQuery: ['token'] };
  const fetch = vi.fn(async () => Response.json('saved'));
  const record = cassetteFetch({ ...matching, mode: 'record', fetch });
  const headers = { 'x-tenant': 'a' };
  expect(await (await record(`${url}?token=first`, { headers })).json()).toBe('saved');
  await record.close();
  expect(readFileSync(path, 'utf8')).not.toContain('first');
  const replay = cassetteFetch({ ...matching, mode: 'replay' });
  expect((await replay(`${url}?token=other`, { headers: { 'x-tenant': 'b' } })).status).toBe(404);
  expect(await (await replay(`${url}?token=other`, { headers })).json()).toBe('saved');
});

it('redacts the named body paths in both modes and validates them in every mode', async () => {
  const path = join(temporary, 'redact-body.json');
  const redactBody = ['metadata.request_id'];
  const send = (transport: typeof fetch, id: string) =>
    transport(url, { method: 'POST', body: JSON.stringify({ metadata: { request_id: id } }) });
  const record = cassetteFetch({
    mode: 'record',
    path,
    redactBody,
    fetch: async () => Response.json('saved'),
  });
  await (await send(record, 'first')).text();
  await record.close();
  expect(readFileSync(path, 'utf8')).not.toContain('first');
  const replay = cassetteFetch({ mode: 'replay', path, redactBody });
  expect(await (await send(replay, 'other')).json()).toBe('saved');
  expect((await send(cassetteFetch({ mode: 'replay', path }), 'other')).status).toBe(404);
  for (const mode of ['replay', 'auto', 'record', 'live'] as const) {
    expect(() => cassetteFetch({ mode, path, redactBody: ['a..b'] })).toThrow(/redactBody.*a\.\.b/);
  }
});

it.each([
  {
    kind: 'invalid-utf8',
    reply: () =>
      new Response(new Uint8Array([0x22, 0xff, 0x22]), {
        headers: { 'content-type': 'application/json' },
      }),
    read: true,
    failure: /not UTF-8/,
  },
  {
    kind: 'unfinished',
    reply: () =>
      new Response(new ReadableStream<Uint8Array>(), {
        headers: { 'content-type': 'text/event-stream' },
      }),
    read: false,
    failure: /fully read/,
  },
])(
  'keeps the existing file after a failed capture: $kind',
  async ({ kind, reply, read, failure }) => {
    const path = join(temporary, `failed-${kind}.json`);
    // Not the writer's format, so any rewrite of the file changes its bytes.
    writeFileSync(path, '{"version":1,"entries":[]}');
    const before = readFileSync(path, 'utf8');
    const transport = cassetteFetch({
      mode: 'record',
      path,
      fetch: async (input) => (String(input).endsWith('/bad') ? reply() : Response.json('ok')),
    });
    await (await transport(url)).text();
    const response = await transport(`${url}bad`);
    if (read) await response.arrayBuffer();
    await expect(transport.close()).rejects.toThrow(failure);
    if (!read) await response.body?.cancel();
    expect(readFileSync(path, 'utf8')).toBe(before);
  },
);

it('starts the errors of a closed or unfinished recorder with cassetteFetch', async () => {
  const closed = cassetteFetch({ mode: 'record', path: join(temporary, 'closed.json') });
  await closed.close();
  await expect(closed(url)).rejects.toThrow(/^cassetteFetch: the recorder is closed/);
  const unfinished = cassetteFetch({
    mode: 'record',
    path: join(temporary, 'named-unfinished.json'),
    fetch: async () =>
      new Response(new ReadableStream<Uint8Array>(), {
        headers: { 'content-type': 'text/event-stream' },
      }),
  });
  const response = await unfinished(url);
  await expect(unfinished.close()).rejects.toThrow(/^cassetteFetch: GET .*not fully read/);
  await response.body?.cancel();
});

it.each([
  { name: 'recordingFetch', make: () => recordingFetch(async () => Response.json('ok'), []) },
  {
    name: 'cassetteFetch',
    make: () =>
      cassetteFetch({
        mode: 'record',
        path: join(temporary, 'request-errors.json'),
        fetch: async () => Response.json('ok'),
      }),
  },
])('starts the request errors of $name with its name', async ({ name, make }) => {
  const used = new Request(url, { method: 'POST', body: 'text' });
  await used.text();
  await expect(make()(used)).rejects.toThrow(new RegExp(`^${name}: the Request body is already`));
  await expect(make()('ftp://model.test/')).rejects.toThrow(
    new RegExp(`^${name}: the request URL`),
  );
});

it.each([
  { name: 'replayFetch', make: () => replayFetch([]) },
  {
    name: 'cassetteFetch',
    make: () => {
      const path = join(temporary, 'replay-errors.json');
      writeCassette(path, []);
      return cassetteFetch({ mode: 'replay', path });
    },
  },
])('starts the replay request errors of $name with its name', async ({ name, make }) => {
  const used = new Request(url, { method: 'POST', body: 'text' });
  await used.text();
  await expect(make()(used)).rejects.toThrow(new RegExp(`^${name}: `));
  await expect(make()('ftp://model.test/')).rejects.toThrow(
    new RegExp(`^${name}: the request URL`),
  );
});

it.each(['cwd', 'linked parent', 'missing linked parent'])(
  'keeps the original target when the %s changes',
  async (kind) => {
    const sourceRoot = join(temporary, `source-${kind}`);
    const otherRoot = join(temporary, `other-${kind}`);
    const nested = kind === 'missing linked parent' ? 'nested' : '';
    const source = join(sourceRoot, nested, 'cassette.json');
    const other = join(otherRoot, nested, 'cassette.json');
    const link = join(temporary, 'current');
    mkdirSync(sourceRoot);
    if (!nested) writeCassette(source, []);
    writeCassette(other, []);
    const cwd = process.cwd();
    try {
      if (kind === 'cwd') process.chdir(sourceRoot);
      else symlinkSync(sourceRoot, link, 'junction');
      const record = cassetteFetch({
        mode: 'record',
        path: kind === 'cwd' ? 'cassette.json' : join(link, nested, 'cassette.json'),
        fetch: async () => Response.json('recorded'),
      });
      expect(await (await record(url)).json()).toBe('recorded');
      if (kind === 'cwd') process.chdir(otherRoot);
      else {
        rmSync(link);
        symlinkSync(otherRoot, link, 'junction');
      }
      const closing = record.close();
      await Promise.all([closing, expect(record(url)).rejects.toThrow(/closed/)]);
    } finally {
      process.chdir(cwd);
      if (kind !== 'cwd' && existsSync(link)) rmSync(link);
    }
    expect(readCassette(source)[0]?.responses).toEqual([{ status: 200, body: 'recorded' }]);
    expect(readCassette(other)).toEqual([]);
  },
);

it('rejects another close before the first close finishes', async () => {
  const path = join(temporary, 'one-close.json');
  const record = cassetteFetch({ mode: 'record', path });
  const first = record.close();
  await expect(record.close()).rejects.toThrow(/already closing/);
  await first;
  await expect(record.close()).resolves.toBeUndefined();
});

it('reports file write failures at close as infrastructure and does not retry them', async () => {
  const parent = join(temporary, 'blocked');
  const path = join(parent, 'cassette.json');
  const fetch = vi.fn(async () => Response.json('live'));
  const record = cassetteFetch({ mode: 'record', path, fetch });
  expect(await (await record(url)).json()).toBe('live');
  writeFileSync(parent, 'not a directory');
  const closing = record.close();
  await expect(closing).rejects.toThrow(/cannot save cassette/);
  expect(isInfrastructureError(await closing.catch((error: unknown) => error))).toBe(true);
  await expect(record.close()).rejects.toBe(await closing.catch((error: unknown) => error));
  await expect(record(url)).rejects.toThrow(/cannot save cassette/);
  expect(fetch).toHaveBeenCalledTimes(1);
});
