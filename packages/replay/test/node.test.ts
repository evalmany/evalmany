import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { type Cassette, recordingFetch, replayFetch } from '../src/index.js';
import { readCassette, writeCassette } from '../src/node/index.js';
import { ask, entryOf, json, numberedFetch, startServer, tempFolder } from './helpers.js';

const dir = tempFolder('trialkit-replay-');

describe('writeCassette and readCassette', () => {
  it('writes a versioned envelope', () => {
    const path = join(dir, 'versioned.json');
    const cassette = [entryOf('a', 'a1')];
    writeCassette(path, cassette);
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ version: 1, entries: cassette });
    expect(readCassette(path)).toEqual(cassette);
  });

  it('rejects an unsupported cassette version', () => {
    const path = join(dir, 'future.json');
    writeFileSync(path, JSON.stringify({ version: 2, entries: [] }));
    expect(() => readCassette(path)).toThrow(
      `readCassette: ${path}: unsupported cassette version 2`,
    );
  });

  it('write a cassette as JSON with two spaces of indent and a line feed at the end, and read it back', () => {
    const path = join(dir, 'round-trip.json');
    const cassette: Cassette = [entryOf('a', { reply: 1 }, { reply: 2 }), entryOf('b', 'b1')];

    writeCassette(path, cassette);

    const text = readFileSync(path, 'utf8');
    expect(text).toBe(`${JSON.stringify({ version: 1, entries: cassette }, null, 2)}\n`);
    expect(text).toContain('\n    {\n      "request": {');
    expect(readCassette(path)).toEqual(cassette);
  });

  it('writes -0 as 0 and non-finite response numbers as null', () => {
    const path = join(dir, 'doubles.json');
    const cassette: Cassette = [entryOf('a', { zero: -0, huge: Number.POSITIVE_INFINITY })];

    writeCassette(path, cassette);

    expect(readCassette(path)).toEqual([entryOf('a', { zero: 0, huge: null })]);
  });

  it('reads overflowing response numbers as plain null values', async () => {
    const path = join(dir, 'overflow.json');
    const entries = [entryOf('a', { huge: null })];
    const text = JSON.stringify({ version: 1, entries }).replace('"huge":null', '"huge":1e400');
    writeFileSync(path, text);

    const cassette = readCassette(path);
    expect(cassette).toEqual(entries);
    expect(await (await ask(replayFetch(cassette), 'a')).json()).toEqual({ huge: null });
  });

  it('make the missing folders, and replace a file that exists', () => {
    const path = join(dir, 'new', 'folders', 'cassette.json');

    writeCassette(path, [entryOf('a', 'a1')]);
    writeCassette(path, [entryOf('b', 'b1')]);

    expect(readCassette(path)).toEqual([entryOf('b', 'b1')]);
  });

  it('write an empty cassette, and read it as one', () => {
    const path = join(dir, 'empty.json');

    writeCassette(path, []);

    expect(readFileSync(path, 'utf8')).toBe(
      `${JSON.stringify({ version: 1, entries: [] }, null, 2)}\n`,
    );
    expect(readCassette(path)).toEqual([]);
  });

  it('refuse a cassette that readCassette would refuse, and leave the file as it was', () => {
    const path = join(dir, 'kept.json');
    writeCassette(path, [entryOf('a', 'a1')]);

    expect(() =>
      writeCassette(path, [{ request: {}, responses: [] }] as unknown as Cassette),
    ).toThrow('writeCassette: cassette[0].request.method must be an HTTP method');
    expect(() => writeCassette(path, {} as unknown as Cassette)).toThrow(
      'writeCassette: the cassette must be an array of entries, got {}',
    );

    expect(readCassette(path)).toEqual([entryOf('a', 'a1')]);
  });

  it('refuse a path that is not a non-empty string', () => {
    expect(() => writeCassette('', [])).toThrow(
      'writeCassette: path must be a non-empty string, got ""',
    );
    expect(() => readCassette(5 as unknown as string)).toThrow(
      'readCassette: path must be a non-empty string, got 5',
    );
  });

  it('read a file that starts with a byte order mark', () => {
    const path = join(dir, 'bom.json');
    writeFileSync(path, `\uFEFF${JSON.stringify({ version: 1, entries: [entryOf('a', 'a1')] })}`);

    expect(readCassette(path)).toEqual([entryOf('a', 'a1')]);
  });

  // Only a mark at the start of the file is a byte order mark. In a value, U+FEFF is part of the text.
  it('keep a U+FEFF that is inside a value', () => {
    const path = join(dir, 'bom-inside.json');
    const cassette: Cassette = [entryOf('a', { text: 'a\uFEFFb' })];
    writeCassette(path, cassette);

    expect(readCassette(path)).toEqual(cassette);
  });

  it('throw, with the path in the message, for a file that does not exist', () => {
    const path = join(dir, 'missing', 'nope.json');

    expect(() => readCassette(path)).toThrow(`readCassette: ${path} does not exist`);
  });

  it('throw, with the path in the message, for a file that is not JSON', () => {
    const path = join(dir, 'not-json.json');
    writeFileSync(path, '[{"request":');

    expect(() => readCassette(path)).toThrow(`readCassette: ${path} is not valid JSON: `);
  });

  it('keep the error of the file system, and the error of the parser, as the cause', () => {
    const causeOf = (path: string): unknown => {
      try {
        readCassette(path);
      } catch (caught) {
        return caught instanceof Error ? caught.cause : 'not an error';
      }
      return 'did not throw';
    };
    const broken = join(dir, 'cause-not-json.json');
    writeFileSync(broken, '[{"request":');

    expect(causeOf(join(dir, 'missing', 'cause.json'))).toMatchObject({ code: 'ENOENT' });
    expect(causeOf(broken)).toBeInstanceOf(SyntaxError);
  });

  it('throw, with the path and the place in the message, for JSON that is not a cassette', () => {
    const path = join(dir, 'not-a-cassette.json');
    writeFileSync(path, JSON.stringify({ 'sha256:abc': { responses: [] } }));
    // A bare array is no cassette file: no release wrote one.
    const bare = join(dir, 'bare-array.json');
    writeFileSync(bare, JSON.stringify([entryOf('a', 'a1')]));
    const notAnArray = join(dir, 'entries-not-an-array.json');
    writeFileSync(notAnArray, JSON.stringify({ version: 1, entries: {} }));
    const wrongEntry = join(dir, 'wrong-entry.json');
    writeFileSync(
      wrongEntry,
      JSON.stringify({ version: 1, entries: [entryOf('a', 'a1'), { request: null }] }),
    );

    expect(() => readCassette(path)).toThrow(
      `readCassette: ${path}: unsupported cassette version undefined`,
    );
    expect(() => readCassette(bare)).toThrow(
      `readCassette: ${bare}: unsupported cassette version undefined`,
    );
    expect(() => readCassette(notAnArray)).toThrow(
      `readCassette: ${notAnArray}: the cassette must be an array of entries, got {}`,
    );
    expect(() => readCassette(wrongEntry)).toThrow(
      `readCassette: ${wrongEntry}: cassette[1].request must be an object, got null`,
    );
  });

  it('throw the error of the file system for a path that is not a file', () => {
    const folder = join(dir, 'a-folder');
    mkdirSync(folder);
    let error: unknown;

    try {
      readCassette(folder);
    } catch (caught) {
      error = caught;
    }

    // The error is the one of Node.js, with its code. It is not a message of this package.
    expect(error).toMatchObject({ code: 'EISDIR' });
  });
});

