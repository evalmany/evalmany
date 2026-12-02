import { createReadStream } from 'node:fs';
import { basename } from 'node:path';
import type { Span } from '@trialkit/core';
import { nestsTooDeep, validateSpans } from '@trialkit/core/internal';
import { discoverJsonlFiles } from '@trialkit/core/internal/node';
import { type ReadableSpan, spansOf } from '@trialkit/core/otel';
import { describeValue, errorMessage, isPlainObject } from '@trialkit/core/util';
import { validJsonSyntax } from './json-syntax.js';

/** The first nanosecond of the year 10000. A trace starts before it: Python cannot print a later date. */
const YEAR_10000_NS = 253_402_300_800_000_000_000n;
const MAX_BYTES = 128 * 1024 * 1024;
const INT_TOKEN = Symbol('AnyValue integer token');

type ObjectValue = Record<string, unknown>;

/** One normalized trace. Spans use core order; recordOrder keeps source order. */
export interface Trace {
  traceId: string;
  rootSpanId: string;
  start: string;
  startUnixNano: string;
  file: string;
  resource: Readonly<Record<string, unknown>>;
  scores: Readonly<Record<string, number>>;
  spans: readonly Span[];
  recordOrder: readonly string[];
}

/** A line, file, or whole trace the reader could not use. */
export interface TraceProblem {
  file: string;
  reason: string;
  line?: number;
  traceId?: string;
}

/** The valid traces and the problems that were left out. */
export interface ReadTracesResult {
  traces: Trace[];
  problems: TraceProblem[];
}

interface SourceSpan {
  traceId: string;
  spanId: string;
  parentId?: string;
  name: string;
  start: bigint;
  end: bigint;
  status: number;
  attributes: ObjectValue;
  resource: ObjectValue;
  scores: Record<string, number>;
}

interface Group {
  file: string;
  spans: SourceSpan[];
  problem?: TraceProblem;
}

/** Reads files and folders of OTLP/JSON, Phoenix pages, or Langfuse observations. */
export async function readTraces(paths: readonly string[]): Promise<ReadTracesResult> {
  if (!(Array.isArray(paths) && paths.every((path) => typeof path === 'string' && path !== ''))) {
    throw new TypeError(
      `readTraces: paths must be an array of non-empty strings, got ${describeValue(paths)}`,
    );
  }
  const groups = new Map<string, Group>();
  const problems: TraceProblem[] = [];
  const count = { bytes: 0 };
  const files = await discoverJsonlFiles(paths, (file) => {
    problems.push({ file, reason: `no .jsonl file in ${file}` });
  });
  for (const file of files) {
    await collectFile(file, count, groups, problems);
  }
  const traces: Trace[] = [];
  for (const [traceId, group] of groups) {
    if (group.problem !== undefined) {
      problems.push(group.problem);
      continue;
    }
    try {
      traces.push(finishTrace(traceId, group));
    } catch (error) {
      problems.push({ file: group.file, traceId, reason: errorMessage(error) });
    }
  }
  return { traces, problems };
}

async function collectFile(
  file: string,
  count: { bytes: number },
  groups: Map<string, Group>,
  problems: TraceProblem[],
): Promise<void> {
  let text: string;
  try {
    text = await readText(file, count);
  } catch (error) {
    if (error instanceof RangeError) throw error;
    problems.push({ file, reason: `cannot read the file (${errorMessage(error)})` });
    return;
  }
  if (file.endsWith('.json')) {
    readLine(text, file, 1, groups, problems);
    return;
  }
  for (const [index, line] of text.split(/\r\n|\n|\r/).entries()) {
    if (!/^[ \t]*$/.test(line)) readLine(line, file, index + 1, groups, problems);
  }
}

async function readText(file: string, count: { bytes: number }): Promise<string> {
  const decoder = new TextDecoder();
  let text = '';
  for await (const chunk of createReadStream(file)) {
    const part = chunk as Buffer;
    count.bytes += part.length;
    if (count.bytes > MAX_BYTES)
      throw new RangeError(`readTraces: input exceeds ${MAX_BYTES} bytes`);
    text += decoder.decode(part, { stream: true });
  }
  return text + decoder.decode();
}

