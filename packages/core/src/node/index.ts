import { type FileHandle, mkdir, open } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { Reporter, RunStarted } from '../events.js';

export type JsonlFileOptions =
  /** Writes `<dir>/<eval name>.<run id>.jsonl`, so two evals, workers or runs never share a file. */
  | { dir: string }
  /** Writes exactly this file. It must not exist: lines from two writers would interleave. */
  | { path: string };

/**
 * Writes each event as one line of JSON to a file: one file per run, also when several runs share
 * the reporter. Node.js, Bun and Deno.
 */
export function jsonlFile(options: JsonlFileOptions): Reporter {
  const files = new Map<string, Promise<FileHandle>>();

  // No close(): a shared reporter gets close() from each run. Each run's file closes on its own
  // RunCompleted, or on the write error that disables the reporter for that run.
  return {
    async onEvent(event) {
      if (event.type === 'RunStarted') files.set(event.runId, openFile(options, event));
      const file = files.get(event.runId);
      try {
        await (await file)?.write(`${JSON.stringify(event)}\n`);
      } catch (error) {
        files.delete(event.runId);
        await (await file?.catch(() => undefined))?.close();
        throw error;
      }
      if (event.type === 'RunCompleted') {
        files.delete(event.runId);
        await (await file)?.close();
      }
    },
  };
}

async function openFile(
  options: JsonlFileOptions,
  { evalName, runId }: RunStarted,
): Promise<FileHandle> {
  const path =
    'path' in options ? options.path : join(options.dir, `${slug(evalName)}.${runId}.jsonl`);
  await mkdir(dirname(path), { recursive: true });
  try {
    return await open(path, 'wx');
  } catch (error) {
    // Node.js and Bun set `code`; Deno sets the name `AlreadyExists`.
    const { code, name } = error as NodeJS.ErrnoException;
    if (code !== 'EEXIST' && name !== 'AlreadyExists') throw error;
    throw new Error(
      `jsonlFile: ${path} already exists; delete it, or use { dir } for one file per run`,
    );
  }
}

/** Keeps letters and digits of any script, so non-English eval names stay readable. */
function slug(name: string): string {
  return name.replace(/[^\p{L}\p{N}_.-]+/gu, '-');
}
