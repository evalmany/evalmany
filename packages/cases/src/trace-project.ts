import { posix, win32 } from 'node:path';
import { casesFromRows, type EvalCase, type Span } from '@trialkit/core';
import { rejectUnknownKeys, validateSpans } from '@trialkit/core/internal';
import {
  canonicalJson,
  describeValue,
  isPlainObject,
  misuseError,
  sha256Hex,
  trimText,
} from '@trialkit/core/util';
import { createWith } from './create.js';
import type { Trace } from './trace-read.js';

/** Values passed to and returned by the required redactor. */
export interface TraceContent {
  input: unknown;
  output?: unknown;
  /** Present on a skipped trace; the redactor must return a nonblank reason. */
  reason?: string;
  traceId: string;
  spanId: string;
  start: string;
  file: string;
  service?: string;
  scores: Readonly<Record<string, number>>;
  spans: readonly Span[];
}

/** Filter predicates for `casesFromTraces`; all supplied clauses must match. */
export interface TraceWhere {
  error?: boolean;
  attributes?: Readonly<Record<string, unknown>>;
  scoreBelow?: Readonly<Record<string, number>>;
}

export interface CasesFromTracesOptions {
  /**
   * Required. Redact trace data, including skipped trace IDs and reasons (`null` keeps it).
   */
  redact: ((content: TraceContent) => TraceContent | Promise<TraceContent>) | null;
  /** Trace filter clauses. Default: match all traces. */
  where?: TraceWhere;
  /** Span attribute name or picker for case input. Default: `'input.value'`. */
  input?: string | ((trace: Trace) => unknown);
  /** Span attribute name or picker for observed output evidence. Default: `'output.value'`. */
  output?: string | ((trace: Trace) => unknown);
  /** Existing cases whose inputs are deduplicated against new candidates. Default: none. */
  existing?: readonly EvalCase<unknown, unknown>[];
  /** Maximum new cases to emit, newest first. Default: `50`. */
  limit?: number;
}

/** One redacted trace, kept outside the case because its output may be wrong. */
export interface TraceEvidence {
  id: string;
  traceId: string;
  output?: unknown;
  scores: Readonly<Record<string, number>>;
  spans: readonly Span[];
}

export interface TraceCasesResult {
  cases: EvalCase<unknown, unknown>[];
  evidence: TraceEvidence[];
  matched: number;
  discarded: number;
  /** IDs and reasons for traces with no case input, after redaction if enabled. */
  skipped: { traceId: string; reason: string }[];
  stoppedBy?: 'limit';
}

interface Picked {
  value: unknown;
  spanId: string;
}

/**
 * Selects traces and redacts their contents before hashing their inputs into draft cases.
 * `redact: null` deliberately retains the original data. Review the result before committing it.
 */
export async function casesFromTraces(
  traces: readonly Trace[],
  options: CasesFromTracesOptions,
): Promise<TraceCasesResult> {
  if (!Array.isArray(traces))
    throw new TypeError(`casesFromTraces: traces must be an array, got ${describeValue(traces)}`);
  checkOptions(options);
  const {
    redact,
    where = {},
    input = 'input.value',
    output = 'output.value',
    existing = [],
    limit = 50,
  } = options;
  const inputs = new Set<string>();
  const ids = new Set<string>();
  reserveExisting(existing, inputs, ids);
  const result: TraceCasesResult = {
    cases: [],
    evidence: [],
    matched: 0,
    discarded: 0,
    skipped: [],
  };
  const ordered = traces.filter((trace) => matches(trace, where)).sort(newestFirst);
  result.matched = ordered.length;
  for (const trace of ordered) {
    const content = selectContent(trace, input, output, redact !== null, result.skipped);
    if (content === undefined) continue;
    const checked = redact === null ? checkContent(content) : await redactAndCheck(redact, content);
    if (checked.reason !== undefined) {
      result.skipped.push({ traceId: checked.traceId, reason: checked.reason });
      continue;
    }
    const canonical = canonicalJson(checked.input);
    if (inputs.has(canonical)) {
      result.discarded++;
      continue;
    }
    const id = `trace-${await sha256Hex(canonical)}`;
    if (ids.has(id)) {
      result.discarded++;
      continue;
    }
    inputs.add(canonical);
    ids.add(id);
    if (result.cases.length >= limit) {
      result.stoppedBy = 'limit';
      continue;
    }
    appendCase(result, checked, id);
  }
  return result;
}

