import { misuse } from './brands.js';
import { isObject, isPlainObject } from './json.js';
import { checkSpanCount, type Span, spanError, validateSpans } from './spans.js';
import { optionNames, rejectUnknownKeys } from './validate.js';

const NANOSECONDS_PER_SECOND = 1_000_000_000n;
const NANOSECONDS_PER_MILLISECOND = 1_000_000n;
const JSON_ENCODED_ATTRIBUTES: Record<string, true> = {
  'gen_ai.input.messages': true,
  'gen_ai.output.messages': true,
  'gen_ai.system_instructions': true,
  'gen_ai.tool.definitions': true,
  'gen_ai.tool.call.arguments': true,
  'gen_ai.tool.call.result': true,
};

/** The OpenTelemetry span-context fields this converter reads. */
export interface SpanContext {
  readonly traceId: string;
  readonly spanId: string;
}

/** The finished OpenTelemetry SDK span fields this converter reads. No SDK package is required. */
export interface ReadableSpan {
  readonly name: string;
  readonly spanContext: () => SpanContext;
  readonly parentSpanContext?: SpanContext | undefined;
  readonly startTime: readonly [number, number];
  readonly endTime: readonly [number, number];
  readonly status: { readonly code: number };
  readonly attributes: Readonly<Record<string, unknown>>;
  readonly ended: boolean;
}

/**
 * The optional origin of the trial that collected the spans, in epoch milliseconds (`origin`) or
 * in epoch nanoseconds (`originNs`). Give one of them. `originNs` keeps nanoseconds exact.
 */
export interface SpansOfOptions {
  readonly origin?: number | undefined;
  readonly originNs?: bigint | undefined;
}

const SPANS_OF_OPTIONS = optionNames<SpansOfOptions>({ origin: true, originNs: true });

interface ImportedSpan {
  readonly index: number;
  readonly name: unknown;
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId: string | undefined;
  readonly startNs: bigint;
  readonly endNs: bigint;
  readonly attributes: Record<string, unknown>;
  readonly status: 'ok' | 'error';
  readonly children: ImportedSpan[];
  parents: number;
}

/**
 * Converts finished OpenTelemetry SDK spans that an application collected for one trial.
 *
 * The converter reads no global provider. It ignores SDK resources, events and links because core
 * spans have no fields for them.
 */
export function spansOf(
  readableSpans: readonly ReadableSpan[],
  options: SpansOfOptions = {},
): Span[] {
  if (!Array.isArray(readableSpans)) bad('readableSpans', 'an array', readableSpans);
  const originNs = originOf(options);
  const { spans, byId } = importSpans(readableSpans);
  linkParents(spans, byId);
  if (originNs !== undefined) rejectOriginsAfterStarts(spans, originNs);
  const ordered = parentFirst(spans);
  return [
    ...validateSpans(
      ordered.map((span) => coreSpan(span, byId, originNs)),
      'spansOf',
    ),
  ];
}

function originOf(options: SpansOfOptions): bigint | undefined {
  try {
    rejectUnknownKeys('spansOf', options, SPANS_OF_OPTIONS);
  } catch (error) {
    // A task calls spansOf: a wrong option is a misuse of evalmany, so the trial ends in error.
    throw misuse(error as TypeError);
  }
  const { origin, originNs } = options;
  if (originNs !== undefined) {
    if (origin !== undefined) bad('origin and originNs', 'set one at a time', options);
    if (typeof originNs !== 'bigint' || originNs < 0n) bad('originNs', 'a bigint >= 0', originNs);
    return originNs;
  }
  if (origin === undefined) return undefined;
  if (typeof origin !== 'number' || !Number.isFinite(origin) || origin < 0) {
    bad('origin', 'a finite number >= 0', origin);
  }
  const milliseconds = Math.trunc(origin);
  if (!Number.isSafeInteger(milliseconds)) {
    bad('origin', 'a finite number with safe millisecond precision', origin);
  }
  const nanoseconds = Math.round((origin - milliseconds) * Number(NANOSECONDS_PER_MILLISECOND));
  return BigInt(milliseconds) * NANOSECONDS_PER_MILLISECOND + BigInt(nanoseconds);
}

