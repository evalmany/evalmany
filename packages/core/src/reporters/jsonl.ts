import type { Reporter } from '../events.js';

/**
 * Where `jsonlSink` writes: a file, a stream, an array in a test. Each run calls `close()` once, after
 * its last event; a sink that several runs share must allow more than one call.
 */
export interface LineSink {
  write(line: string): void | Promise<void>;
  close?(): void | Promise<void>;
}

/**
 * Writes each event as one line of JSON: the canonical record of a run. It keeps no state: give each
 * run its own `jsonlSink(sink)`, or use `jsonlFile` from `@evalmany/core/node`, which keeps one file per run.
 */
export function jsonlSink(sink: LineSink): Reporter {
  return {
    onEvent: (event) => sink.write(`${JSON.stringify(event)}\n`),
    close: () => sink.close?.(),
  };
}
