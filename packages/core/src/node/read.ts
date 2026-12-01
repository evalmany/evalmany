import { createReadStream, type Dirent } from 'node:fs';
import { readdir, realpath, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import {
  type AttachmentAdded,
  type RunStarted,
  SCHEMA_VERSION,
  type TrialkitEvent,
} from '../events.js';
import { isPlainObject, nestsTooDeep, TOO_DEEP } from '../json.js';
import { describeValue, errorMessage } from '../text.js';
import { optionNames, plainResult, rejectUnknownKeys, requirePlainFunction } from '../validate.js';

/** An event in `ReadRun.events`: every event except `AttachmentAdded`, which can be large. */
export type ReadEvent = Exclude<TrialkitEvent, AttachmentAdded>;

/** One run, as one file holds it. */
export interface ReadRun {
  runId: string;
  /** The events of the run in file order. The first one is `RunStarted`. */
  events: [RunStarted, ...ReadEvent[]];
  /**
   * The `AttachmentAdded` events of the run whose names are in `ReadRunsOptions.attachments`, in
   * file order. The reader does not check their fields. Empty without that option.
   */
  attachments: AttachmentAdded[];
  /** `true` when the run has its `RunCompleted` event. `false` when the writer stopped before the end. */
  complete: boolean;
}

/** Something that `readRuns` left out, with the reason. */
export interface ReadProblem {
  /** The number of the line, from 1, when the problem is about one line. */
  line?: number;
  reason: string;
}

/** What `readRuns` found in one file. */
export interface FileRuns {
  file: string;
  /** The runs of this file that no earlier file has. */
  runs: ReadRun[];
  /** The lines, the runs and the file that the reader left out. */
  problems: ReadProblem[];
  /** Why a file has no usable run, before cross-file deduplication. Absent for usable files. */
  status?: 'unreadable' | 'empty' | 'unusable';
}

export interface ReadRunsOptions {
  /**
   * Returns why an event cannot be used, or `undefined` when it can. The reader leaves such an event
   * out and reports the reason with the number of its line. It calls `check` for every event except
   * `AttachmentAdded`, after its own checks.
   */
  check?: ((event: ReadEvent) => string | undefined) | undefined;
  /**
   * The names of the `AttachmentAdded` events to return in `ReadRun.attachments`, for example
   * `['run']`: the input and output of each task call. Default: none, because an attachment can be
   * large. An attachment of a run that has not started, or has completed, is left out as it is
   * without this option, so the problems of a file do not depend on it.
   */
  attachments?: readonly string[] | undefined;
  /**
   * Run ids to include. Default: all. An empty list selects no runs. Events and attachments with an
   * unselected run id are omitted without a problem.
   */
  runIds?: readonly string[] | undefined;
}

const READ_RUNS_OPTIONS = optionNames<ReadRunsOptions>({
  check: true,
  attachments: true,
  runIds: true,
});

const INVALID_JSON = 'invalid JSON';
const CUT_OFF = `${INVALID_JSON} (the line is cut off, or the file is not JSON Lines)`;
const LINE_TOO_DEEP = `${INVALID_JSON}: ${TOO_DEEP}`;
const NOT_AN_EVENT = 'not a trialkit event';

/**
 * The fields that the schema requires in each event besides `type`, `schemaVersion` and `runId`,
 * which the reader checks first (the `required` lists of `spec/schemas/events.schema.json`). It
 * checks that they are there, not their values. `AttachmentAdded` has no entry, because the reader
 * does not check its fields. This is internal: a test compares it with the schema.
 */
export const REQUIRED_FIELDS: Readonly<Record<ReadEvent['type'], readonly string[]>> = {
  RunStarted: ['time', 'evalName', 'dataset', 'library', 'policy', 'labels'],
  CaseStarted: ['time', 'caseId', 'tags'],
  TrialStarted: ['time', 'caseId', 'trial'],
  TrialCompleted: ['time', 'caseId', 'trial', 'outcome', 'scores', 'durationMs'],
  CaseCompleted: ['time', 'caseId', 'outcome', 'passes', 'failures', 'errors'],
  CheckCompleted: ['time', 'name', 'outcome'],
  RunCompleted: ['time', 'summary'],
};

/** The events of a run while the reader collects them. */
interface Collected {
  events: ReadEvent[];
  attachments: AttachmentAdded[];
  complete: boolean;
}

/** The file system refused the file. */
export class Unreadable extends Error {}

/**
 * Reads the runs from JSON Lines files, such as the files that `jsonlFile` writes: each path that
 * is a file, and the `.jsonl` files under each path that is a directory, at any depth. A symlink to
 * a file is a file. It yields the runs of one file at a time, in the order of the file paths (by
 * UTF-16 code units, as `sort` has it), so that a long history does not sit in memory. A file that
 * two paths reach (a path that you name twice, a symlink and its target) is read once, under the
 * first of its paths in that order. A path that does not exist makes the iteration throw.
 *
 * A line that is not a valid event of this schema version is left out, and so is an event that
 * lacks a field that the schema requires, and an event that `check` rejects. A line is not valid
 * when it is not JSON, and when its arrays and objects nest deeper than 500 levels: that limit is
 * the same as in the Python reader, which cannot read a deeper value. A number that is not a
 * finite double, an integer of 400 digits for example, is `Infinity` or `-Infinity`, as in the
 * Python reader. The reader groups the events by run id. It keeps a run only when its first event
 * is `RunStarted`, and it leaves out an event after `RunCompleted`. A run that is in more than one
 * file comes from the first file only. Each of these cases is a `ReadProblem`.
 *
 * An `AttachmentAdded` event is not in `events`. `options.attachments` names the ones to return in
 * `ReadRun.attachments`. A key of `options` that is not an option throws a `TypeError`.
 */
export function readRuns(
  paths: readonly string[],
  options: ReadRunsOptions = {},
): AsyncIterable<FileRuns> {
  if (!(Array.isArray(paths) && paths.every((path) => typeof path === 'string' && path !== ''))) {
    throw new TypeError(
      `readRuns: paths must be an array of non-empty strings, got ${describeValue(paths)}`,
    );
  }
  rejectUnknownKeys('readRuns', options, READ_RUNS_OPTIONS);
  const { attachments, runIds } = options;
  if (options.check !== undefined)
    requirePlainFunction(
      'readRuns: check',
      options.check,
      'return a reason string or undefined from a synchronous check',
    );
  if (
    attachments !== undefined &&
    !(Array.isArray(attachments) && attachments.every((name) => typeof name === 'string'))
  ) {
    throw new TypeError(
      `readRuns: attachments must be an array of strings, got ${describeValue(attachments)}`,
    );
  }
  if (
    runIds !== undefined &&
    !(Array.isArray(runIds) && runIds.every((id) => typeof id === 'string' && id !== ''))
  ) {
    throw new TypeError(
      `readRuns: runIds must be an array of non-empty strings, got ${describeValue(runIds)}`,
    );
  }
  return read(paths, options, runIds === undefined ? undefined : new Set(runIds));
}

async function* read(
  paths: readonly string[],
  options: ReadRunsOptions,
  runIds: ReadonlySet<string> | undefined,
): AsyncGenerator<FileRuns> {
  const firstFileOf = new Map<string, string>();
  for (const file of await findFiles(paths)) {
    const { runs, problems, status } = await readFileRuns(file, options, runIds);
    const fresh: ReadRun[] = [];
    for (const run of runs) {
      const first = firstFileOf.get(run.runId);
      if (first === undefined) {
        firstFileOf.set(run.runId, file);
        fresh.push(run);
      } else {
        problems.push({ reason: `run ${run.runId} is also in ${first}` });
      }
    }
    yield { file, runs: fresh, problems, ...(status !== undefined && { status }) };
  }
}

/**
 * Each path that is a file, and the `.jsonl` files under each directory. Sorted by UTF-16 code
 * units, without repeats: a path whose real path an earlier path has is left out.
 */
async function findFiles(paths: readonly string[]): Promise<string[]> {
  const found: string[] = [];
  for (const path of paths) {
    if ((await stat(path)).isFile()) found.push(path);
    else await jsonlFilesUnder(path, found);
  }
  const files = new Map<string, string>();
  for (const file of found.sort()) {
    const real = await realPath(file);
    if (!files.has(real)) files.set(real, file);
  }
  return [...files.values()];
}

/**
 * The files under the directory whose names end in `.jsonl`, at any depth: a file, and a symlink to
 * a file. A directory that is a symlink is not entered, so that a link to a parent cannot loop. A
 * symlink that leads nowhere counts as a file, and the reader says that it cannot read it.
 */
async function jsonlFilesUnder(directory: string, files: string[]): Promise<void> {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) await jsonlFilesUnder(path, files);
    else if (entry.name.endsWith('.jsonl') && (await isFile(entry, path))) files.push(path);
  }
}