function readLine(
  text: string,
  file: string,
  line: number,
  groups: Map<string, Group>,
  problems: TraceProblem[],
): void {
  if (nestsTooDeep(text)) {
    problems.push({ file, line, reason: 'invalid JSON: nested deeper than 500 levels' });
    return;
  }
  let value: unknown;
  const timestamps = new WeakMap<object, Record<string, string>>();
  try {
    value = JSON.parse(
      text,
      function (this: object, key: string, member: unknown, context?: { source?: string }) {
        if (
          (key === 'intValue' || key === 'int_value') &&
          typeof member === 'number' &&
          context?.source !== undefined
        ) {
          // Validate the token, not the rounded number; keep other JSON objects unchanged.
          Object.defineProperty(this, INT_TOKEN, { value: context.source, configurable: true });
        }
        if (isTimestampKey(key) && typeof member === 'number' && context?.source !== undefined) {
          let fields = timestamps.get(this);
          if (fields === undefined) {
            fields = Object.create(null) as Record<string, string>;
            timestamps.set(this, fields);
          }
          fields[key] = context.source;
        }
        return member;
      },
    );
  } catch {
    problems.push({ file, line, reason: 'invalid JSON' });
    return;
  }
  const report = (error: unknown): void => {
    problems.push({ file, line, reason: errorMessage(error) });
  };
  let leafProblems: TraceProblem[] | undefined;
  for (const { span, resource } of records(value, report)) {
    const problem = addRecord(span, resource, file, line, groups, timestamps.get(span));
    if (problem !== undefined) {
      leafProblems ??= [];
      leafProblems.push(problem);
    }
  }
  // Report structural problems before ungrouped leaf problems in the same document.
  if (leafProblems !== undefined) {
    for (const problem of leafProblems) problems.push(problem);
  }
}

function isTimestampKey(key: string): boolean {
  return (
    key === 'startTimeUnixNano' ||
    key === 'endTimeUnixNano' ||
    key === 'start_time_unix_nano' ||
    key === 'end_time_unix_nano'
  );
}

interface RecordSpan {
  span: ObjectValue;
  resource: ObjectValue;
}
type RecordKind = 'document' | 'resource' | 'scope' | 'span';
interface RecordEntry {
  value: unknown;
  kind: RecordKind;
  resource: ObjectValue;
}
interface RecordChildren {
  values: unknown[];
  kind: RecordKind;
  resource: ObjectValue;
}
const RECORD_LABELS = {
  document: 'trace document',
  resource: 'resource span',
  scope: 'scope span',
  span: 'span',
} as const;

function* records(value: unknown, report: (error: unknown) => void): Iterable<RecordSpan> {
  const pending: RecordEntry[] = [{ value, kind: 'document', resource: {} }];
  for (let entry = pending.pop(); entry !== undefined; entry = pending.pop()) {
    let child: RecordChildren | RecordSpan | undefined;
    try {
      child = recordChildren(entry);
    } catch (error) {
      report(error);
      continue;
    }
    if (child === undefined) continue;
    if ('span' in child) {
      yield child;
      continue;
    }
    for (let index = child.values.length - 1; index >= 0; index--) {
      pending.push({ value: child.values[index], kind: child.kind, resource: child.resource });
    }
  }
}

function recordChildren({
  value,
  kind,
  resource,
}: RecordEntry): RecordChildren | RecordSpan | undefined {
  if (kind === 'document' && Array.isArray(value)) {
    return { values: value, kind: 'document', resource };
  }
  const item = object(value, RECORD_LABELS[kind]);
  if (kind === 'span') return { span: item, resource };
  if (kind === 'resource') {
    const raw = item['resource'] == null ? {} : object(item['resource'], 'resource');
    const checkedResource = attributesOf(raw['attributes']);
    return {
      values: optionalList(
        field(item, 'scopeSpans', 'scope_spans') ??
          field(item, 'instrumentationLibrarySpans', 'instrumentation_library_spans'),
        'scope spans',
      ),
      kind: 'scope',
      resource: checkedResource,
    };
  }
  if (kind === 'scope') {
    return { values: optionalList(item['spans'], 'spans'), kind: 'span', resource };
  }

  const resources = field(item, 'resourceSpans', 'resource_spans');
  if (resources != null) {
    return { values: list(resources, 'resourceSpans'), kind: 'resource', resource };
  }
  if (Array.isArray(item['data'])) {
    return { values: item['data'], kind: 'document', resource };
  }
  if (field(item, 'traceId', 'trace_id') != null) return { span: item, resource };
  if (Object.hasOwn(item, 'resourceSpans') || Object.hasOwn(item, 'resource_spans')) return;
  throw new TypeError('not an OTLP trace document or observation');
}