function importSpans(readableSpans: readonly ReadableSpan[]): {
  spans: ImportedSpan[];
  byId: Map<string, ImportedSpan>;
} {
  const spans: ImportedSpan[] = [];
  const byId = new Map<string, ImportedSpan>();
  let traceId: string | undefined;
  for (const [index, readable] of readableSpans.entries()) {
    checkSpanCount('spansOf', index + 1);
    const span = importSpan(readable, index);
    if (traceId === undefined) traceId = span.traceId;
    else if (span.traceId !== traceId) bad('spanContext().traceId', 'one trace id', span.traceId);
    if (byId.has(span.spanId)) bad('spanContext().spanId', 'a unique span id', span.spanId);
    byId.set(span.spanId, span);
    spans.push(span);
  }
  return { spans, byId };
}

function importSpan(readable: unknown, index: number): ImportedSpan {
  if (!isObject(readable)) {
    bad(`readableSpans[${index}]`, 'a ReadableSpan', readable);
  }
  const source = readable as unknown as ReadableSpan;
  if (source.ended !== true) bad(`readableSpans[${index}].ended`, 'true', source.ended);
  const spanContext = source.spanContext;
  if (typeof spanContext !== 'function') {
    bad(`readableSpans[${index}].spanContext`, 'a function', spanContext);
  }
  const context = contextOf(spanContext.call(source), `readableSpans[${index}].spanContext()`);
  const parent = source.parentSpanContext;
  const parentContext =
    parent === undefined || parent === null
      ? undefined
      : contextOf(parent, `readableSpans[${index}].parentSpanContext`);
  if (parentContext !== undefined && parentContext.traceId !== context.traceId) {
    bad(
      `readableSpans[${index}].parentSpanContext.traceId`,
      'the span trace id',
      parentContext.traceId,
    );
  }
  const startNs = nanosecondsOf(source.startTime, `readableSpans[${index}].startTime`);
  const endNs = nanosecondsOf(source.endTime, `readableSpans[${index}].endTime`);
  if (endNs < startNs) {
    throw misuse(
      new TypeError(`spansOf: readableSpans[${index}].endTime must not precede startTime`),
    );
  }
  return {
    index,
    name: source.name,
    traceId: context.traceId,
    spanId: context.spanId,
    parentSpanId: parentContext?.spanId,
    startNs,
    endNs,
    attributes: attributesOf(source.attributes, index),
    status: statusOf(source.status, index),
    children: [],
    parents: 0,
  };
}

function contextOf(value: unknown, field: string): SpanContext {
  if (!isObject(value)) {
    bad(field, 'a span context', value);
  }
  const { traceId, spanId } = value as unknown as SpanContext;
  validateTraceId(field, traceId);
  validateSpanId(field, spanId);
  return { traceId, spanId };
}

function validateTraceId(field: string, value: unknown): asserts value is string {
  if (typeof value !== 'string' || !/^[0-9a-f]{32}$/.test(value) || /^0{32}$/.test(value)) {
    bad(`${field}.traceId`, 'a non-zero 32-digit lowercase hex string', value);
  }
}

function validateSpanId(field: string, value: unknown): asserts value is string {
  if (typeof value !== 'string' || !/^[0-9a-f]{16}$/.test(value) || /^0{16}$/.test(value)) {
    bad(`${field}.spanId`, 'a non-zero 16-digit lowercase hex string', value);
  }
}

function nanosecondsOf(value: unknown, field: string): bigint {
  if (!Array.isArray(value) || value.length !== 2) bad(field, 'an HrTime pair', value);
  const [seconds, nanoseconds] = value;
  if (!Number.isSafeInteger(seconds) || seconds < 0) {
    bad(`${field}[0]`, 'a safe integer >= 0', seconds);
  }
  if (!Number.isSafeInteger(nanoseconds) || nanoseconds < 0 || nanoseconds >= 1_000_000_000) {
    bad(`${field}[1]`, 'an integer from 0 through 999999999', nanoseconds);
  }
  return BigInt(seconds) * NANOSECONDS_PER_SECOND + BigInt(nanoseconds);
}

