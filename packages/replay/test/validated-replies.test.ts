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
