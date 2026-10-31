import type { Reporter } from '../events.js';

/** Where `jsonl` writes: a file, a stream, an array in a test. */
export interface LineSink {
  write(line: string): void | Promise<void>;
  close?(): void | Promise<void>;
}

/** Writes each event as one line of JSON: the canonical record of a run. */
export function jsonl(sink: LineSink): Reporter {
  return {
    onEvent: (event) => sink.write(`${JSON.stringify(event)}\n`),
    close: () => sink.close?.(),
  };
}
