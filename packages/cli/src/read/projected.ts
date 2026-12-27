import {
  type ReadEvent,
  type ReadProblem,
  type ReadRunsOptions,
  readRuns,
} from '@evalmany/core/node';
import { type DecodedEvent, decodeEvent, InvalidEvent } from './decode.js';
import { InvalidSample } from './sample.js';

const MAX_LINE_WARNINGS = 3;

/** The reader decides what survives; only consume projections of the events it yields. */
export async function* readProjected(
  paths: readonly string[],
  {
    rejectInvalidSample,
    ...options
  }: Omit<ReadRunsOptions, 'check'> & {
    rejectInvalidSample?: boolean;
  } = {},
) {
  let projected = new WeakMap<ReadEvent, DecodedEvent>();
  const files = readRuns(paths, {
    ...options,
    check(event) {
      try {
        const decoded = decodeEvent(event);
        if (decoded !== undefined) projected.set(event, decoded);
        return undefined;
      } catch (error) {
        if (error instanceof InvalidEvent) return error.message;
        if (error instanceof InvalidSample && !rejectInvalidSample) return error.message;
        throw error;
      }
    },
  });
  for await (const file of files) {
    yield [file, projected] as const;
    projected = new WeakMap();
  }
}

/** One warning per file problem, with a cap on the individual line warnings. */
export function fileWarnings(file: string, problems: readonly ReadProblem[]): string[] {
  const warnings: string[] = [];
  let lines = 0;
  for (const { line, reason } of problems) {
    if (line === undefined) {
      warnings.push(`${file}: ${reason}; skipped`);
      continue;
    }
    lines++;
    if (lines <= MAX_LINE_WARNINGS) warnings.push(`${file}: line ${line}: ${reason}; skipped`);
  }
  if (lines > MAX_LINE_WARNINGS) {
    warnings.push(`${file}: ${lines - MAX_LINE_WARNINGS} more invalid lines; skipped`);
  }
  return warnings;
}