function newestFirst(a: Trace, b: Trace): number {
  const left = BigInt(a.startUnixNano);
  const right = BigInt(b.startUnixNano);
  return left > right ? -1 : Number(left < right);
}

function selectContent(
  trace: Trace,
  input: NonNullable<CasesFromTracesOptions['input']>,
  output: NonNullable<CasesFromTracesOptions['output']>,
  redacting: boolean,
  skipped: TraceCasesResult['skipped'],
): TraceContent | undefined {
  const selected = pick(trace, input);
  if (selected !== undefined) return contentOf(trace, selected, pick(trace, output));
  const reason = `no ${typeof input === 'string' ? input : 'input'}`;
  if (redacting) {
    const content = contentOf(trace, undefined, undefined);
    content.reason = reason;
    return content;
  }
  skipped.push({ traceId: trace.traceId, reason });
  return undefined;
}

function reserveExisting(
  rows: readonly EvalCase<unknown, unknown>[],
  inputs: Set<string>,
  ids: Set<string>,
): void {
  if (rows.length === 0) return;
  for (const row of casesFromRows(rows, { source: 'existing' })) {
    inputs.add(canonicalJson(row.input));
    ids.add(row.id);
  }
}

function contentOf(
  trace: Trace,
  selected: Picked | undefined,
  output: Picked | undefined,
): TraceContent {
  const service = trace.resource['service.name'];
  return {
    input: selected === undefined ? null : selected.value,
    ...(output === undefined ? {} : { output: output.value }),
    spans: trace.spans,
    traceId: trace.traceId,
    spanId: selected?.spanId ?? trace.rootSpanId,
    start: trace.start,
    file: trace.file,
    ...(typeof service === 'string' ? { service } : {}),
    scores: trace.scores,
  };
}

function appendCase(result: TraceCasesResult, checked: TraceContent, id: string): void {
  const metadata = {
    'trace.id': checked.traceId,
    'trace.spanId': checked.spanId,
    'trace.start': checked.start,
    'trace.file': checked.file,
    ...(checked.service === undefined ? {} : { 'trace.service': checked.service }),
  };
  const rows = casesFromRows([{ id, input: checked.input, tags: ['trace'], metadata }], {
    source: 'casesFromTraces',
  });
  result.cases.push(rows[0] as EvalCase<unknown, unknown>);
  result.evidence.push({
    id,
    traceId: checked.traceId,
    ...(checked.output === undefined ? {} : { output: checked.output }),
    scores: checked.scores,
    spans: checked.spans,
  });
}

function checkOptions(options: CasesFromTracesOptions): void {
  rejectUnknownKeys('casesFromTraces', options, [
    'redact',
    'where',
    'input',
    'output',
    'existing',
    'limit',
  ]);
  if (
    !Object.hasOwn(options, 'redact') ||
    (options.redact !== null && typeof options.redact !== 'function')
  ) {
    throw new TypeError(
      `casesFromTraces: redact must be a function or null, got ${describeValue(options.redact)}`,
    );
  }
  checkPicker('input', options.input);
  checkPicker('output', options.output);
  if (options.existing !== undefined && !Array.isArray(options.existing)) {
    throw new TypeError(
      `casesFromTraces: existing must be an array, got ${describeValue(options.existing)}`,
    );
  }
  if (options.limit !== undefined && (!Number.isSafeInteger(options.limit) || options.limit < 1)) {
    throw new TypeError(
      `casesFromTraces: limit must be a positive safe integer, got ${describeValue(options.limit)}`,
    );
  }
  checkWhere(options.where);
}

function checkPicker(name: string, value: unknown): void {
  if (
    value !== undefined &&
    !(typeof value === 'function' || (typeof value === 'string' && value !== ''))
  ) {
    throw new TypeError(
      `casesFromTraces: ${name} must be a non-empty attribute name or function, got ${describeValue(value)}`,
    );
  }
}

