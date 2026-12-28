import type * as Fs from 'node:fs';
import { readdirSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { type Cassette, recordingFetch, replayFetch } from '../src/index.js';
import { cassetteFetch, readCassette, writeCassette } from '../src/node/index.js';
import { tempFolder } from './helpers.js';

const fault = vi.hoisted(() => ({
  write: false,
  rename: false,
  cleanup: false,
  inaccessible: undefined as string | undefined,
}));
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof Fs>();
  return {
    ...fs,
    statSync: (...args: Parameters<typeof Fs.statSync>) => {
      if (args[0] === fault.inaccessible) {
        throw Object.assign(new Error('cassette parent is inaccessible'), { code: 'EACCES' });
      }
      return fs.statSync(...args);
    },
    writeFileSync: (...args: Parameters<typeof Fs.writeFileSync>) => {
      if (fault.write) {
        fs.writeFileSync(args[0], '[partial', args[2]);
        throw new Error('injected full disk');
      }
      return fs.writeFileSync(...args);
    },
    renameSync: (...args: Parameters<typeof Fs.renameSync>) => {
      if (fault.rename) throw new Error('injected rename failure');
      return fs.renameSync(...args);
    },
    unlinkSync: (...args: Parameters<typeof Fs.unlinkSync>) => {
      if (fault.cleanup) throw new Error('injected cleanup failure');
      return fs.unlinkSync(...args);
    },
  };
});

afterEach(() => {
  fault.write = false;
  fault.rename = false;
  fault.cleanup = false;
  fault.inaccessible = undefined;
});

it('uses live fetch when the cassette parent is inaccessible', async () => {
  const path = join(tempFolder('evalmany-cassette-restricted-'), 'restricted', 'cassette.json');
  fault.inaccessible = path;
  const fetch = cassetteFetch({ mode: 'live', path, fetch: async () => Response.json('live') });
  expect(await (await fetch('https://model.test/')).json()).toBe('live');
  await fetch.close();
});

function target(): { folder: string; path: string } {
  const folder = tempFolder('evalmany-atomic-cassette-');
  const path = join(folder, 'cassette.json');
  writeCassette(path, []);
  return { folder, path };
}

it('keeps the previous cassette and removes a partial temporary write', () => {
  const { folder, path } = target();
  fault.write = true;
  expect(() => writeCassette(path, [])).toThrow('injected full disk');
  expect(readFileSync(path, 'utf8')).toBe(
    `${JSON.stringify({ version: 1, entries: [] }, null, 2)}\n`,
  );
  expect(readdirSync(folder)).toEqual(['cassette.json']);
});

it('keeps the previous cassette when replacement fails', () => {
  const { folder, path } = target();
  fault.rename = true;
  expect(() => writeCassette(path, [])).toThrow('injected rename failure');
  expect(readFileSync(path, 'utf8')).toBe(
    `${JSON.stringify({ version: 1, entries: [] }, null, 2)}\n`,
  );
  expect(readdirSync(folder)).toEqual(['cassette.json']);
});