/** True for a file, and for a symlink to a file or to nothing: not for a symlink to a directory. */
async function isFile(entry: Dirent, path: string): Promise<boolean> {
  if (entry.isFile()) return true;
  if (!entry.isSymbolicLink()) return false;
  const target = await stat(path).catch(() => undefined);
  return target === undefined || target.isFile();
}

/** The path with its symlinks resolved. A path that cannot be resolved stands for itself. */
async function realPath(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    return resolve(path);
  }
}

/** The runs of one file, and what is wrong with the file. */
async function readFileRuns(
  file: string,
  options: ReadRunsOptions,
  runIds: ReadonlySet<string> | undefined,
): Promise<Omit<FileRuns, 'file'>> {
  const collected = new Map<string, Collected>();
  const problems: ReadProblem[] = [];
  let last = 0;
  try {
    for await (const { number, text } of contentLines(file)) {
      last = number;
      const reason = addLine(collected, text, options, runIds);
      if (reason !== undefined) problems.push({ line: number, reason });
    }
  } catch (error) {
    if (!(error instanceof Unreadable)) throw error;
    return {
      runs: [],
      problems: [{ reason: `cannot read the file (${error.message})` }],
      status: 'unreadable',
    };
  }
  if (last === 0) return { runs: [], problems: [{ reason: 'the file is empty' }], status: 'empty' };

  // A writer that stops in the middle of a line leaves the last line cut off.
  const lastProblem = problems.at(-1);
  if (lastProblem?.line === last && lastProblem.reason === INVALID_JSON)
    lastProblem.reason = CUT_OFF;

  const runs: ReadRun[] = [];
  for (const [runId, { events, attachments, complete }] of collected) {
    if (startsRun(events)) runs.push({ runId, events, attachments, complete });
    else problems.push({ reason: `run ${runId} has no RunStarted event` });
  }
  return {
    runs,
    problems,
    ...(runs.length === 0 && problems.length > 0 && { status: 'unusable' as const }),
  };
}

