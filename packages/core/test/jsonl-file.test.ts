import type * as fsPromises from 'node:fs/promises';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { runEval, type TrialkitEvent } from '../src/index.js';
import { jsonlFile } from '../src/node/index.js';
import { memoryReporter, scriptedEval } from './helpers.js';

// `jsonlFile` opens one file for each run. These tests replace `open`, to see the handle of each
// file (a closed handle has the descriptor -1), and to make the file system fail for a path.
const files = vi.hoisted(() => ({
  handles: [] as { fd: number }[],
  failures: new Map<string, Error>(),
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const original = await importOriginal<typeof fsPromises>();
  return {
    ...original,
    open: async (path: string, flags: 'wx') => {
      const failure = files.failures.get(path);
      if (failure) throw failure;
      const handle = await original.open(path, flags);
      files.handles.push(handle);
      return handle;
    },
  };
});

const tempDirs: string[] = [];
async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'trialkit-jsonl-file-'));
  tempDirs.push(dir);
  return dir;
}
afterAll(() => Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true }))));
afterEach(() => {
  files.handles.length = 0;
  files.failures.clear();
});

/** The events of one run of a small eval. */
async function eventsOfARun(): Promise<TrialkitEvent[]> {
  const reporter = memoryReporter();
  await runEval(scriptedEval({ a: ['pass'] }), { reporters: [reporter] });
  return reporter.events;
}

describe('jsonlFile and the file of a run', () => {
  it('closes the file when its run completes, and ignores an event that comes after', async () => {
    const dir = await tempDir();
    const reporter = jsonlFile({ dir });
    const events = await eventsOfARun();

    for (const event of events) await reporter.onEvent?.(event);
    const [name] = await readdir(dir);
    const written = await readFile(join(dir, name as string), 'utf8');
    // The run is over: a later event of the same run has no file to go to.
    await reporter.onEvent?.(events[1] as TrialkitEvent);

    expect(files.handles.map((handle) => handle.fd)).toEqual([-1]);
    expect(written.trimEnd().split('\n')).toHaveLength(events.length);
    expect(await readFile(join(dir, name as string), 'utf8')).toBe(written);
  });

  it('closes the file of a run when a write fails, and writes nothing more for that run', async () => {
    const dir = await tempDir();
    const reporter = jsonlFile({ dir });
    const [started, second, third] = await eventsOfARun();

    await reporter.onEvent?.(started as TrialkitEvent);
    // A `bigint` has no JSON text: the write of the event fails.
    const broken = { ...second, broken: 1n } as unknown as TrialkitEvent;
    await expect(reporter.onEvent?.(broken)).rejects.toThrow(TypeError);
    await reporter.onEvent?.(third as TrialkitEvent);

    const [name] = await readdir(dir);
    expect((await readFile(join(dir, name as string), 'utf8')).trimEnd().split('\n')).toHaveLength(
      1,
    );
    expect(files.handles.map((handle) => handle.fd)).toEqual([-1]);
  });

  it('does nothing for the events of a run that it did not see start', async () => {
    const dir = await tempDir();
    const reporter = jsonlFile({ dir });
    const [, ...afterStart] = await eventsOfARun();

    for (const event of afterStart) await reporter.onEvent?.(event);

    expect(await readdir(dir)).toEqual([]);
    expect(files.handles).toEqual([]);
  });

  it('passes on the error of a file system that refuses the path, and does not call it an existing file', async () => {
    const path = join(await tempDir(), 'run.jsonl');
    files.failures.set(
      path,
      Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }),
    );

    const result = await runEval(scriptedEval({ a: ['pass'] }), {
      reporters: [jsonlFile({ path })],
    });

    expect(result.cases[0]?.outcome).toBe('pass');
    expect(result.reporterErrors.map((error) => error.message)).toEqual([
      'EACCES: permission denied',
    ]);
  });

  it.each([
    ['Node.js and Bun, by code', { code: 'EEXIST' }],
    ['Deno, by name', { name: 'AlreadyExists' }],
  ])('says that the file exists when the system does, as %s', async (_, fields) => {
    const path = join(await tempDir(), 'run.jsonl');
    files.failures.set(path, Object.assign(new Error('the file is there'), fields));

    const result = await runEval(scriptedEval({ a: ['pass'] }), {
      reporters: [jsonlFile({ path })],
    });

    expect(result.cases[0]?.outcome).toBe('pass');
    expect(result.reporterErrors.map((error) => error.message)).toEqual([
      `jsonlFile: ${path} already exists; delete it, or use { dir } for one file per run`,
    ]);
  });
});
