import { describeValue } from './describe.js';
import { eventProblem, isPlainObject } from './json.js';
import { misuse } from './marks.js';

export const LOG_ATTACHMENT = 'trialkit.log.v1';
const MAX_ENTRY_BYTES = 8192;
/** Maximum total bytes of log payloads in one trial. */
export const MAX_LOG_BYTES = 262_144;
/** Maximum log entries in one trial. */
export const MAX_LOGS = 1000;

export interface LogEntry {
  sequence: number;
  offsetMs: number;
  message: string;
  data?: unknown;
}

/** Internal diagnostics from a trial that skipped without a TrialCompleted event. */
export const SKIPPED_LOGS = Symbol('skipped trial logs');
export interface SkippedLogs {
  trial: number;
  attachments: readonly { name: string; value: unknown }[];
}

/** Checks a log attachment from an untrusted history. */
export function isLogEntry(value: unknown): value is LogEntry {
  if (!isPlainObject(value)) return false;
  const { sequence, offsetMs, message, data } = value;
  if (Object.keys(value).some((key) => !['sequence', 'offsetMs', 'message', 'data'].includes(key)))
    return false;
  if (
    typeof sequence !== 'number' ||
    !Number.isInteger(sequence) ||
    sequence < 1 ||
    sequence > MAX_LOGS
  )
    return false;
  if (typeof offsetMs !== 'number' || !Number.isFinite(offsetMs) || offsetMs < 0) return false;
  if (typeof message !== 'string' || (Object.hasOwn(value, 'data') && data == null)) return false;
  if (eventProblem(value, 1) !== undefined) return false;
  return new TextEncoder().encode(JSON.stringify(value)).byteLength <= MAX_ENTRY_BYTES;
}

/** Validates and snapshots a new log before its attachment is emitted. */
export function createLog(
  message: unknown,
  data: unknown,
  sequence: number,
  offsetMs: number,
  priorBytes: number,
): { entry: LogEntry; bytes: number } {
  if (sequence > MAX_LOGS) invalid(`count must be at most ${MAX_LOGS}`, sequence);
  if (typeof message !== 'string') invalid('message must be a string', message);
  const payload = { sequence, offsetMs, message, ...(data != null && { data }) };
  Object.setPrototypeOf(payload, null);
  let text: string;
  let snapshot: LogEntry;
  try {
    text = JSON.stringify(payload, function (key, value: unknown) {
      if (this === payload && key === 'data' && value === null) {
        throw new TypeError('data became null');
      }
      return checkedMember(value);
    });
    snapshot = JSON.parse(text) as LogEntry;
  } catch {
    invalid('data must be JSON (serialization failed)', 'unserializable value');
  }
  const problem = eventProblem(snapshot, 1);
  if (problem !== undefined) invalid(`data must be JSON (${problem})`, 'invalid value');
  const size = new TextEncoder().encode(text).byteLength;
  if (size > MAX_ENTRY_BYTES)
    invalid(`payload must not exceed ${MAX_ENTRY_BYTES} UTF-8 bytes`, size);
  const bytes = priorBytes + size;
  if (bytes > MAX_LOG_BYTES)
    invalid(`total payloads must not exceed ${MAX_LOG_BYTES} UTF-8 bytes`, bytes);
  return { entry: snapshot, bytes };
}

function checkedMember(value: unknown): unknown {
  if (
    value === undefined ||
    typeof value === 'function' ||
    typeof value === 'symbol' ||
    typeof value === 'bigint' ||
    (typeof value === 'number' && !Number.isFinite(value))
  ) {
    throw new TypeError('value is not JSON');
  }
  if (typeof value !== 'object' || value === null) return value;
  if (Object.getOwnPropertySymbols(value).length > 0)
    throw new TypeError('symbol-keyed properties are not JSON');
  if (Array.isArray(value)) checkArray(value);
  else {
    if (!isPlainObject(value)) throw new TypeError('object is not JSON');
    if (Object.getOwnPropertyNames(value).length !== Object.keys(value).length)
      throw new TypeError('non-enumerable properties are not JSON');
  }
  return value;
}

function checkArray(value: unknown[]): void {
  if (value.length > MAX_ENTRY_BYTES) throw new TypeError('array is too large');
  for (let index = 0; index < value.length; index++) {
    if (!Object.hasOwn(value, index)) throw new TypeError('sparse arrays are not JSON');
  }
  if (
    Object.getOwnPropertyNames(value).some(
      (name) => name !== 'length' && (!/^(0|[1-9]\d*)$/.test(name) || Number(name) >= value.length),
    )
  )
    throw new TypeError('array properties are not JSON');
}

function invalid(rule: string, value: unknown): never {
  throw misuse(new TypeError(`ctx.log: ${rule}, got ${describeValue(value)}`));
}

/** Bounded diagnostics for reporters and runner adapters. */
export function formatLogs(attachments: readonly { name: string; value: unknown }[]): string[] {
  const entries = attachments.filter(
    (item) => item.name === LOG_ATTACHMENT && isLogEntry(item.value),
  );
  const lines: string[] = [];
  let remaining = 4096;
  for (const item of entries.slice(0, 20)) {
    const entry = item.value as LogEntry;
    const detail = entry.data === undefined ? '' : ` ${JSON.stringify(entry.data)}`;
    const text = `#${entry.sequence} +${entry.offsetMs} ms ${entry.message}${detail}`;
    const chars = Array.from(text);
    const clipped = chars.length > 300 ? `${chars.slice(0, 300).join('')}…` : text;
    if (clipped.length + 1 > remaining) break;
    lines.push(clipped);
    remaining -= clipped.length + 1;
  }
  if (entries.length > lines.length)
    lines.push(`${entries.length - lines.length} log(s) omitted; see source JSONL`);
  return lines;
}
