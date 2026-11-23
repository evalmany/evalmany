// Reading a Parquet file of the cache, which no dependency of this repository can do.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { describeValue } from '@trialkit/core/util';

export interface ParquetOptions {
  /** Reads only these columns, which saves memory on a wide table. Default: all. */
  columns?: readonly string[] | undefined;
  /** The program that runs the reader, for tests. Default: `uv` with a pinned `pyarrow`. */
  command?: readonly string[] | undefined;
}

const PARQUET_COMMAND = ['uv', 'run', '--no-project', '--with', 'pyarrow==26.0.1', 'python'];

/** One JSON object per line on stdout, so that a big table never becomes one big string. */
const PARQUET_SCRIPT = `
import json, sys
import pyarrow.parquet as pq

def refuse(value):
    raise TypeError("cannot write " + type(value).__name__ + " as JSON")

columns = sys.argv[2:] or None
out = sys.stdout.buffer
for batch in pq.ParquetFile(sys.argv[1]).iter_batches(columns=columns):
    for row in batch.to_pylist():
        out.write(json.dumps(row, ensure_ascii=False, allow_nan=False, default=refuse).encode("utf-8"))
        out.write(b"\\n")
`;

/**
 * Reads the rows of a Parquet file, which no dependency of this repository can do, with `pyarrow`
 * in a throwaway environment of `uv`. Values are JSON: lists, objects, strings, numbers and null.
 * A value that JSON cannot hold (bytes, a date, NaN) stops the read.
 */
export async function readParquet(
  file: string,
  options: ParquetOptions = {},
): Promise<Record<string, unknown>[]> {
  if (!existsSync(file)) throw new Error(`readParquet: no file ${describeValue(file)}`);
  const [program, ...leading] = options.command ?? PARQUET_COMMAND;
  if (program === undefined) throw new TypeError('readParquet: command is empty');
  const path = resolve(file);
  const {
    promise,
    resolve: done,
    reject: fail,
  } = Promise.withResolvers<Record<string, unknown>[]>();
  const rows: Record<string, unknown>[] = [];
  const decoder = new TextDecoder();
  let pending = '';
  let stderr = '';
  let failed = false;
  const child = spawn(
    program,
    [...leading, '-c', PARQUET_SCRIPT, path, ...(options.columns ?? [])],
    {
      cwd: dirname(path),
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  const stop = (error: Error) => {
    if (failed) return;
    failed = true;
    child.kill();
    fail(error);
  };
  const parse = (text: string) => {
    try {
      rows.push(JSON.parse(text) as Record<string, unknown>);
    } catch (error) {
      stop(
        new Error(`readParquet: row ${rows.length + 1} of ${path} is no JSON`, { cause: error }),
      );
    }
  };
  child.stdout.on('data', (chunk: Buffer) => {
    pending += decoder.decode(chunk, { stream: true });
    const lines = pending.split('\n');
    pending = lines.pop() ?? '';
    for (const line of lines) parse(line);
  });
  child.stderr.on('data', (chunk: Buffer) => {
    stderr = `${stderr}${chunk.toString('utf8')}`.slice(-2000);
  });
  child.on('error', (error: NodeJS.ErrnoException) => {
    const hint = error.code === 'ENOENT' ? `: ${program} is not on the PATH` : '';
    stop(new Error(`readParquet: cannot run ${program}${hint}`, { cause: error }));
  });
  child.on('close', (code) => {
    if (failed) return;
    if (code !== 0) {
      stop(new Error(`readParquet: ${program} exited with ${code} for ${path}: ${stderr.trim()}`));
      return;
    }
    pending += decoder.decode();
    if (pending !== '') parse(pending);
    if (!failed) done(rows);
  });
  return promise;
}
