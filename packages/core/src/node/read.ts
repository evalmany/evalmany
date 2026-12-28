import { createReadStream } from 'node:fs';
import { misuse } from '../brands.js';
import { type EvalmanyEvent, SCHEMA_VERSION } from '../events.js';
import { INVALID_JSON, isPlainObject, parseJsonLine } from '../json.js';
import { describeValue, errorMessage } from '../text.js';
import { optionNames, plainResult, rejectUnknownKeys, requirePlainFunction } from '../validate.js';
import { discoverJsonlFiles } from './discover.js';

/** A history envelope. Payload fields are unchecked, even for a known event type. */
export interface ReadEvent extends Record<string, unknown> {
  type: string;
  runId: string;
  schemaVersion: typeof SCHEMA_VERSION;
}

type ReadAttachment = ReadEvent & { type: 'AttachmentAdded'; name: string };
type KnownType = Exclude<EvalmanyEvent['type'], 'AttachmentAdded'>;

/** One run, as one file holds it. */
export interface ReadRun {
  runId: string;
  /** The events in file order. The first has the `RunStarted` tag. */
  events: [ReadEvent & { type: 'RunStarted' }, ...ReadEvent[]];
  /**
   * The `AttachmentAdded` events of the run whose names are in `ReadRunsOptions.attachments`, in
   * file order. Apart from the envelope and name, their fields are unchecked.
   */
  attachments: ReadAttachment[];
  /** Whether the run ends with a `RunCompleted` tag, not whether its summary is valid. */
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
  /** First JSON or schema rejection after the last accepted completion in this file. */
  unreadTail?: ReadProblem;
}

/** Options of `readRuns`. */
export interface ReadRunsOptions {
  /**
   * Returns why an event cannot be used, or `undefined` (or `null`) when it can. The reader leaves such an event
   * out and reports the reason with the number of its line. It calls `check` for every event except
   * `AttachmentAdded`, after checking the envelope and required-field presence.
   */
  check?: ((event: ReadEvent) => string | null | undefined) | undefined;
  /**
   * The names of the `AttachmentAdded` events to return in `ReadRun.attachments`, for example
   * `['run']`: the input and output of each task call. Default: none, because an attachment can be
   * large. An attachment of a run that has not started, or has completed, is left out as it is
   * without this option, so the problems of a file do not depend on it.
   */
  attachments?: readonly string[] | undefined;
  /** Keeps attachment headers (not values) for this case. Explicitly named attachments keep their values. */
  attachmentNamesForCase?: string | undefined;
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
  attachmentNamesForCase: true,
});

const CUT_OFF = `${INVALID_JSON} (the line is cut off, or the file is not JSON Lines)`;
const NOT_AN_EVENT = 'not an evalmany event';

/**
 * The fields that the schema requires in each event besides `type`, `schemaVersion` and `runId`,
 * which the reader checks first (the `required` lists of `spec/schemas/events.schema.json`). It
 * checks that they are there, not their values. `AttachmentAdded` has no entry, because the reader
 * does not check its fields. This is internal: a test compares it with the schema.
 */