/**
 * The lines of the text, without their ends. A line ends with `\n`, `\r\n` or `\r`, as the Python
 * reader has it. It does not end at U+2028 or U+2029, which `readline` would take for line ends:
 * `JSON.stringify` writes them as they are, so a JSON string can hold them, and a line that does is
 * still one JSON value.
 */
async function* splitLines(chunks: AsyncIterable<string>): AsyncGenerator<string> {
  // The text after the last line end that was found, and where to look for the next one. The
  // pattern is this reader's own: its `lastIndex` holds a position across each `yield`.
  const lineEnd = /\r\n|\n|\r/g;
  let rest = '';
  let scanned = 0;
  for await (const chunk of chunks) {
    rest += chunk;
    let start = 0;
    lineEnd.lastIndex = scanned;
    for (let end = lineEnd.exec(rest); end !== null; end = lineEnd.exec(rest)) {
      const next = end.index + end[0].length;
      // A `\r` at the end of the text may be the first half of `\r\n`: wait for the next chunk.
      if (end[0] === '\r' && next === rest.length) break;
      yield rest.slice(start, end.index);
      start = next;
    }
    rest = rest.slice(start);
    scanned = Math.max(0, rest.length - 1);
  }
  // The last line has no end, or ends with the `\r` that waited for a chunk that did not come.
  if (rest !== '') yield rest.endsWith('\r') ? rest.slice(0, -1) : rest;
}

/**
 * The lines of the file that are not blank, with their numbers from 1. A line is blank when it
 * holds only spaces and tabs, the whitespace that JSON allows around a value.
 */
export async function* contentLines(
  file: string,
): AsyncGenerator<{ number: number; text: string }> {
  const input = createReadStream(file, 'utf8');
  try {
    let number = 0;
    for await (const line of splitLines(input)) {
      number++;
      // A byte order mark at the start of the file is not part of the JSON.
      const text = number === 1 ? line.replace(/^\uFEFF/, '') : line;
      if (!/^[ \t]*$/.test(text)) yield { number, text };
    }
  } catch (error) {
    // Only the read can throw here: the code of the consumer runs outside of this generator.
    throw isSystemError(error) ? new Unreadable(errorMessage(error), { cause: error }) : error;
  } finally {
    // Also when the reader stops early.
    input.destroy();
  }
}

