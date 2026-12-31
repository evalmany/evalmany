// What a scenario run may differ in, and why. Everything else in an event is the payload and
// must match. `comparableEvents` applies these replacements, then `eventDifference` names the
// first field that still differs:
// - `runId`: each run generates its own id.
// - `time`: the timestamp is the wall clock when the event was emitted.
// - `durationMs` on a trial and on the run summary: elapsed time depends on the machine.
// - `offsetMs` of a `ctx.log` attachment (`evalmany.log.v1`): it is the time from the start of
//   the trial to the log call. The sequence, message and data stay.
// - `error.stack`, including `cause.stack`: the trace names the files of the language that
//   threw. The error name and message stay.
// - `library.name`: it is the package name of that language (`@evalmany/core` or
//   `evalmany-core`). An unexpected name stays in place so the comparison fails.
// - `library.version`: convert a Python alpha spelling to its npm spelling. The version
//   numbers still have to match.
// Events of cases that run at the same time interleave, and that mix is not part of the
// contract. That happens only when concurrency is above 1. Then a stable sort groups the events
// by case, in dataset order. Events that share a case keep the order they were emitted in,
// including `CaseStarted`, the trials and `CaseCompleted`. When concurrency is 1, the event
// order stays: a serial run has one order, and a change of that order is a difference.
// Two objects are the same when their keys and values are the same. The order of keys is not a
// field of the payload, so it is not one of the replacements above.
import { clip } from './check.mjs';

/** The attachment name `ctx.log` records. */
const LOG_ATTACHMENT = 'evalmany.log.v1';

/**
 * Where an event sits when cases ran together. Events with no case stay at the ends:
 * `RunStarted` first, and the checks and `RunCompleted` after the cases.
 */
function casePlace(event, order, caseCount) {
  if (event.type === 'RunStarted') return -1;
  if (!Object.hasOwn(event, 'caseId')) return caseCount;
  return order.get(event.caseId) ?? caseCount + 1;
}

/** Groups events by case, in dataset order. Events of one case keep their order. */
function groupByCase(events, caseIds) {
  const order = new Map(caseIds.map((id, index) => [id, index]));
  const caseCount = caseIds.length;
  return events.toSorted(
    (left, right) => casePlace(left, order, caseCount) - casePlace(right, order, caseCount),
  );
}

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Drops stack frames. The name and the message of the error stay. */
function deleteStacks(error) {
  delete error.stack;
  if (isRecord(error.cause)) deleteStacks(error.cause);
}

function normalizeLibrary(library, libraryName) {
  if (library?.name !== libraryName) return;
  library.name = '<library>';
  if (libraryName === 'evalmany-core' && typeof library.version === 'string') {
    library.version = library.version.replace(/^(\d+\.\d+\.\d+)a(\d+)$/, '$1-alpha.$2');
  }
}

/** One event with the fields that are allowed to differ replaced. */
function normalizeEvent(event, libraryName) {
  // Each run generates its own id.
  if (typeof event.runId === 'string' && event.runId !== '') event.runId = '<run>';
  // The timestamp is the wall clock at the moment of the emit.
  if (typeof event.time === 'string' && !Number.isNaN(Date.parse(event.time))) {
    event.time = '<time>';
  }
  if (event.type === 'TrialCompleted') {
    // Elapsed time of the trial.
    if (typeof event.durationMs === 'number') event.durationMs = 0;
    if (isRecord(event.error)) deleteStacks(event.error);
  }
  if (event.type === 'RunCompleted' && typeof event.summary?.durationMs === 'number') {
    // Elapsed time of the run.
    event.summary.durationMs = 0;
  }
  if (event.type === 'RunStarted') normalizeLibrary(event.library, libraryName);
  if (
    event.type === 'AttachmentAdded' &&
    event.name === LOG_ATTACHMENT &&
    isRecord(event.value) &&
    typeof event.value.offsetMs === 'number'
  ) {
    // Time from the start of the trial to the log call.
    event.value.offsetMs = 0;
  }
  return event;
}

/**
 * The events to compare. `concurrency` 1 keeps their order. Above 1, cases may interleave, so
 * the events are grouped by case. `libraryName` is the package name that language records on
 * `RunStarted`.
 */
export function comparableEvents(events, caseIds, libraryName, concurrency = 1) {
  const ordered = concurrency > 1 ? groupByCase(events, caseIds) : events;
  return ordered.map((event) => normalizeEvent(structuredClone(event), libraryName));
}

function shown(value) {
  const text = JSON.stringify(value);
  return clip(text ?? 'undefined');
}

function sameNumber(left, right) {
  // `-0` and `0` are one JSON number. `NaN` equals itself here, and nowhere else.
  return Object.is(left, right) || left === right;
}

/** The difference at `path`, when the two values are not the same. */
function differ(path, left, right) {
  return { path, left, right };
}

/** The first element that differs, or a difference of the arrays themselves. */
function arrayDifference(left, right, path) {
  if (!(Array.isArray(left) && Array.isArray(right)) || left.length !== right.length) {
    return differ(path, left, right);
  }
  for (let index = 0; index < left.length; index++) {
    const found = firstDifference(left[index], right[index], `${path}[${index}]`);
    if (found) return found;
  }
  return undefined;
}

/**
 * The first field that differs. Two objects are equal when they have the same keys and values:
 * the order of keys in the event is not part of the payload.
 */
function recordDifference(left, right, path) {
  if (!(isRecord(left) && isRecord(right))) return differ(path, left, right);
  const keys = [...new Set([...Object.keys(left), ...Object.keys(right)])].sort();
  for (const key of keys) {
    const found = firstDifference(left[key], right[key], `${path}.${key}`);
    if (found) return found;
  }
  return undefined;
}

/** The first field that differs, or `undefined` when the two values are the same JSON. */
function firstDifference(left, right, path = '$') {
  if (typeof left === 'number' && typeof right === 'number') {
    return sameNumber(left, right) ? undefined : differ(path, left, right);
  }
  if (Array.isArray(left) || Array.isArray(right)) return arrayDifference(left, right, path);
  if (isRecord(left) || isRecord(right)) return recordDifference(left, right, path);
  return Object.is(left, right) ? undefined : differ(path, left, right);
}

/** A short description of the first difference, or `undefined` when the lists match. */
export function eventDifference(left, right) {
  if (left.length !== right.length) return `count ${left.length} !== ${right.length}`;
  for (const [index, event] of left.entries()) {
    const other = right[index];
    const found = firstDifference(event, other);
    if (found === undefined) continue;
    const type = event?.type ?? other?.type ?? 'event';
    return `${index} ${type} ${found.path}: ${shown(found.left)} !== ${shown(found.right)}`;
  }
  return undefined;
}