function addRecord(
  raw: ObjectValue,
  resource: ObjectValue,
  file: string,
  line: number,
  groups: Map<string, Group>,
  timestamps: Record<string, string> | undefined,
): TraceProblem | undefined {
  let traceId: string;
  try {
    traceId = identifier(field(raw, 'traceId', 'trace_id'), 32, 'traceId');
  } catch (error) {
    return { file, line, reason: errorMessage(error) };
  }
  let group = groups.get(traceId);
  if (group === undefined) {
    group = { file, spans: [] };
    groups.set(traceId, group);
  }
  try {
    group.spans.push(parseSpan(raw, resource, traceId, timestamps));
  } catch (error) {
    group.problem ??= { file, line, traceId, reason: errorMessage(error) };
  }
  return undefined;
}

function parseSpan(
  raw: ObjectValue,
  resource: ObjectValue,
  traceId: string,
  timestamps: Record<string, string> | undefined,
): SourceSpan {
  const langfuse = Object.hasOwn(raw, 'id') && Object.hasOwn(raw, 'startTime');
  const spanId = identifier(langfuse ? raw['id'] : field(raw, 'spanId', 'span_id'), 16, 'spanId');
  const parent = langfuse
    ? raw['parentObservationId']
    : field(raw, 'parentSpanId', 'parent_span_id');
  const parentId =
    parent == null || parent === '' || parent === '0000000000000000'
      ? undefined
      : identifier(parent, 16, 'parentSpanId');
  const start = langfuse
    ? isoTime(raw['startTime'])
    : nanoTime(raw, timestamps, 'startTimeUnixNano', 'start_time_unix_nano');
  const end = langfuse
    ? isoTime(raw['endTime'])
    : nanoTime(raw, timestamps, 'endTimeUnixNano', 'end_time_unix_nano');
  if (end < start) {
    throw new TypeError(`span end timestamp ${end} must not precede start timestamp ${start}`);
  }
  const attributes = spanAttributes(raw, langfuse);
  let status = 0;
  if (langfuse) status = raw['level'] === 'ERROR' ? 2 : 0;
  else status = statusCode(raw['status']);
  const name = raw['name'];
  if (typeof name !== 'string' || name === '') {
    throw new TypeError(`span name must be a non-empty string, got ${describeValue(name)}`);
  }
  return {
    traceId,
    spanId,
    ...(parentId === undefined ? {} : { parentId }),
    name,
    start,
    end,
    status,
    attributes,
    resource,
    scores: eventScores(raw['events']),
  };
}

function spanAttributes(raw: ObjectValue, langfuse: boolean): ObjectValue {
  const attributes = attributesOf(raw['attributes']);
  if (langfuse) {
    if (Object.hasOwn(raw, 'input')) attributes['input.value'] = parseText(raw['input']);
    if (Object.hasOwn(raw, 'output')) attributes['output.value'] = parseText(raw['output']);
  } else {
    decodeMime(attributes, 'input');
    decodeMime(attributes, 'output');
  }
  return attributes;
}

function identifier(value: unknown, length: number, name: string): string {
  if (
    typeof value !== 'string' ||
    value.length !== length ||
    !/^[0-9a-f]+$/i.test(value) ||
    /^0+$/.test(value)
  ) {
    throw new TypeError(
      `${name} must be a nonzero ${length}-digit hexadecimal id, got ${describeValue(value)}`,
    );
  }
  return value.toLowerCase();
}

function nanoTime(
  raw: ObjectValue,
  timestamps: Record<string, string> | undefined,
  camel: string,
  snake: string,
): bigint {
  const key = raw[camel] == null ? snake : camel;
  const value = raw[key];
  const token = timestamps?.[key];
  const digits = token ?? value;
  if (typeof digits === 'string' && digits !== '' && !/\D/.test(digits)) return BigInt(digits);
  if (typeof value === 'number' && Number.isFinite(value)) {
    // Keep the former finite-number range for decimal and exponent tokens.
    const integer = decimalInteger(token ?? String(value), 309);
    if (integer !== undefined && integer >= 0n) return integer;
  }
  throw new TypeError(
    `timestamp must be non-negative integer nanoseconds, got ${describeValue(value)}`,
  );
}