function checkWhere(where: TraceWhere | undefined): void {
  if (where === undefined) return;
  rejectUnknownKeys('casesFromTraces: where', where, ['error', 'attributes', 'scoreBelow']);
  const { error, attributes, scoreBelow } = where;
  if (error !== undefined && typeof error !== 'boolean')
    throw new TypeError(
      `casesFromTraces: where.error must be a boolean, got ${describeValue(error)}`,
    );
  if (attributes !== undefined) {
    if (!isPlainObject(attributes))
      throw new TypeError(
        `casesFromTraces: where.attributes must be an object, got ${describeValue(attributes)}`,
      );
    for (const value of Object.values(attributes)) canonicalJson(value);
  }
  checkScores(scoreBelow);
}

function checkScores(scoreBelow: TraceWhere['scoreBelow']): void {
  if (scoreBelow === undefined) return;
  if (!isPlainObject(scoreBelow))
    throw new TypeError(
      `casesFromTraces: where.scoreBelow must be an object, got ${describeValue(scoreBelow)}`,
    );
  for (const [name, value] of Object.entries(scoreBelow)) {
    if (name === '' || typeof value !== 'number' || !Number.isFinite(value))
      throw new TypeError(
        `casesFromTraces: where.scoreBelow.${name} must be finite, got ${describeValue(value)}`,
      );
  }
}

function matches(trace: Trace, where: TraceWhere): boolean {
  if (where.error && !trace.spans.some((span) => span.status === 'error')) return false;
  for (const [name, value] of Object.entries(where.attributes ?? {})) {
    const expected = canonicalJson(value);
    const candidates = [trace.resource, ...trace.spans.map((span) => span.attributes)];
    if (
      !candidates.some(
        (attributes) =>
          Object.hasOwn(attributes, name) && canonicalJson(attributes[name]) === expected,
      )
    )
      return false;
  }
  for (const [name, threshold] of Object.entries(where.scoreBelow ?? {})) {
    const score = trace.scores[name];
    if (
      !(
        Object.hasOwn(trace.scores, name) &&
        Number.isFinite(score) &&
        (score as number) < threshold
      )
    )
      return false;
  }
  return true;
}

function pick(trace: Trace, picker: string | ((trace: Trace) => unknown)): Picked | undefined {
  if (typeof picker === 'function') {
    const value = picker(trace);
    return value === undefined ? undefined : { value, spanId: trace.rootSpanId };
  }
  const byId = new Map(trace.spans.map((span) => [span.spanId, span]));
  for (const id of trace.recordOrder) {
    const span = byId.get(id);
    if (span !== undefined && Object.hasOwn(span.attributes, picker))
      return { value: span.attributes[picker], spanId: id };
  }
  return undefined;
}

async function redactAndCheck(
  redact: NonNullable<CasesFromTracesOptions['redact']>,
  content: TraceContent,
): Promise<TraceContent> {
  const skipped = content.reason !== undefined;
  const returned = redact(content);
  const then = readRedactorThen(returned);
  if (typeof then !== 'function') return checkContent(returned, skipped);
  // Promise.resolve schedules the call and assimilates whatever the thenable resolves to.
  const resolved = await Promise.resolve({
    // biome-ignore lint/suspicious/noThenProperty: Adapt the already-read method to Promise.resolve.
    then: (...args: unknown[]) => Reflect.apply(then, returned, args),
  });
  return checkContent(resolved, skipped);
}

function readRedactorThen(value: unknown): unknown {
  if ((typeof value !== 'object' || value === null) && typeof value !== 'function') return;
  try {
    return Reflect.get(value, 'then');
  } catch {
    throw misuseError('casesFromTraces: redact.then must be readable, got an unreadable field');
  }
}