function attributesOf(value: unknown, index: number): Record<string, unknown> {
  if (!isPlainObject(value)) bad(`readableSpans[${index}].attributes`, 'an object', value);
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string') bad(`readableSpans[${index}].attributes key`, 'a string', key);
  }
  const attributes: Record<string, unknown> = {};
  for (const [key, raw] of Object.entries(value)) {
    if (raw === undefined) continue;
    Object.defineProperty(attributes, key, {
      value: decodedAttribute(key, raw),
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return attributes;
}

function decodedAttribute(key: string, value: unknown): unknown {
  if (typeof value !== 'string' || !Object.hasOwn(JSON_ENCODED_ATTRIBUTES, key)) return value;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return value;
  }
}

function statusOf(value: unknown, index: number): 'ok' | 'error' {
  if (!isObject(value)) {
    bad(`readableSpans[${index}].status`, 'an object', value);
  }
  const { code } = value as { readonly code?: unknown };
  if (code === 0 || code === 1) return 'ok';
  if (code === 2) return 'error';
  bad(`readableSpans[${index}].status.code`, '0, 1 or 2', code);
}

function linkParents(
  spans: readonly ImportedSpan[],
  byId: ReadonlyMap<string, ImportedSpan>,
): void {
  for (const span of spans) {
    if (span.parentSpanId === undefined) continue;
    const parent = byId.get(span.parentSpanId);
    if (parent === undefined) continue;
    parent.children.push(span);
    span.parents++;
  }
}

function rejectOriginsAfterStarts(spans: readonly ImportedSpan[], originNs: bigint): void {
  for (const span of spans) {
    if (originNs > span.startNs) {
      throw misuse(new TypeError('spansOf: origin must not be after a span start'));
    }
  }
}

function parentFirst(spans: readonly ImportedSpan[]): ImportedSpan[] {
  const ready = spans.filter((span) => span.parents === 0).sort(compareSpans);
  const ordered: ImportedSpan[] = [];
  while (ready.length > 0) {
    const span = ready.shift() as ImportedSpan;
    ordered.push(span);
    for (const child of span.children) {
      child.parents--;
      if (child.parents === 0) insertReady(ready, child);
    }
  }
  if (ordered.length !== spans.length) {
    throw misuse(new TypeError('spansOf: parent spans contain a cycle'));
  }
  return ordered;
}

function compareSpans(left: ImportedSpan, right: ImportedSpan): number {
  if (left.startNs < right.startNs) return -1;
  if (left.startNs > right.startNs) return 1;
  return left.index - right.index;
}

function insertReady(ready: ImportedSpan[], span: ImportedSpan): void {
  let first = 0;
  let last = ready.length;
  while (first < last) {
    const middle = Math.floor((first + last) / 2);
    if (compareSpans(ready[middle] as ImportedSpan, span) <= 0) first = middle + 1;
    else last = middle;
  }
  ready.splice(first, 0, span);
}

function coreSpan(
  span: ImportedSpan,
  byId: ReadonlyMap<string, ImportedSpan>,
  originNs: bigint | undefined,
): Record<string, unknown> {
  const result: Record<string, unknown> = {
    name: span.name,
    spanId: span.spanId,
    attributes: span.attributes,
    status: span.status,
  };
  if (span.parentSpanId !== undefined && byId.has(span.parentSpanId)) {
    result['parentSpanId'] = span.parentSpanId;
  }
  if (originNs !== undefined) {
    result['start'] = relativeMilliseconds(span.startNs, originNs);
    result['end'] = relativeMilliseconds(span.endNs, originNs);
  }
  return result;
}

/** One rounding, like Python's `int / int`; `Number(diff) / 1e6` would round twice. */
function relativeMilliseconds(timeNs: bigint, originNs: bigint): number {
  const scaled = (timeNs - originNs) << 128n;
  const quotient = scaled / NANOSECONDS_PER_MILLISECOND;
  // A sticky bit below the quotient keeps a tie from rounding to even when the rest is not zero.
  const sticky = scaled % NANOSECONDS_PER_MILLISECOND === 0n ? 0n : 1n;
  const milliseconds = Number(quotient * 2n + sticky) * 2 ** -129;
  if (!Number.isFinite(milliseconds)) {
    throw misuse(new TypeError('spansOf: relative time must be finite'));
  }
  return milliseconds;
}

function bad(field: string, expected: string, value: unknown): never {
  throw spanError('spansOf', `${field} must be ${expected}`, value);
}
