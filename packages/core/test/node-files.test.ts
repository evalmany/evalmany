import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { runEval } from '../src/index.js';
import { jsonlFile, type RunFileOptions, runFileOpener } from '../src/node/index.js';
import { scriptedEval } from './helpers.js';

const tempDirs: string[] = [];
async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'trialkit-files-'));
  tempDirs.push(dir);
  return dir;
}
afterAll(() => Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true }))));

describe('runFileOpener', () => {
  it.each<[unknown, RegExp]>([
    [{}, /^myReporter needs exactly one of \{ dir \} or \{ path \}/],
    [undefined, /^myReporter needs exactly one of/],
    [{ dir: 'a', path: 'b' }, /exactly one of/],
    // A key whose value is `undefined` is not given, so these have neither `dir` nor `path`.
    [{ dir: undefined, path: undefined }, /exactly one of/],
    [{ path: undefined }, /exactly one of/],
    [{ dir: '' }, /^myReporter: dir must be a non-empty string/],
    [{ path: 3 }, /^myReporter: path must be a non-empty string/],
    [{ dir: undefined, path: '' }, /^myReporter: path must be a non-empty string/],
  ])('rejects %j when it is called, not when the first run starts', (options, message) => {
    expect(() => runFileOpener(options as RunFileOptions, 'myReporter', 'txt')).toThrow(message);
  });

  it('opens <dir>/<eval name>.<run id>.<extension> and creates the directory', async () => {
    const dir = join(await tempDir(), 'nested', 'deeper');
    const open = runFileOpener({ dir }, 'myReporter', 'txt');
    const file = await open({ evalName: 'оценка café/v2', runId: 'run-1' });
    await file.writeFile('text');
    await file.close();
    const name = 'оценка-café-v2.run-1.txt';
    expect(await readdir(dir)).toEqual([name]);
    expect(await readFile(join(dir, name), 'utf8')).toBe('text');
  });

  it('opens exactly the path, and creates its parent directories', async () => {
    const path = join(await tempDir(), 'nested', 'run.txt');
    const file = await runFileOpener({ path }, 'myReporter', 'txt')({ evalName: 'e', runId: 'r' });
    await file.close();
    expect(await readFile(path, 'utf8')).toBe('');
  });

  it('refuses a file that exists, names the reporter and the path, and leaves the file', async () => {
    const path = join(await tempDir(), 'run.txt');
    await writeFile(path, 'old');
    const open = runFileOpener({ path }, 'myReporter', 'txt');
    await expect(open({ evalName: 'e', runId: 'r' })).rejects.toThrow(
      `myReporter: ${path} already exists; delete it, or use { dir } for one file per run`,
    );
    expect(await readFile(path, 'utf8')).toBe('old');
  });

  it('gives a second run of the same eval its own file, because the run id differs', async () => {
    const dir = await tempDir();
    const open = runFileOpener({ dir }, 'myReporter', 'txt');
    for (const runId of ['one', 'two']) await (await open({ evalName: 'e', runId })).close();
    expect((await readdir(dir)).sort()).toEqual(['e.one.txt', 'e.two.txt']);
  });
});

describe('file reporter options', () => {
  it.each<[unknown, RegExp]>([
    [{}, /^jsonlFile needs exactly one of \{ dir \} or \{ path \}/],
    [{ dir: 'a', path: 'b' }, /exactly one of/],
    [{ dir: '' }, /dir must be a non-empty string/],
    [{ path: 3 }, /path must be a non-empty string/],
  ])('jsonlFile rejects %j when it is created', (options, message) => {
    expect(() => jsonlFile(options as RunFileOptions)).toThrow(message);
  });

  it('jsonlFile treats { dir, path: undefined } as { dir }', async () => {
    const dir = await tempDir();
    const options = { dir, path: undefined } as unknown as RunFileOptions;
    const result = await runEval(
      { ...scriptedEval({ a: ['pass'] }), name: 'cities' },
      { reporters: [jsonlFile(options)] },
    );
    expect(result.reporterErrors).toEqual([]);
    expect(await readdir(dir)).toEqual([`cities.${result.runId}.jsonl`]);
  });

  it('jsonlFile treats { path, dir: undefined } as { path }', async () => {
    const path = join(await tempDir(), 'one.jsonl');
    const options = { path, dir: undefined } as unknown as RunFileOptions;
    const result = await runEval(scriptedEval({ a: ['pass'] }), {
      reporters: [jsonlFile(options)],
    });
    expect(result.reporterErrors).toEqual([]);
    // The 7 events of one run: the attachment of the task call is one of them.
    expect((await readFile(path, 'utf8')).trim().split('\n')).toHaveLength(7);
  });
});