it('reports a leftover temporary file when cleanup fails', () => {
  const { folder, path } = target();
  fault.write = true;
  fault.cleanup = true;
  let caught: unknown;
  try {
    writeCassette(path, []);
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(Error);
  expect((caught as Error).message).toContain('temporary cassette');
  expect((caught as Error).cause).toBeInstanceOf(Error);
  expect(((caught as Error).cause as Error).message).toBe('injected full disk');
  const leftover = readdirSync(folder).find((name) => name !== 'cassette.json');
  expect(leftover).toBeDefined();
  expect((caught as Error).message).toContain(join(folder, leftover as string));
  expect(readFileSync(path, 'utf8')).toBe(
    `${JSON.stringify({ version: 1, entries: [] }, null, 2)}\n`,
  );
});

it('keeps the atomic write error and cleanup path when a file-backed close fails', async () => {
  const { folder, path } = target();
  const record = cassetteFetch({ mode: 'record', path });
  fault.rename = true;
  fault.cleanup = true;
  const failure: unknown = await record.close().catch((caught: unknown) => caught);
  expect(failure).toBeInstanceOf(Error);
  const error = failure as Error;
  const original = error.cause instanceof Error ? error.cause : error;
  const leftover = readdirSync(folder).find((name) => name !== 'cassette.json');
  expect(leftover).toBeDefined();
  expect(original.message).toContain(join(realpathSync.native(folder), leftover as string));
  expect((original.cause as Error).message).toBe('injected rename failure');
  expect(readCassette(path)).toEqual([]);
  await expect(record.close()).rejects.toBe(failure);
});

for (const body of [() => 'not JSON', Symbol('not JSON'), { nested: undefined }, 1n]) {
  it(`rejects unsupported response JSON (${typeof body}) without replacing a cassette`, () => {
    const { folder, path } = target();
    const previous = readFileSync(path);
    const cassette = [
      {
        request: { method: 'GET', url: 'https://model.test/v1' },
        responses: [{ status: 200, body }],
      },
    ];
    expect(() => replayFetch(cassette)).toThrow(TypeError);
    expect(() => writeCassette(path, cassette)).toThrow(TypeError);
    expect(readFileSync(path)).toEqual(previous);
    expect(readdirSync(folder)).toEqual(['cassette.json']);
  });
}

it('keeps overflow numbers, escaped lone surrogates, and repeated references as response JSON', async () => {
  const { path } = target();
  const shared = { value: 1 };
  const body = { overflow: Infinity, nan: NaN, lone: '\ud800', first: shared, second: shared };
  const cassette = [
    {
      request: { method: 'GET', url: 'https://model.test/v1' },
      responses: [{ status: 200, body }],
    },
  ];
  writeCassette(path, cassette);
  const saved = readCassette(path);
  expect(await (await replayFetch(saved)('https://model.test/v1')).text()).toBe(
    JSON.stringify(body),
  );
});

it.each(['method', 'body', 'request', 'nested number'] as const)(
  'refuses an invisible or invalid request field: %s',
  (field) => {
    const { path } = target();
    const previous = readFileSync(path);
    const request = { method: 'POST', url: 'https://model.test/v1' };
    const entry = { request, responses: [{ status: 200, body: 'reply' }] };
    if (field === 'request') {
      Object.defineProperty(entry, 'request', { enumerable: false });
    } else if (field === 'nested number') {
      Object.assign(request, { body: { n: Infinity } });
    } else {
      Object.defineProperty(request, field, {
        enumerable: false,
        value: field === 'method' ? 'POST' : Infinity,
      });
    }
    const expected = field === 'nested number' ? /\.request/ : new RegExp(`\\.${field}\\b`);
    const upstream = vi.fn<typeof fetch>();
    const save = vi.fn();
    expect(() => replayFetch([entry])).toThrow(expected);
    expect(() => recordingFetch(upstream, [entry], { save })).toThrow(expected);
    expect(() => writeCassette(path, [entry])).toThrow(expected);
    expect(upstream).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
    expect(readFileSync(path)).toEqual(previous);
  },
);

it('still writes a stable own enumerable request getter', () => {
  const { path } = target();
  const request = {
    get method() {
      return 'GET';
    },
    url: 'https://model.test/v1',
  };
  writeCassette(path, [{ request, responses: [{ status: 200, body: 'reply' }] }]);
  expect(readCassette(path)[0]?.request).toEqual({ method: 'GET', url: 'https://model.test/v1' });
});

it('does not brand an exception from a writer serialization hook', () => {
  const { path } = target();
  const previous = readFileSync(path);
  const failure = new TypeError('user hook');
  const keys = Reflect.ownKeys(failure);
  const body = { answer: 'original' };
  const hook = () => {
    throw failure;
  };
  Object.defineProperty(body, 'toJSON', { value: hook });
  let caught: unknown;
  try {
    writeCassette(path, [
      {
        request: { method: 'GET', url: 'https://model.test/v1' },
        responses: [{ status: 200, body }],
      },
    ]);
  } catch (error) {
    caught = error;
  }
  expect(caught).toBe(failure);
  expect(Reflect.ownKeys(failure)).toEqual(keys);
  expect(readFileSync(path)).toEqual(previous);
});

it('rejects cyclic response JSON before replacing a cassette', () => {
  const { path } = target();
  const previous = readFileSync(path);
  const body: unknown[] = [];
  body.push(body);
  expect(() =>
    writeCassette(path, [
      {
        request: { method: 'GET', url: 'https://model.test/v1' },
        responses: [{ status: 200, body }],
      },
    ]),
  ).toThrow(TypeError);
  expect(readFileSync(path)).toEqual(previous);
});

for (const [name, replacement] of [
  ['omitted', undefined],
  ['changed', { answer: 'changed' }],
] as const) {
  it(`keeps the previous file when a hidden toJSON makes a response ${name}`, () => {
    const { folder, path } = target();
    const previous = readFileSync(path);
    const body = { answer: 'original' };
    Object.defineProperty(body, 'toJSON', {
      enumerable: false,
      value: () => replacement,
    });
    const cassette = [
      {
        request: { method: 'GET', url: 'https://model.test/v1' },
        responses: [{ status: 200, body }],
      },
    ];
    expect(() => writeCassette(path, cassette)).toThrow(TypeError);
    expect(readFileSync(path)).toEqual(previous);
    expect(readCassette(path)).toEqual([]);
    expect(readdirSync(folder)).toEqual(['cassette.json']);
  });
}

it('compares serialized metadata too, not only response bodies', () => {
  const { path } = target();
  const previous = readFileSync(path);
  const metadata = { label: 'original' };
  Object.defineProperty(metadata, 'toJSON', {
    value: () => ({ label: 'changed' }),
  });
  const cassette = [
    {
      request: { method: 'GET', url: 'https://model.test/v1' },
      responses: [{ status: 200, body: 'reply' }],
      metadata,
    },
  ];
  expect(() => writeCassette(path, cassette)).toThrow(TypeError);
  expect(readFileSync(path)).toEqual(previous);
});

for (const mode of ['record', 'auto', 'replay'] as const) {
  for (const changed of [false, true]) {
    it(`${mode} refuses hidden response hooks before upstream or save, changed=${changed}`, () => {
      const { path } = target();
      const previous = readFileSync(path);
      const body = { answer: 'original' };
      Object.defineProperty(body, 'toJSON', {
        value: () => (changed ? { answer: 'changed' } : undefined),
      });
      const cassette: Cassette = [
        {
          request: { method: 'GET', url: 'https://model.test/v1' },
          responses: [{ status: 200, body }],
        },
      ];
      let calls = 0;
      let saves = 0;
      expect(() =>
        mode === 'replay'
          ? replayFetch(cassette)
          : recordingFetch(
              async () => {
                calls++;
                return Response.json('next');
              },
              cassette,
              {
                mode,
                save: (entries) => {
                  saves++;
                  writeCassette(path, entries);
                },
              },
            ),
      ).toThrow(/plain JSON/);
      expect(calls).toBe(0);
      expect(saves).toBe(0);
      expect(readFileSync(path)).toEqual(previous);
    });
  }
}

for (const omitted of [false, true]) {
  it(`compares serialization against a pre-hook snapshot, omitted=${omitted}`, () => {
    const { path } = target();
    const previous = readFileSync(path);
    const body = { answer: 'original' };
    const cassette: Cassette = [
      {
        request: { method: 'GET', url: 'https://model.test/v1' },
        responses: [{ status: 200, body }],
      },
    ];
    Object.defineProperty(body, 'toJSON', {
      value: () => {
        if (omitted) {
          const response = cassette[0]?.responses[0];
          if (response !== undefined) Reflect.deleteProperty(response, 'body');
          return undefined;
        }
        body.answer = 'changed';
        return { answer: 'changed' };
      },
    });
    expect(() => writeCassette(path, cassette)).toThrow(/serialization|body is missing/);
    expect(readFileSync(path)).toEqual(previous);
    expect(readCassette(path)).toEqual([]);
  });
}

for (const returned of ['original', 'changed'] as const) {
  for (const mode of ['record', 'replay', 'write'] as const) {
    it(`${mode} refuses a hook that mutates aliased response data, returned=${returned}`, () => {
      const { path } = target();
      const previous = readFileSync(path);
      const body = { answer: 'original' };
      Object.defineProperty(body, 'toJSON', {
        value: () => {
          body.answer = 'changed';
          return { answer: returned };
        },
      });
      const cassette: Cassette = [
        {
          request: { method: 'POST', url: 'https://model.test/v1', body },
          responses: [{ status: 200, body }],
        },
      ];
      expect(() => {
        if (mode === 'write') writeCassette(path, cassette);
        else if (mode === 'replay') replayFetch(cassette);
        else recordingFetch(async () => Response.json('unused'), cassette);
      }).toThrow(mode === 'write' ? /serialization/ : /plain JSON/);
      expect(readFileSync(path)).toEqual(previous);
    });
  }
}
