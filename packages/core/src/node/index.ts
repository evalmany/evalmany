import { type FileHandle, mkdir, open } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { Reporter, TrialkitEvent } from '../events.js';
import { isObject } from '../json.js';
import { optionNames, rejectUnknownKeys } from '../validate.js';

export { readCases } from './cases.js';
export { createEvalMatchers } from './matchers.js';

export {
  type FileRuns,
  type ReadEvent,
  type ReadProblem,
  type ReadRun,
  type ReadRunsOptions,
  readRuns,
} from './read.js';

/** Where a file reporter writes. `jsonlFile`, `junitFile` and other file reporters take it. */
export type RunFileOptions =
  /** Writes `<dir>/<eval name>.<run id>.<extension>`, so two evals, workers or runs never share a file. */
  | { dir: string }
  /** Writes exactly this file. It must not exist: two writers would mix their output. */
  | { path: string };

const RUN_FILE_OPTIONS = optionNames<RunFileOptions>({ dir: true, path: true });

/**
 * For a file reporter: checks the options once, and returns the function that opens the file of one
 * run. The options must have exactly one of `dir` or `path`, as a non-empty string, and no other key;
 * a key whose value is `undefined` counts as not given. Otherwise it throws a `TypeError`, so a wrong
 * option fails when the reporter is created, not at its first run. `reporter` names the caller in
 * error messages, and `extension` ends the file name that `{ dir }` makes. The returned function
 * creates the directory and the file, and resolves to the open handle. A file that exists is an
 * `Error` with the error of the file system as its `cause`.
 */
export function runFileOpener(
  options: RunFileOptions,
  reporter: string,
  extension: string,
): (run: { evalName: string; runId: string }) => Promise<FileHandle> {
  const pathOf = runFilePath(options, reporter, extension);
  return async (run) => {
    const path = pathOf(run);
    await mkdir(dirname(path), { recursive: true });
    try {
      return await open(path, 'wx');
    } catch (error) {
      // Node.js and Bun set `code`; Deno sets the name `AlreadyExists`.
      const { code, name } = error as NodeJS.ErrnoException;
      if (code !== 'EEXIST' && name !== 'AlreadyExists') throw error;
      throw new Error(
        `${reporter}: ${path} already exists; delete it, or use { dir } for one file per run`,
        { cause: error },
      );
    }
  };
}

/** Validates file options and returns each run's path without creating a directory or file. */
export function runFilePath(
  options: RunFileOptions,
  reporter: string,
  extension: string,
): (run: { evalName: string; runId: string }) => string {
  const target = fileTarget(options, reporter);
  return ({ evalName, runId }) =>
    'dir' in target ? join(target.dir, `${slug(evalName)}.${runId}.${extension}`) : target.path;
}

/** The one place that the options name. It never reads a key that is `undefined`. */
function fileTarget(options: RunFileOptions, reporter: string): { dir: string } | { path: string } {
  const given = options ?? {};
  rejectUnknownKeys(reporter, given, RUN_FILE_OPTIONS);
  const { dir, path } = given as Partial<Record<'dir' | 'path', unknown>>;
  if ((dir === undefined) === (path === undefined)) {
    throw new TypeError(`${reporter} needs exactly one of { dir } or { path }`);
  }
  if (dir !== undefined) return { dir: nonEmptyString(reporter, 'dir', dir) };
  return { path: nonEmptyString(reporter, 'path', path) };
}

function nonEmptyString(reporter: string, key: string, value: unknown): string {
  if (typeof value !== 'string' || value === '') {
    throw new TypeError(`${reporter}: ${key} must be a non-empty string`);
  }
  return value;
}

interface JsonlDelivery {
  write(event: TrialkitEvent): Promise<void>;
  close(): Promise<void>;
}

/** One run owns its handle, even when the delivery stops waiting for it. */
function jsonlDelivery(
  openHandle: () => Promise<FileHandle>,
  encoder: InstanceType<typeof TextEncoder>,
  signal: AbortSignal | undefined,
  remove: () => void,
): JsonlDelivery {
  // Install abandonment before opening. The raw write must not await this disposer.
  const opened = Promise.resolve().then(() => (signal?.aborted ? undefined : openHandle()));
  let writing: Promise<void> | undefined;
  let closing: Promise<void> | undefined;
  function close(): Promise<void> {
    if (closing !== undefined) return closing;
    remove();
    signal?.removeEventListener('abort', abandon);
    closing = dispose();
    return closing;
  }
  async function dispose(): Promise<void> {
    await writing?.catch(() => undefined);
    await (await opened.catch(() => undefined))?.close();
  }
  function abandon(): void {
    void close().catch(() => undefined);
  }
  async function write(event: TrialkitEvent): Promise<void> {
    const handle = await opened;
    if (handle === undefined || signal?.aborted) return;
    const line = encoder.encode(`${JSON.stringify(event)}\n`);
    let offset = 0;
    while (offset < line.length && !signal?.aborted) {
      const { bytesWritten } = await handle.write(line, offset, line.length - offset);
      if (bytesWritten <= 0) throw new Error('jsonlFile: write made no progress');
      offset += bytesWritten;
    }
  }
  signal?.addEventListener('abort', abandon, { once: true });
  return { write: (event) => (writing = write(event)), close };
}

/**
 * Writes each event as one line of JSON to a file: one file per run, also when several runs share
 * the reporter. Node.js, Bun and Deno.
 */
export function jsonlFile(options: RunFileOptions): Reporter {
  const openFile = runFileOpener(options, 'jsonlFile', 'jsonl');
  const files = new Map<string, JsonlDelivery>();
  const encoder = new TextEncoder();

  // The run's terminal event, write error or abandonment closes only that run's file.
  return {
    async onEvent(event, signal) {
      if (signal?.aborted) return;
      const { runId } = event;
      let file = files.get(runId);
      if (file === undefined && event.type === 'RunStarted') {
        file = jsonlDelivery(
          () => openFile(event),
          encoder,
          signal,
          () => files.delete(runId),
        );
        files.set(runId, file);
      }
      if (file === undefined) return;
      try {
        await file.write(event);
      } catch (error) {
        await file.close().catch(() => undefined);
        throw error;
      }
      if (event.type === 'RunCompleted' || signal?.aborted) await file.close();
    },
  };
}

/**
 * The options of the suite of a runner adapter (`evalSuite`, `describeEval`), with the default
 * reporter when `reporters` is missing, `undefined` or `null`: one `jsonlFile` that writes each run to
 * `eval-results/<eval name>.<run id>.jsonl` in the working directory. `reporters: []` records
 * nothing. A value that is not an object stays as it is, for the suite to refuse.
 */
export function withDefaultReporters<T>(options: T): T {
  if (!isObject(options)) return options;
  if ('reporters' in options && options['reporters'] != null) return options;
  return { ...options, reporters: [jsonlFile({ dir: 'eval-results' })] };
}

const MAX_SLUG_BYTES = 200;

/**
 * Keeps letters and digits of any script. Cut at a UTF-8 boundary to leave room for the run id and
 * extension within common file-name limits.
 */
function slug(name: string): string {
  const cleaned = name.replace(/[^\p{L}\p{N}_.-]+/gu, '-');
  let bytes = 0;
  let end = 0;
  for (const character of cleaned) {
    const point = character.codePointAt(0) as number;
    let size = 1;
    if (point > 0xffff) size = 4;
    else if (point > 0x7ff) size = 3;
    else if (point > 0x7f) size = 2;
    if (bytes + size > MAX_SLUG_BYTES) break;
    bytes += size;
    end += character.length;
  }
  return cleaned.slice(0, end);
}