export const REQUIRED_FIELDS: Readonly<Record<KnownType, readonly string[]>> = {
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
  attachments: ReadAttachment[];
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
 * A line with an invalid envelope or a missing required field is left out, as is an event that
 * `check` rejects. The reader preserves unknown types and does not validate payload values.
 * A line is not valid when it is not JSON or its arrays and objects nest deeper than 500 levels:
 * the same as in the Python reader, which cannot read a deeper value. A number that is not a
 * finite double, an integer of 400 digits for example, is `Infinity` or `-Infinity`, as in the
 * Python reader. The reader groups the events by run id. It keeps a run only when its first event
 * is `RunStarted`, and it leaves out an event after `RunCompleted`. A run that is in more than one
 * file comes from the first file only. Each of these cases is a `ReadProblem`.
 *
 * `AttachmentAdded` events stay out of `events`; pass `options.attachments` to keep named ones in
 * `ReadRun.attachments`. Pass `options.runIds` to include only specific run ids (an empty list
 * selects none, omitting unselected runs silently before field checks). Unknown option keys throw
 * `TypeError`.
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
    options.attachmentNamesForCase !== undefined &&
    (typeof options.attachmentNamesForCase !== 'string' || options.attachmentNamesForCase === '')
  ) {
    throw new TypeError(
      `readRuns: attachmentNamesForCase must be a non-empty string, got ${describeValue(options.attachmentNamesForCase)}`,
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
  for (const file of await discoverJsonlFiles(paths)) {
    const { runs, ...found } = await readFileRuns(file, options, runIds);
    const fresh: ReadRun[] = [];
    for (const run of runs) {
      const first = firstFileOf.get(run.runId);
      if (first === undefined) {
        firstFileOf.set(run.runId, file);
        fresh.push(run);
      } else {
        found.problems.push({ reason: `run ${run.runId} is also in ${first}` });
      }
    }
    yield { file, runs: fresh, ...found };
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
  let unreadTail: ReadProblem | undefined;
  try {
    for await (const { number, text } of contentLines(file)) {
      last = number;
      const result = addLine(collected, text, options, runIds);
      if (result === COMPLETED) unreadTail = undefined;
      else if (result !== undefined) {
        const problem = {
          line: number,
          reason: typeof result === 'string' ? result : result[UNREAD],
        };
        problems.push(problem);
        if (typeof result !== 'string') unreadTail ??= problem;
      }
    }
  } catch (error) {
    if (!(error instanceof Unreadable)) throw error;
    return {
      runs: [],
      problems: [{ reason: `cannot read the file (${error.message})` }],
      status: 'unreadable',
    };
  }
  return finishFile(collected, problems, last, unreadTail);
}

function finishFile(
  collected: Map<string, Collected>,
  problems: ReadProblem[],
  last: number,
  unreadTail: ReadProblem | undefined,
): Omit<FileRuns, 'file'> {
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
    ...(unreadTail !== undefined && { unreadTail }),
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

const COMPLETED = Symbol('accepted completion');
const UNREAD = Symbol('JSON or schema rejection');
type UnreadLine = { [UNREAD]: string };

/** Adds the event on the line to its run. Returns a rejection reason or marks a completion. */
function addLine(
  runs: Map<string, Collected>,
  text: string,
  { check, attachments, attachmentNamesForCase }: ReadRunsOptions,
  runIds: ReadonlySet<string> | undefined,
): string | typeof COMPLETED | UnreadLine | undefined {
  const parsed = parseJsonLine(text);
  if (parsed.reason !== undefined) return { [UNREAD]: parsed.reason };
  const { value } = parsed;
  if (runIds !== undefined && isPlainObject(value)) {
    const { runId } = value;
    if (typeof runId === 'string' && runId !== '' && !runIds.has(runId)) return undefined;
  }
  const event = eventOf(value);
  if (typeof event === 'string' || UNREAD in event) return event;
  if (event.type === 'AttachmentAdded') {
    keepAttachment(runs, event, attachments, attachmentNamesForCase);
    return undefined;
  }
  const reason = check?.(event);
  plainResult(
    'readRuns: check(event)',
    reason,
    'return a reason string or undefined from a synchronous check',
  );
  if (reason != null && typeof reason !== 'string') {
    throw misuse(
      new TypeError(
        `readRuns: check(event) must return a reason string, undefined or null, got ${describeValue(reason)}`,
      ),
    );
  }
  const result = reason ?? addEvent(runs, event);
  return result === undefined && event.type === 'RunCompleted' ? COMPLETED : result;
}

/** Keeps the attachment of a run that has started and not completed, when its name was asked for. */
function keepAttachment(
  runs: Map<string, Collected>,
  event: ReadEvent,
  names: ReadRunsOptions['attachments'],
  caseFilter: string | undefined,
): void {
  const run = runs.get(event.runId);
  if (!run || run.complete) return;
  const { name, caseId, trial } = event;
  if (typeof name !== 'string') return;
  if (names?.includes(name)) run.attachments.push(event as ReadAttachment);
  else if (caseFilter !== undefined && caseId === caseFilter) {
    run.attachments.push({
      type: 'AttachmentAdded',
      runId: event.runId,
      schemaVersion: event.schemaVersion,
      name,
      caseId,
      trial,
    });
  }
}

/** The event on the line, or why the line is not an event that this reader supports. */
function eventOf(value: unknown): ReadEvent | string | UnreadLine {
  if (!isPlainObject(value)) return NOT_AN_EVENT;
  const { type, schemaVersion, runId } = value;
  if (typeof type !== 'string') return NOT_AN_EVENT;
  if (schemaVersion !== SCHEMA_VERSION) {
    return { [UNREAD]: `schemaVersion ${describeValue(schemaVersion)} is not supported` };
  }
  if (typeof runId !== 'string' || runId === '') return 'no run id';
  const missing = missingFields(value, type);
  if (missing.length > 0) return `${type} has no ${missing.join(', ')}`;
  return value as ReadEvent;
}

/** The required fields that the event lacks. A field that is `null` counts as lacking. */
function missingFields(event: Record<string, unknown>, type: string): string[] {
  if (!Object.hasOwn(REQUIRED_FIELDS, type)) return [];
  return REQUIRED_FIELDS[type as KnownType].filter((field) => event[field] == null);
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

function startsRun(events: ReadEvent[]): events is ReadRun['events'] {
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
