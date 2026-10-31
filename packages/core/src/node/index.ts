import { type FileHandle, mkdir, open } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { Reporter } from '../events.js';

export type JsonlFileOptions =
  /** Writes `<dir>/<eval name>.<run id>.jsonl`, so two evals, workers or runs never share a file. */
  | { dir: string }
  /** Writes exactly this file. It must not exist: lines from two writers would interleave. */
  | { path: string };

/** Writes each event as one line of JSON to a file. Node.js, Bun and Deno. */
export function jsonlFile(options: JsonlFileOptions): Reporter {
  let file: FileHandle | undefined;

  return {
    async onEvent(event) {
      if (event.type === 'RunStarted') {
        const path =
          'path' in options
            ? options.path
            : join(options.dir, `${slug(event.evalName)}.${event.runId}.jsonl`);
        await mkdir(dirname(path), { recursive: true });
        file = await open(path, 'wx').catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'EEXIST') throw error;
          throw new Error(
            `jsonlFile: ${path} already exists; delete it, or use { dir } for one file per run`,
          );
        });
      }
      await file?.write(`${JSON.stringify(event)}\n`);
    },
    async close() {
      await file?.close();
    },
  };
}

function slug(name: string): string {
  return name.replace(/[^\w.-]+/g, '-');
}
