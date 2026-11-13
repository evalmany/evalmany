import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { createSuite, type SuiteOptions } from '../src/adapter.js';
import { runEval, type TrialkitEvent } from '../src/index.js';
import {
  jsonlFile,
  type RunFileOptions,
  runFileOpener,
  withDefaultReporters,
} from '../src/node/index.js';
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

describe('withDefaultReporters', () => {
  /** Declares the suite of the eval `cities` with the options, runs its tests and closes it, as a runner does. */
  async function runSuite(options: SuiteOptions): Promise<void> {
    const suite = createSuite({ ...scriptedEval({ a: ['pass'] }), name: 'cities' }, options);
    for (const test of suite.tests) await test.run();
    await suite.close();
  }

  /** Runs `work` in a new temporary directory, the working directory meanwhile, and returns it. */
  async function inNewDirectory(work: () => Promise<void>): Promise<string> {
    const dir = await tempDir();
    const cwd = process.cwd();
    process.chdir(dir);
    try {
      await work();
    } finally {
      process.chdir(cwd);
    }
    return dir;
  }

  /** Each file in eval-results/ of the directory, with the run id and the event types of its run. */
  async function recorded(
    dir: string,
  ): Promise<{ file: string; runId: string; types: string[] }[]> {
    const results = join(dir, 'eval-results');
    const files = (await readdir(results)).sort();
    return Promise.all(
      files.map(async (file) => {
        const text = await readFile(join(results, file), 'utf8');
        const events = text
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line) as TrialkitEvent);
        return { file, runId: events[0]?.runId ?? '', types: events.map(({ type }) => type) };
      }),
    );
  }

  it.each<[string, SuiteOptions]>([
    ['no reporters', {}],
    ['reporters: undefined', { reporters: undefined } as unknown as SuiteOptions],
    ['reporters: null', { reporters: null } as unknown as SuiteOptions],
  ])(
    'gives options with %s one jsonlFile that writes eval-results/<eval name>.<run id>.jsonl in the working directory',
    async (_, options) => {
      const dir = await inNewDirectory(() => runSuite(withDefaultReporters(options)));
      const [run, ...others] = await recorded(dir);
      expect(others).toEqual([]);
      expect(run?.file).toBe(`cities.${run?.runId}.jsonl`);
      expect([run?.types[0], run?.types.at(-1)]).toEqual(['RunStarted', 'RunCompleted']);
    },
  );

  it('writes each run to a file of its own, named by its run id', async () => {
    const options = withDefaultReporters({});
    const dir = await inNewDirectory(async () => {
      await runSuite(options);
      await runSuite(options);
    });
    const runs = await recorded(dir);
    expect(runs.map(({ file, runId }) => file === `cities.${runId}.jsonl`)).toEqual([true, true]);
    expect(new Set(runs.map(({ runId }) => runId)).size).toBe(2);
  });

  it('records nothing for reporters: [], and leaves the options as they are', async () => {
    const options: SuiteOptions = { reporters: [] };
    expect(withDefaultReporters(options)).toBe(options);
    const dir = await inNewDirectory(() => runSuite(withDefaultReporters(options)));
    expect(await readdir(dir)).toEqual([]);
  });

  it('keeps the reporters of the options, and writes no file of its own', async () => {
    const types: string[] = [];
    const options: SuiteOptions = { reporters: [{ onEvent: ({ type }) => void types.push(type) }] };
    expect(withDefaultReporters(options)).toBe(options);
    const dir = await inNewDirectory(() => runSuite(withDefaultReporters(options)));
    expect(await readdir(dir)).toEqual([]);
    expect([types[0], types.at(-1)]).toEqual(['RunStarted', 'RunCompleted']);
  });

  it.each<[unknown, string]>([
    [null, 'null'],
    [[], '[]'],
    ['reporters', '"reporters"'],
  ])('leaves %j as it is, so that the suite refuses it', (options, shown) => {
    expect(withDefaultReporters(options)).toBe(options);
    expect(() =>
      createSuite(scriptedEval({ a: ['pass'] }), withDefaultReporters(options) as SuiteOptions),
    ).toThrow(`options must be an object, got ${shown}`);
  });
});
