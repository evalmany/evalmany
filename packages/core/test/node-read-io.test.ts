import type * as fs from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runEval } from '../src/index.js';
import { type FileRuns, jsonlFile, type ReadRunsOptions, readRuns } from '../src/node/index.js';
import { scriptedEval, tempDir } from './helpers.js';

// `readRuns` reads a file with `createReadStream`. These tests replace it, so that the file system
// refuses a file on every platform (`chmod` does not deny reading on Windows, and root can read
// every file), and so that a test sees what the reader does with the stream of a file.
const reading = vi.hoisted(() => ({
  refused: new Set<string>(),
  retainOnReturn: false,
  streams: [] as { destroyed: boolean }[],
}));

vi.mock('node:fs', async (importOriginal) => {
  const original = await importOriginal<typeof fs>();
  return {
    ...original,
    createReadStream: (path: string, options: 'utf8') => {
      const stream = reading.refused.has(path)
        ? new Readable({
            read() {
              this.destroy(
                Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }),
              );
            },
          })
        : original.createReadStream(path, options);
      if (reading.retainOnReturn) {
        Object.defineProperty(stream, Symbol.asyncIterator, {
          value: () => stream.iterator({ destroyOnReturn: false }),
        });
      }
      reading.streams.push(stream);
      return stream;
    },
  };
});

afterEach(() => {
  reading.refused.clear();
  reading.retainOnReturn = false;
  reading.streams.length = 0;
});

async function record(dir: string, name: string): Promise<{ runId: string; file: string }> {
  const result = await runEval(
    { ...scriptedEval({ a: ['pass'] }), name },
    { reporters: [jsonlFile({ dir })] },
  );
  return { runId: result.runId, file: join(dir, `${name}.${result.runId}.jsonl`) };
}

async function readAll(paths: readonly string[], options?: ReadRunsOptions): Promise<FileRuns[]> {
  const files: FileRuns[] = [];
  for await (const file of readRuns(paths, options)) files.push(file);
  return files;
}

describe('readRuns and the file system', () => {
  it('reports a file that the file system refuses, and reads the other files', async () => {
    const dir = await tempDir();
    const locked = await record(dir, 'a');
    const open = await record(dir, 'b');
    reading.refused.add(locked.file);

    const files = await readAll([locked.file, open.file]);

    expect(files.map((found) => found.file)).toEqual([locked.file, open.file]);
    expect(files[0]?.runs).toEqual([]);
    expect(files[0]?.status).toBe('unreadable');
    expect(files[0]?.problems).toEqual([
      { reason: 'cannot read the file (EACCES: permission denied)' },
    ]);
    expect(files[1]?.runs.map((run) => run.runId)).toEqual([open.runId]);
    expect(files[1]?.problems).toEqual([]);
  });

  it('lets the error of a check that throws end the iteration, and closes the file', async () => {
    const { file } = await record(await tempDir(), 'a');
    const check = () => {
      throw new Error('check is broken');
    };

    await expect(readAll([file], { check })).rejects.toThrow('check is broken');

    expect(reading.streams.map((stream) => stream.destroyed)).toEqual([true]);
  });

  it('destroys the stream when a check ends reading early', async () => {
    const { file } = await record(await tempDir(), 'a');
    reading.retainOnReturn = true;
    await expect(
      readAll([file], {
        check: () => {
          throw new Error('stop reading');
        },
      }),
    ).rejects.toThrow('stop reading');
    expect(reading.streams.map((stream) => stream.destroyed)).toEqual([true]);
  });
});
