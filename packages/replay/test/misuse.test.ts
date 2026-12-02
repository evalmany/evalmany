import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineEval, runEval } from '@trialkit/core';
import { expect, it, vi } from 'vitest';
import { recordingFetch, replayFetch } from '../src/index.js';
import { readCassette, writeCassette } from '../src/node/index.js';

it.each(['credential', 'body', 'cassette'] as const)(
  'classifies replay %s refusal as misuse, not quality',
  async (kind) => {
    const replay = replayFetch([]);
    const result = await runEval(
      defineEval({
        name: 'replay misuse',
        dataset: { cases: [{ id: 'one', input: '' }] },
        task: async () => {
          if (kind === 'cassette') {
            replayFetch([
              {
                request: { method: 'GET', url: 'https://model.test/' },
                responses: [{ status: 200, body: Number.POSITIVE_INFINITY }],
              },
            ]);
          }
          await replay(
            kind === 'credential' ? 'https://model.test/?token=hidden' : 'https://model.test/',
            kind === 'body' ? { method: 'POST', body: new Blob(['x']) } : undefined,
          );
          return '';
        },
        scorers: [{ name: 'ok', version: '1', score: () => ({ value: 1, pass: true }) }],
      }),
    );
    expect(result.cases[0]).toMatchObject({ outcome: 'error', failures: 0, errors: 1 });
    expect(result.cases[0]?.trials[0]).toMatchObject({ outcome: 'error', errorClass: 'misuse' });
  },
);

it.each(['record', 'auto', 'replay'] as const)(
  'classifies a consumed Request body as %s misuse without consuming a seed',
  async (mode) => {
    const url = 'https://model.test/';
    const rows = [
      { request: { method: 'POST', url, text: 'a' }, responses: [{ status: 200, body: 'seed' }] },
    ];
    const upstream = vi.fn<typeof globalThis.fetch>(async () => Response.json('live'));
    const fetch = mode === 'replay' ? replayFetch(rows) : recordingFetch(upstream, rows, { mode });
    const used = new Request(url, { method: 'POST', body: 'a' });
    await used.text();
    let refusal: unknown;
    const result = await runEval(
      defineEval({
        name: 'Fetch preflight misuse',
        dataset: { cases: [{ id: 'one', input: '' }] },
        task: async () => {
          try {
            await fetch(used);
          } catch (error) {
            refusal = error;
            throw error;
          }
          return '';
        },
        scorers: [{ name: 'ok', version: '1', score: () => ({ value: 1, pass: true }) }],
      }),
    );
    expect(result.cases[0]).toMatchObject({ outcome: 'error', failures: 0, errors: 1 });
    expect(result.cases[0]?.trials[0]?.errorClass).toBe('misuse');
    expect(refusal).toHaveProperty('cause', expect.any(TypeError));
    expect(upstream).not.toHaveBeenCalled();
    expect(await (await fetch(url, { method: 'POST', body: 'a' })).json()).toBe(
      mode === 'record' ? 'live' : 'seed',
    );
  },
);

it.each(['record', 'auto', 'replay'] as const)(
  'uses native header validation and getter ordering in %s before consuming a seed',
  async (mode) => {
    const url = 'https://model.test/';
    const rows = [{ request: { method: 'GET', url }, responses: [{ status: 200, body: 'seed' }] }];
    const upstream = vi.fn<typeof globalThis.fetch>(async () => Response.json('live'));
    const fetch = mode === 'replay' ? replayFetch(rows) : recordingFetch(upstream, rows, { mode });
    const appError = new TypeError('app header iterator');
    const late = vi.fn(() => {
      throw appError;
    });
    const invalid = [
      { 'not a token': 'x' },
      { [Symbol.iterator]: () => 3 },
      [
        ['first', '\u0100'],
        ['later', { toString: late }],
      ],
    ] as NonNullable<RequestInit['headers']>[];
    for (const headers of invalid) {
      let native: unknown;
      try {
        new Headers(headers);
      } catch (error) {
        native = error;
      }
      expect(native).toBeInstanceOf(TypeError);
      await expect(fetch(url, { headers })).rejects.toStrictEqual(native);
    }
    expect(late).not.toHaveBeenCalled();
    const headers = {
      [Symbol.iterator]() {
        throw appError;
      },
    } as unknown as NonNullable<RequestInit['headers']>;
    await expect(fetch(url, { headers })).rejects.toBe(appError);
    expect(upstream).not.toHaveBeenCalled();
    expect(await (await fetch(url)).json()).toBe(mode === 'record' ? 'live' : 'seed');
  },
);