function checkContent(value: unknown, skipped = false): TraceContent {
  const record = contentObject(value, 'redact');
  const input = contentField(record, 'input');
  const output = contentField(record, 'output');
  if (input === undefined)
    throw misuseError('casesFromTraces: redact.input must be JSON, got undefined');
  const inputSnapshot: unknown = JSON.parse(checkedJson(input, 'input', [{ input }]))[0].input;
  const outputSnapshot: unknown =
    output === undefined ? undefined : JSON.parse(checkedJson(output, 'output', { output })).output;
  const spans = checkedSpans(contentField(record, 'spans'));
  const traceId = checkedText(contentField(record, 'traceId'), 'traceId');
  const spanId = checkedText(contentField(record, 'spanId'), 'spanId');
  const start = checkedText(contentField(record, 'start'), 'start');
  const file = checkedText(contentField(record, 'file'), 'file');
  if (
    file === '.' ||
    file === '..' ||
    posix.basename(file) !== file ||
    win32.basename(file) !== file
  ) {
    throw misuseError(
      `casesFromTraces: redact.file must be a base name, got ${typeof file}; remove directories`,
    );
  }
  const rawService = contentField(record, 'service');
  const service = rawService === undefined ? undefined : checkedText(rawService, 'service');
  const scores = checkedScores(contentField(record, 'scores'));
  return {
    input: inputSnapshot,
    ...(output === undefined ? {} : { output: outputSnapshot }),
    ...(skipped ? { reason: checkedText(contentField(record, 'reason'), 'reason') } : {}),
    spans,
    traceId,
    spanId,
    start,
    file,
    ...(service === undefined ? {} : { service }),
    scores,
  };
}

function contentObject(value: unknown, label: string): Record<string, unknown> {
  try {
    if (isPlainObject(value)) return value;
  } catch {
    // A returned proxy's prototype trap can throw private data.
  }
  throw misuseError(`casesFromTraces: ${label} must be an object, got ${typeof value}`);
}

function contentField(value: object, name: string): unknown {
  try {
    const descriptor = Object.getOwnPropertyDescriptor(value, name);
    if (descriptor === undefined || Object.hasOwn(descriptor, 'value')) return descriptor?.value;
  } catch {
    // A proxy trap can throw private data too.
  }
  throw misuseError(
    `casesFromTraces: redact.${name} must be a data field, got an unreadable field`,
  );
}

function checkedSpans(value: unknown): readonly Span[] {
  try {
    const spans = validateSpans(value, 'casesFromTraces: redact.spans');
    checkedJson(spans, 'spans', { spans });
    return spans;
  } catch {
    throw misuseError(
      `casesFromTraces: redact.spans must be an array of valid spans, got ${typeof value}`,
    );
  }
}

function checkedText(value: unknown, name: string): string {
  if (typeof value !== 'string' || trimText(value) === '') {
    throw misuseError(
      `casesFromTraces: redact.${name} must be a nonblank string, got ${typeof value}`,
    );
  }
  checkedJson(value, name);
  return value;
}

function checkedScores(value: unknown): Readonly<Record<string, number>> {
  const entries = scoreEntries(value);
  for (const [name, score] of entries) {
    if (trimText(name) === '' || typeof score !== 'number' || !Number.isFinite(score)) {
      throw misuseError(
        `casesFromTraces: redact.scores must have nonblank names and finite numbers, got ${typeof value} with ${typeof score} score`,
      );
    }
  }
  const scores = Object.fromEntries(entries) as Record<string, number>;
  checkedJson(scores, 'scores');
  return scores;
}

function scoreEntries(value: unknown): [string, unknown][] {
  try {
    return Object.entries(contentObject(value, 'redact.scores'));
  } catch {
    // Keep errors thrown while reading the returned score map private.
  }
  throw misuseError(
    `casesFromTraces: redact.scores must be a readable object, got ${typeof value}`,
  );
}

function checkedJson(value: unknown, name: string, envelope: unknown = value): string {
  try {
    return canonicalJson(envelope);
  } catch {
    throw misuseError(
      `casesFromTraces: redact.${name} must be JSON, got ${typeof value}; remove non-JSON values`,
    );
  }
}

/** Writes redacted evidence as canonical JSON Lines to a new file. */
export async function writeTraceEvidence(
  path: string,
  evidence: readonly TraceEvidence[],
): Promise<void> {
  if (typeof path !== 'string' || path === '')
    throw new TypeError(
      `writeTraceEvidence: path must be a non-empty string, got ${describeValue(path)}`,
    );
  if (!Array.isArray(evidence))
    throw new TypeError(
      `writeTraceEvidence: evidence must be an array, got ${describeValue(evidence)}`,
    );
  const text = evidence.map((row) => `${canonicalJson(row)}\n`).join('');
  await createWith(path, text, 'writeTraceEvidence');
}