function isoTime(value: unknown): bigint {
  const match =
    typeof value === 'string'
      ? /^(\d{4}-\d{2}-\d{2}[Tt ]\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:?\d{2})?$/i.exec(
          value,
        )
      : null;
  if (match === null)
    throw new TypeError(`timestamp must be an ISO date, got ${describeValue(value)}`);
  const base = (match[1] as string).replace(/[t ]/, 'T');
  const date = new Date(`${base}Z`);
  const ms = Date.parse(`${base}${match[3] ?? 'Z'}`);
  if (
    !Number.isFinite(ms) ||
    ms < 0 ||
    !Number.isFinite(date.getTime()) ||
    date.toISOString().slice(0, 19) !== base
  ) {
    throw new TypeError(`timestamp must be an ISO date, got ${describeValue(value)}`);
  }
  return BigInt(ms) * 1_000_000n + BigInt((match[2] ?? '').padEnd(9, '0'));
}

function statusCode(value: unknown): number {
  if (value == null) return 0;
  const code = object(value, 'status')['code'] ?? 0;
  if (code === 'STATUS_CODE_UNSET') return 0;
  if (code === 'STATUS_CODE_OK') return 1;
  if (code === 'STATUS_CODE_ERROR') return 2;
  return code as number;
}

function decodeMime(attributes: ObjectValue, prefix: string): void {
  const mime = attributes[`${prefix}.mime_type`];
  if (typeof mime !== 'string' || !Object.hasOwn(attributes, `${prefix}.value`)) return;
  const mediaType = (mime.split(';', 1)[0] ?? '').replace(/^[ \t]+|[ \t]+$/g, '').toLowerCase();
  if (mediaType === 'application/json' || mediaType.endsWith('+json')) {
    attributes[`${prefix}.value`] = parseText(attributes[`${prefix}.value`]);
  }
}

function parseText(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  if (nestsTooDeep(value)) {
    if (validJsonSyntax(value)) throw new TypeError('invalid JSON: nested deeper than 500 levels');
    return value;
  }
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return value;
  }
}

function eventScores(events: unknown): Record<string, number> {
  const scores: Record<string, number> = Object.create(null) as Record<string, number>;
  for (const event of optionalList(events, 'events')) {
    const item = object(event, 'event');
    if (item['name'] !== 'gen_ai.evaluation.result') continue;
    const attrs = attributesOf(item['attributes']);
    const name = attrs['gen_ai.evaluation.name'];
    const value = attrs['gen_ai.evaluation.score.value'];
    // `anyValue` refuses a number that is not finite, so a number here is a finite score.
    if (typeof name === 'string' && name !== '' && typeof value === 'number') scores[name] = value;
  }
  return scores;
}

function attributesOf(value: unknown): ObjectValue {
  const result: ObjectValue = Object.create(null) as ObjectValue;
  for (const entry of optionalList(value, 'attributes')) {
    const pair = object(entry, 'attribute');
    const key = pair['key'];
    if (typeof key !== 'string' || Object.hasOwn(result, key))
      throw new TypeError(`attribute key must be a unique string, got ${describeValue(key)}`);
    result[key] = anyValue(pair['value'], 0);
  }
  return result;
}

function anyValue(value: unknown, depth: number): unknown {
  if (depth > 64) throw new TypeError('AnyValue exceeds 64 levels');
  const item = object(value, 'AnyValue');
  const present = Object.entries(item).filter(([, part]) => part != null);
  if (present.length === 0) return null;
  if (present.length !== 1) throw new TypeError('AnyValue must have one value');
  const [key, member] = present[0] as [string, unknown];
  switch (key) {
    case 'stringValue':
    case 'string_value':
    case 'bytesValue':
    case 'bytes_value':
      if (typeof member !== 'string') throw new TypeError('AnyValue string must be a string');
      return member;
    case 'boolValue':
    case 'bool_value':
      if (typeof member !== 'boolean') throw new TypeError('AnyValue bool must be a boolean');
      return member;
    case 'intValue':
    case 'int_value':
      return anyInteger(typeof member === 'number' && INT_TOKEN in item ? item[INT_TOKEN] : member);
    case 'doubleValue':
    case 'double_value':
      return anyNumber(member);
    case 'arrayValue':
    case 'array_value':
      return optionalList(object(member, 'array value')['values'], 'array values').map((entry) =>
        anyValue(entry, depth + 1),
      );
    case 'kvlistValue':
    case 'kvlist_value':
      return anyObject(member, depth);
    default:
      throw new TypeError(`unknown AnyValue field ${key}`);
  }
}

