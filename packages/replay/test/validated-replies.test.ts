import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { type Cassette, recordingFetch, replayFetch } from '../src/index.js';
import { readCassette, writeCassette } from '../src/node/index.js';

it('serves only validated seeded data instead of invoking a hidden root-sensitive hook again', async () => {
  const body = { answer: 'saved' };
  const calls: string[] = [];
  Object.defineProperty(body, 'toJSON', {
    value: (key: string) => {
      calls.push(key);
      return { answer: key === 'body' ? 'saved' : 'changed' };
    },
  });
  const rows: Cassette = [
    { request: { method: 'GET', url: 'https://model.test/' }, responses: [{ status: 200, body }] },
  ];
  const root = mkdtempSync(join(tmpdir(), 'replay-validated-'));
  const path = join(root, 'cassette.json');
  try {
    writeCassette(path, rows);
    const replay = replayFetch(rows);
    const auto = recordingFetch(async () => Response.json({ answer: 'live' }), rows, {
      mode: 'auto',
    });
    const count = calls.length;
    for (const fetch of [replay, auto, replayFetch(readCassette(path))]) {
      expect(await (await fetch('https://model.test/')).json()).toEqual({ answer: 'saved' });
    }
    expect(calls).toHaveLength(count);
    expect(await (await auto('https://model.test/')).json()).toEqual({ answer: 'live' });
    expect(rows[0]?.responses).toHaveLength(2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it.each(['record', 'auto'] as const)(
  'uses the validated seeded request key when %s appends a distinct prompt',
  async (mode) => {
    const body = { x: 'alpha' };
    Object.defineProperty(body, 'toJSON', {
      value: (key: string) => ({ x: key === 'body' ? 'alpha' : 'bravo' }),
    });
    const url = 'https://model.test/';
    const rows: Cassette = [
      { request: { method: 'POST', url, body }, responses: [{ status: 200, body: 'seed-alpha' }] },
    ];
    const root = mkdtempSync(join(tmpdir(), 'replay-request-key-'));
    const path = join(root, 'cassette.json');
    try {
      const record = recordingFetch(
        async (input, given) => {
          expect(await new Request(input, given).json()).toEqual({ x: 'bravo' });
          return Response.json('answer-bravo');
        },
        rows,
        { mode, save: () => writeCassette(path, rows) },
      );
      const init = (x: string): RequestInit => ({ method: 'POST', body: JSON.stringify({ x }) });
      expect(await (await record(url, init('bravo'))).json()).toBe('answer-bravo');
      expect(rows).toHaveLength(2);
      for (const cassette of [rows, readCassette(path)]) {
        const replay = replayFetch(cassette);
        expect(await (await replay(url, init('alpha'))).json()).toBe('seed-alpha');
        expect((await replay(url, init('alpha'))).status).toBe(404);
        expect(await (await replay(url, init('bravo'))).json()).toBe('answer-bravo');
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);
