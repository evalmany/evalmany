import { mkdir, stat, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { UsageError } from './args.js';

/** Where `main` writes. */
export interface Io {
  stdout(text: string): void;
  stderr(text: string): void;
  /** Available only when the launcher has interactive input and output. */
  prompt?(question: string, choices: readonly string[], defaultValue: string): Promise<string>;
  /** Package-manager user agent supplied by the launcher. */
  launcher?: string;
  /** A source-level test can supply the commit that a package build embeds. */
  actionCommit?: string;
  /** An install runner supplied by an embedding caller. */
  install?(manager: string, args: readonly string[], cwd: string): Promise<void>;
}

/** Writes a warning about the input, such as an invalid line, to stderr. */
export function warn(io: Io, warning: string): void {
  io.stderr(`trialkit: warning: ${warning}\n`);
}

/** The JSON output of a command: indented, with a newline at the end. */
export function toJson(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

/** Writes the output to stdout for `-`, else to the file, after it made the directory of the file. */
export async function writeOutput(
  out: string,
  text: string,
  io: Io,
  inputs: readonly string[] = [],
): Promise<void> {
  if (out === '-') {
    io.stdout(text);
    return;
  }
  const destination = await stat(out, { bigint: true }).catch((error: unknown) => {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined;
    throw error;
  });
  if (destination) {
    for (const input of inputs) {
      const source = await stat(input, { bigint: true });
      if (source.dev === destination.dev && source.ino === destination.ino)
        throw new UsageError(
          `--out ${JSON.stringify(out)} is input file ${JSON.stringify(input)}; choose a separate output path`,
        );
    }
  }
  await mkdir(dirname(out), { recursive: true });
  await writeFile(out, text);
  io.stderr(`trialkit: wrote ${out}\n`);
}
