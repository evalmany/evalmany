import { readFile } from 'node:fs/promises';
import { UsageError } from './args.js';
import { type Io, writeOutput } from './output.js';

const MAX_SUMMARY_BYTES = 1024 * 1024;
const NOTICE =
  "\n\nSummary truncated to GitHub's 1 MiB limit. Download the comparison artifact from this workflow run for the complete report.\n";
/** The generated workflow keeps the full input as an artifact, separately from this summary. */
function summaryText(source: string): string {
  const text = source.endsWith('\n') ? source : source + '\n';
  if (Buffer.byteLength(text) <= MAX_SUMMARY_BYTES) return text;
  const room = MAX_SUMMARY_BYTES - Buffer.byteLength(NOTICE);
  const buffer = Buffer.allocUnsafe(room);
  const written = buffer.write(text, 0, room, 'utf8');
  let prefix = buffer.toString('utf8', 0, written);
  const line = prefix.lastIndexOf('\n');
  if (line > 0) prefix = prefix.slice(0, line);
  return prefix + NOTICE;
}
/** Internal generated-workflow command; no environment access or network. */
export async function writeSummary(args: readonly string[], io: Io): Promise<number> {
  const [source, destination] = args;
  if (args.length !== 2 || !source || !destination)
    throw new UsageError('_write-summary requires input and summary paths');
  await writeOutput(destination, summaryText(await readFile(source, 'utf8')), io, [source]);
  return 0;
}
