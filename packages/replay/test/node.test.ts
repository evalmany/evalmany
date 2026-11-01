import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { type Cassette, recordingFetch, replayFetch } from '../src/index.js';
import { loadCassette, saveCassette } from '../src/node/index.js';
import { ask, entryOf, json, numberedFetch, startServer } from './helpers.js';

const dir = mkdtempSync(join(tmpdir(), 'trialkit-replay-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('saveCassette and loadCassette', () => {
  it('write a cassette as JSON with two spaces of indent and a line feed at the end, and read it back', () => {
    const path = join(dir, 'round-trip.json');
    const cassette: Cassette = [entryOf('a', { reply: 1 }, { reply: 2 }), entryOf('b', 'b1')];

    saveCassette(path, cassette);

    const text = readFileSync(path, 'utf8');
    expect(text).toBe(`${JSON.stringify(cassette, null, 2)}\n`);
    expect(text).toContain('\n  {\n    "request": {');
    expect(loadCassette(path)).toEqual(cassette);
  });

  it('make the missing folders, and replace a file that exists', () => {
    const path = join(dir, 'new', 'folders', 'cassette.json');

    saveCassette(path, [entryOf('a', 'a1')]);
    saveCassette(path, [entryOf('b', 'b1')]);

    expect(loadCassette(path)).toEqual([entryOf('b', 'b1')]);
  });

  it('write an empty cassette, and read it as one', () => {
    const path = join(dir, 'empty.json');

    saveCassette(path, []);

    expect(readFileSync(path, 'utf8')).toBe('[]\n');
    expect(loadCassette(path)).toEqual([]);
  });

  it('refuse a cassette that loadCassette would refuse, and leave the file as it was', () => {
    const path = join(dir, 'kept.json');
    saveCassette(path, [entryOf('a', 'a1')]);

    expect(() =>
      saveCassette(path, [{ request: {}, responses: [] }] as unknown as Cassette),
    ).toThrow('saveCassette: cassette[0].request.method must be an HTTP method');
    expect(() => saveCassette(path, {} as unknown as Cassette)).toThrow(
      'saveCassette: the cassette must be an array of entries, got {}',
    );

    expect(loadCassette(path)).toEqual([entryOf('a', 'a1')]);
  });

  it('refuse a path that is not a non-empty string', () => {
    expect(() => saveCassette('', [])).toThrow(
      'saveCassette: path must be a non-empty string, got ""',
    );
    expect(() => loadCassette(5 as unknown as string)).toThrow(
      'loadCassette: path must be a non-empty string, got 5',
    );
  });

  it('read a file that starts with a byte order mark', () => {
    const path = join(dir, 'bom.json');
    writeFileSync(path, `\uFEFF${JSON.stringify([entryOf('a', 'a1')])}`);

    expect(loadCassette(path)).toEqual([entryOf('a', 'a1')]);
  });

  it('throw, with the path in the message, for a file that does not exist', () => {
    const path = join(dir, 'missing', 'nope.json');

    expect(() => loadCassette(path)).toThrow(`loadCassette: ${path} does not exist`);
  });

  it('throw, with the path in the message, for a file that is not JSON', () => {
    const path = join(dir, 'not-json.json');
    writeFileSync(path, '[{"request":');

    expect(() => loadCassette(path)).toThrow(`loadCassette: ${path} is not valid JSON: `);
  });

  it('throw, with the path and the place in the message, for JSON that is not a cassette', () => {
    const path = join(dir, 'not-a-cassette.json');
    writeFileSync(path, JSON.stringify({ 'sha256:abc': { responses: [] } }));
    const wrongEntry = join(dir, 'wrong-entry.json');
    writeFileSync(wrongEntry, JSON.stringify([entryOf('a', 'a1'), { request: null }]));

    expect(() => loadCassette(path)).toThrow(
      `loadCassette: ${path}: the cassette must be an array of entries, got {"sha256:abc":{"responses":[]}}`,
    );
    expect(() => loadCassette(wrongEntry)).toThrow(
      `loadCassette: ${wrongEntry}: cassette[1].request must be an object, got null`,
    );
  });

  it('throw the error of the file system for a path that is not a file', () => {
    const folder = join(dir, 'a-folder');
    mkdirSync(folder);
    let error: unknown;

    try {
      loadCassette(folder);
    } catch (caught) {
      error = caught;
    }

    // The error is the one of Node.js, with its code. It is not a message of this package.
    expect(error).toMatchObject({ code: 'EISDIR' });
  });
});

describe('recording to a file', () => {
  it('writes the file before the caller gets the response, and a later run replays it with no network', async () => {
    const path = join(dir, 'recorded', 'triage.json');
    const server = await startServer((call, n) => ({
      body: JSON.stringify({ reply: n, echo: JSON.parse(call.body) }),
    }));
    try {
      const cassette: Cassette = [];
      const recording = recordingFetch(globalThis.fetch, cassette, {
        save: () => saveCassette(path, cassette),
      });
      const url = `${server.url}/v1/chat`;

      expect(existsSync(path)).toBe(false);
      const first = await recording(url, { method: 'POST', body: '{"question":"a"}' });
      // The file is there when the call returns: a run that stops now loses nothing.
      expect(loadCassette(path)).toHaveLength(1);
      await first.text();
      await recording(url, { method: 'POST', body: '{"question":"a"}' });
      await recording(url, { method: 'POST', body: '{"question":"b"}' });
      expect(server.calls).toHaveLength(3);
      await server.close();

      // The server is closed. The replay answers from the file.
      const replay = replayFetch(loadCassette(path));
      const answers: unknown[] = [];
      for (const question of ['a', 'a', 'b', 'a']) {
        const response = await replay(url, { method: 'POST', body: JSON.stringify({ question }) });
        answers.push(await response.json());
      }
      expect(answers).toEqual([
        { reply: 1, echo: { question: 'a' } },
        { reply: 2, echo: { question: 'a' } },
        { reply: 3, echo: { question: 'b' } },
        { reply: 1, echo: { question: 'a' } },
      ]);
    } finally {
      await server.close();
    }
  });

  it('keeps the recordings of the calls that came before a failure of save', async () => {
    const path = join(dir, 'save-fails.json');
    const cassette: Cassette = [];
    let saves = 0;
    const fetch = recordingFetch(numberedFetch(), cassette, {
      save: () => {
        if (++saves === 2) throw new Error('disk is full');
        saveCassette(path, cassette);
      },
    });

    await ask(fetch, 'a');
    await expect(ask(fetch, 'b')).rejects.toThrow('disk is full');

    expect(loadCassette(path)).toEqual([entryOf('a', { reply: 1 })]);
  });

  it('does not write a file for a run that records nothing', async () => {
    const path = join(dir, 'nothing.json');
    const cassette: Cassette = [];
    const real = async () => json({ error: 'overloaded' }, { status: 503 });

    await ask(recordingFetch(real, cassette, { save: () => saveCassette(path, cassette) }), 'a');

    expect(existsSync(path)).toBe(false);
  });
});
