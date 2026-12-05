import type { FileHandle } from 'node:fs/promises';
import type { Reporter, TrialkitEvent } from '../events.js';
import { isObject } from '../json.js';
import { type RunFileOptions, runFileOpener } from './run-file.js';

export { readCases } from './cases.js';
export { junitFile } from './junit/index.js';
export { createEvalMatchers } from './matchers.js';
export {
  type FileRuns,
  type ReadEvent,
  type ReadProblem,
  type ReadRun,
  type ReadRunsOptions,
  readRuns,
} from './read.js';
export { type RunFileOptions, runFileOpener, runFilePath } from './run-file.js';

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