it('does not brand an arbitrary upstream TypeError as misuse', async () => {
  const record = recordingFetch(async () => {
    throw new TypeError('app task error');
  }, []);
  const result = await runEval(
    defineEval({
      name: 'upstream',
      dataset: { cases: [{ id: 'one', input: '' }] },
      task: async () => {
        await record('https://model.test/');
        return '';
      },
      scorers: [{ name: 'ok', version: '1', score: () => ({ value: 1, pass: true }) }],
    }),
  );
  expect(result.cases[0]).toMatchObject({ outcome: 'fail', failures: 1, errors: 0 });
});

it.each(['record', 'auto', 'replay'] as const)(
  'classifies unsupported cassette extras as %s setup misuse',
  async (mode) => {
    const upstream = vi.fn<typeof fetch>();
    const save = vi.fn();
    const cassette = [
      {
        request: { method: 'GET', url: 'https://model.test/' },
        responses: [{ status: 200, body: 'reply' }],
        extra: 1n,
      },
    ];
    const result = await runEval(
      defineEval({
        name: 'unsupported cassette extra',
        dataset: { cases: [{ id: 'one', input: '' }] },
        task: () => {
          if (mode === 'replay') replayFetch(cassette);
          else recordingFetch(upstream, cassette, { mode, save });
          return '';
        },
        scorers: [{ name: 'ok', version: '1', score: () => ({ value: 1, pass: true }) }],
      }),
    );
    expect(result.cases[0]).toMatchObject({ outcome: 'error', failures: 0, errors: 1 });
    expect(result.cases[0]?.trials[0]).toMatchObject({ outcome: 'error', errorClass: 'misuse' });
    expect(upstream).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
  },
);

it.each(['version', 'read-path', 'write-path', 'serialization', 'extra'] as const)(
  'classifies cassette file %s validation as misuse',
  async (kind) => {
    const root = mkdtempSync(join(tmpdir(), 'replay-file-misuse-'));
    const path = join(root, 'cassette.json');
    writeCassette(path, []);
    const previous = readFileSync(path);
    let refusal: unknown;
    try {
      const result = await runEval(
        defineEval({
          name: 'cassette file misuse',
          dataset: { cases: [{ id: 'one', input: '' }] },
          task: () => {
            try {
              if (kind === 'version') {
                readCassette(
                  fileURLToPath(
                    new URL('../../../spec/fixtures/replay/version.json', import.meta.url),
                  ),
                );
              } else if (kind === 'read-path') {
                readCassette('');
              } else if (kind === 'write-path') {
                writeCassette('', []);
              } else if (kind === 'extra') {
                const cassette = [
                  {
                    request: { method: 'GET', url: 'https://model.test/' },
                    responses: [{ status: 200, body: 'reply' }],
                    extra: 1n,
                  },
                ];
                writeCassette(path, cassette);
              } else {
                const body = { answer: 'original' };
                Object.defineProperty(body, 'toJSON', {
                  value: () => ({ answer: 'changed' }),
                });
                writeCassette(path, [
                  {
                    request: { method: 'GET', url: 'https://model.test/' },
                    responses: [{ status: 200, body }],
                  },
                ]);
              }
            } catch (error) {
              refusal = error;
              throw error;
            }
            return '';
          },
          scorers: [{ name: 'ok', version: '1', score: () => ({ value: 1, pass: true }) }],
        }),
      );
      expect(refusal).toBeInstanceOf(TypeError);
      expect(result.cases[0]).toMatchObject({ outcome: 'error', failures: 0, errors: 1 });
      expect(result.cases[0]?.trials[0]).toMatchObject({ outcome: 'error', errorClass: 'misuse' });
      expect(readFileSync(path)).toEqual(previous);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);