/** Adds the event on the line to its run. Returns why the line cannot be used, or undefined. */
function addLine(
  runs: Map<string, Collected>,
  text: string,
  { check, attachments }: ReadRunsOptions,
  runIds: ReadonlySet<string> | undefined,
): string | undefined {
  const parsed = parseJsonLine(text);
  if (parsed.reason !== undefined) return parsed.reason;
  const { value } = parsed;
  if (runIds !== undefined && isPlainObject(value)) {
    const { runId } = value;
    if (typeof runId === 'string' && runId !== '' && !runIds.has(runId)) return undefined;
  }
  const event = eventOf(value);
  if (typeof event === 'string') return event;
  if (event.type === 'AttachmentAdded') {
    keepAttachment(runs, event, attachments);
    return undefined;
  }
  const reason = check?.(event);
  plainResult(
    'readRuns: check(event)',
    reason,
    'return a reason string or undefined from a synchronous check',
  );
  return reason ?? addEvent(runs, event);
}

/** Keeps the attachment of a run that has started and not completed, when its name was asked for. */
function keepAttachment(
  runs: Map<string, Collected>,
  event: AttachmentAdded,
  names: ReadRunsOptions['attachments'],
): void {
  const run = runs.get(event.runId);
  if (run && !run.complete && names?.includes(event.name)) run.attachments.push(event);
}

/** A JSON Lines value, or why the line is invalid. Shared by the run and case readers. */
export function parseJsonLine(
  text: string,
): { value: unknown; reason?: never } | { value?: never; reason: string } {
  // Before the parse, and without it: the answer must not depend on how deep a parser can go.
  if (nestsTooDeep(text)) return { reason: LINE_TOO_DEEP };
  try {
    return { value: JSON.parse(text) as unknown };
  } catch {
    return { reason: INVALID_JSON };
  }
}

/** The event on the line, or why the line is not an event that this reader supports. */
function eventOf(value: unknown): TrialkitEvent | string {
  if (!isPlainObject(value)) return NOT_AN_EVENT;
  const { type, schemaVersion, runId } = value;
  if (typeof type !== 'string') return NOT_AN_EVENT;
  if (schemaVersion !== SCHEMA_VERSION) {
    return `schemaVersion ${describeValue(schemaVersion)} is not supported`;
  }
  if (typeof runId !== 'string' || runId === '') return 'no run id';
  const missing = missingFields(value);
  if (missing.length > 0) return `${type} has no ${missing.join(', ')}`;
  return value as unknown as TrialkitEvent;
}

/** The required fields that the event lacks. A field that is `null` counts as lacking. */
function missingFields(event: Record<string, unknown>): string[] {
  const { type } = event;
  if (typeof type !== 'string' || !Object.hasOwn(REQUIRED_FIELDS, type)) return [];
  return REQUIRED_FIELDS[type as ReadEvent['type']].filter((field) => event[field] == null);
}

/** Adds the event to its run. Returns why it cannot be added, or undefined. */
function addEvent(runs: Map<string, Collected>, event: ReadEvent): string | undefined {
  let run = runs.get(event.runId);
  if (run === undefined) {
    run = { events: [], attachments: [], complete: false };
    runs.set(event.runId, run);
  }
  // RunCompleted is the last event of a run, so a later event is from a second copy of the run.
  if (run.complete) return `an event after RunCompleted of run ${event.runId}`;
  if (event.type === 'RunStarted' && run.events.length > 0) {
    return `RunStarted is not the first event of run ${event.runId}`;
  }
  run.events.push(event);
  run.complete = event.type === 'RunCompleted';
  return undefined;
}

function startsRun(events: ReadEvent[]): events is [RunStarted, ...ReadEvent[]] {
  return events[0]?.type === 'RunStarted';
}

/**
 * True for an error from the file system, such as ENOENT or EACCES: an object with a string `code`.
 * It does not ask for `instanceof Error`, which is `false` for an error that comes from another
 * realm (Jest, Vitest `vmThreads`). This is internal: a test calls it.
 */
export function isSystemError(error: unknown): boolean {
  return (
    typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
  );
}