describe('recording to a file', () => {
  it('waits for the cassette file at recorder close, then replays it with no network', async () => {
    const path = join(dir, 'recorded', 'triage.json');
    const server = await startServer((call, n) => ({
      body: JSON.stringify({ reply: n, echo: JSON.parse(call.body) }),
    }));
    try {
      const cassette: Cassette = [];
      const options = { save: () => writeCassette(path, cassette) };
      const recording = recordingFetch(globalThis.fetch, cassette, options);
      const url = `${server.url}/v1/chat`;

      expect(existsSync(path)).toBe(false);
      const first = await recording(url, { method: 'POST', body: '{"question":"a"}' });
      await first.text();
      await recording.close();
      expect(readCassette(path)).toHaveLength(1);
      const next = recordingFetch(globalThis.fetch, cassette, options);
      for (const question of ['a', 'b']) {
        await (await next(url, { method: 'POST', body: JSON.stringify({ question }) })).text();
      }
      await next.close();
      expect(server.calls).toHaveLength(3);
      await server.close();

      // The server is closed. The replay answers from the file.
      const replay = replayFetch(readCassette(path));
      const answers: unknown[] = [];
      for (const question of ['a', 'b']) {
        const response = await replay(url, { method: 'POST', body: JSON.stringify({ question }) });
        answers.push(await response.json());
      }
      expect(answers).toEqual([
        { reply: 2, echo: { question: 'a' } },
        { reply: 3, echo: { question: 'b' } },
      ]);
      expect((await replay(url, { method: 'POST', body: '{"question":"a"}' })).status).toBe(404);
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
        writeCassette(path, cassette);
      },
    });

    await (await ask(fetch, 'a')).text();
    const second = await ask(fetch, 'b');
    expect(second.ok).toBe(true);
    await second.text();
    await expect(fetch.close()).rejects.toThrow('disk is full');

    expect(readCassette(path)).toEqual([entryOf('a', { reply: 1 })]);
  });

  it('does not write a file for a run that records nothing', async () => {
    const path = join(dir, 'nothing.json');
    const cassette: Cassette = [];
    const real = async () => json({ error: 'overloaded' }, { status: 503 });

    await ask(recordingFetch(real, cassette, { save: () => writeCassette(path, cassette) }), 'a');

    expect(existsSync(path)).toBe(false);
  });
});