/** Parse the decimal before rounding; bound the number of digits before building a bigint. */
function decimalInteger(text: string, maxDigits = 19): bigint | undefined {
  const match = /^(-?)(0|[1-9][0-9]*)(?:\.([0-9]+))?(?:[eE]([+-]?[0-9]+))?$/.exec(text);
  if (match === null || match[0] !== text) return undefined;
  const [, sign, whole, fraction = '', exponent = '0'] = match;
  const digits = `${whole}${fraction}`.replace(/^0+/, '');
  if (digits === '') return 0n;
  let end = digits.length;
  while (digits[end - 1] === '0') end--;
  const zeros = digits.length - end - fraction.length + Number(exponent);
  if (zeros < 0 || end + zeros > maxDigits) return undefined;
  return BigInt(`${sign}${digits.slice(0, end)}${'0'.repeat(zeros)}`);
}

function anyInteger(member: unknown): number {
  if (typeof member === 'string') {
    const integer = decimalInteger(member);
    if (integer !== undefined && integer >= -(1n << 63n) && integer < 1n << 63n) {
      return Number(integer);
    }
  } else if (typeof member === 'number' && Number.isSafeInteger(member)) {
    return member;
  }
  throw new TypeError('AnyValue int must be a signed 64-bit integer');
}

function anyNumber(member: unknown): number {
  const validString =
    typeof member === 'string' && /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(member);
  const number = typeof member === 'number' || validString ? Number(member) : NaN;
  if (!Number.isFinite(number)) throw new TypeError('AnyValue number must be finite');
  return number;
}

function anyObject(member: unknown, depth: number): ObjectValue {
  const entries = optionalList(object(member, 'kvlist value')['values'], 'kvlist values');
  const result: ObjectValue = Object.create(null) as ObjectValue;
  for (const entry of entries) {
    const pair = object(entry, 'kvlist entry');
    const name = pair['key'];
    if (typeof name !== 'string' || Object.hasOwn(result, name))
      throw new TypeError('kvlist key must be a unique string');
    result[name] = anyValue(pair['value'], depth + 1);
  }
  return result;
}

function field(value: ObjectValue, camel: string, snake: string): unknown {
  return value[camel] ?? value[snake];
}
function object(value: unknown, name: string): ObjectValue {
  if (!isPlainObject(value)) throw new TypeError(`${name} must be an object`);
  return value;
}
function list(value: unknown, name: string): unknown[] {
  if (!Array.isArray(value)) throw new TypeError(`${name} must be an array`);
  return value;
}

function optionalList(value: unknown, name: string): unknown[] {
  return value == null ? [] : list(value, name);
}

function finishTrace(traceId: string, group: Group): Trace {
  const { spans } = group;
  const roots = spans.filter((span) => span.parentId === undefined);
  if (roots.length !== 1)
    throw new TypeError(`trace must have exactly one root, got ${roots.length}`);
  const root = roots[0] as SourceSpan;
  const byId = new Map(spans.map((span) => [span.spanId, span]));
  for (const span of spans) {
    if (span.parentId !== undefined && !byId.has(span.parentId))
      throw new TypeError(`missing parent ${span.parentId}`);
  }
  let first = root.start;
  for (const span of spans) if (span.start < first) first = span.start;
  if (first >= YEAR_10000_NS) {
    throw new TypeError('trace start must be before the year 10000');
  }
  const originMs = first / 1_000_000n;
  const sources: ReadableSpan[] = spans.map((span) => ({
    name: span.name,
    spanContext: () => ({ traceId, spanId: span.spanId }),
    ...(span.parentId === undefined
      ? {}
      : { parentSpanContext: { traceId, spanId: span.parentId } }),
    startTime: hrTime(span.start),
    endTime: hrTime(span.end),
    status: { code: span.status },
    attributes: span.attributes,
    ended: true,
  }));
  // Epoch milliseconds cannot represent sub-millisecond origins exactly. Import and order first,
  // then validate times computed from integer nanosecond differences.
  const converted = validateSpans(
    spansOf(sources).map((span) => {
      const source = byId.get(span.spanId) as SourceSpan;
      return {
        ...span,
        start: Number(source.start - first) / 1_000_000,
        end: Number(source.end - first) / 1_000_000,
      };
    }),
    'readTraces',
  );
  const scores: Record<string, number> = Object.create(null) as Record<string, number>;
  for (const span of spans) Object.assign(scores, span.scores);
  return {
    traceId,
    rootSpanId: root.spanId,
    start: new Date(Number(originMs)).toISOString(),
    startUnixNano: first.toString(),
    file: basename(group.file),
    resource: root.resource,
    scores,
    spans: converted,
    recordOrder: spans.map((span) => span.spanId),
  };
}

function hrTime(ns: bigint): [number, number] {
  return [Number(ns / 1_000_000_000n), Number(ns % 1_000_000_000n)];
}
