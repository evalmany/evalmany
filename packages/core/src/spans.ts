import { describeValue } from './describe.js';
import { isPlainObject, MAX_JSON_DEPTH } from './json.js';
import { misuse } from './marks.js';

type Json = null | boolean | number | string | readonly Json[] | { readonly [key: string]: Json };

/** JSON attributes, including the OpenTelemetry GenAI semantic-convention keys. */
export type SpanAttributes = Readonly<Record<string, Json>>;

/** One finished operation. Times are milliseconds since TrialStarted, when known. */
export interface Span {
  name: string;
  spanId: string;
  parentSpanId?: string | undefined;
  start?: number | undefined;
  end?: number | undefined;
  attributes: SpanAttributes;
  status: 'ok' | 'error';
}

/** A tool operation, with its position in the original span list. */
export interface ToolCall {
  name: string | null;
  arguments: Json;
  result: Json;
  spanId: string;
  index: number;
  error?: true;
}

/** A model operation, with its position in the original span list. */
export interface ModelCall {
  name: string;
  model: string | null;
  spanId: string;
  index: number;
}

const MAX_SPANS = 1000;
const MAX_SPAN_BYTES = 1_048_576;
const FIELDS: Record<string, true> = {
  name: true,
  spanId: true,
  parentSpanId: true,
  start: true,
  end: true,
  attributes: true,
  status: true,
};

/** Validates an append and returns its frozen structural snapshot and the new array byte count. */
export function validateSpan(
  value: unknown,
  prior: readonly Span[],
  priorBytes = jsonBytes(prior),
): { span: Span; bytes: number } {
  if (prior.length >= MAX_SPANS) {
    invalid(`spans length must be at most ${MAX_SPANS}`, prior.length + 1);
  }
  requireSpanObject(value);
  const { name, spanId, parentSpanId: rawParent, start, end, attributes, status } = value;
  if (typeof name !== 'string' || name === '') invalid('name must be a non-empty string', name);
  validateId('spanId', spanId);
  if (prior.some((earlier) => earlier.spanId === spanId)) {
    invalid('spanId must be unique within the trial', spanId);
  }
  const parentSpanId = checkedParent(rawParent, prior);
  validateTime('start', start);
  validateTime('end', end);
  if (start != null && end != null && start > end) invalid('end must be >= start', end);
  if (status !== 'ok' && status !== 'error') invalid('status must be "ok" or "error"', status);
  if (!isPlainObject(attributes)) invalid('attributes must be an object', attributes);
  const span: Span = {
    name,
    spanId,
    ...(parentSpanId != null && { parentSpanId }),
    ...(start != null && { start }),
    ...(end != null && { end }),
    attributes: snapshotAttributes(attributes),
    status,
  };
  const bytes = priorBytes + jsonBytes(span) + Number(prior.length > 0);
  if (bytes > MAX_SPAN_BYTES) invalid(`spans must not exceed ${MAX_SPAN_BYTES} UTF-8 bytes`, bytes);
  return { span: Object.freeze(span), bytes };
}

function requireSpanObject(value: unknown): asserts value is Record<string, unknown> {
  if (!isPlainObject(value)) invalid('span must be an object', value);
  const keys = Reflect.ownKeys(value);
  const strings = keys.filter((key): key is string => typeof key === 'string');
  strings.sort((left, right) => (left < right ? -1 : Number(left > right)));
  for (const key of strings) {
    if (!Object.hasOwn(FIELDS, key)) invalid(`unexpected field ${describeValue(key)}`, value[key]);
  }
  for (const key of keys) {
    if (typeof key !== 'string') {
      invalid(`unexpected field ${describeValue(key)}`, Reflect.get(value, key));
    }
  }
}

function checkedParent(value: unknown, prior: readonly Span[]): string | undefined {
  if (value == null) return undefined;
  validateId('parentSpanId', value);
  if (!prior.some((span) => span.spanId === value)) {
    invalid('parentSpanId must name an earlier span', value);
  }
  return value;
}

/** The same append validator for a complete list, with incremental byte counting. */
export function validateSpans(value: unknown): readonly Span[] {
  if (!Array.isArray(value)) invalid('spans must be an array', value);
  const spans: Span[] = [];
  let bytes = 2;
  for (const item of value) {
    const checked = validateSpan(item, spans, bytes);
    spans.push(checked.span);
    bytes = checked.bytes;
  }
  return Object.freeze(spans);
}

function invalid(rule: string, value: unknown): never {
  throw misuse(new TypeError(`ctx.span: ${rule}, got ${describeValue(value)}`));
}

function validateId(field: string, value: unknown): asserts value is string {
  if (typeof value !== 'string' || value === '' || Array.from(value).length > 64) {
    invalid(`${field} must be a string of 1 to 64 characters`, value);
  }
}

function validateTime(field: string, value: unknown): asserts value is number | null | undefined {
  if (value != null && (typeof value !== 'number' || !Number.isFinite(value) || value < 0)) {
    invalid(`${field} must be a finite number >= 0`, value);
  }
}

function jsonBytes(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).byteLength;
}

type Container = Record<string, Json> | Json[];
interface Visit {
  source: unknown;
  target: Container;
  key: string;
  path: string;
  depth: number;
}
interface Leave {
  source: object;
  snapshot: Container;
}

/** Copies JSON without toJSON or recursion. Four levels surround each attribute value. */
function snapshotAttributes(attributes: Record<string, unknown>): SpanAttributes {
  const holder: Record<string, Json> = {};
  const active = new Set<object>();
  const stack: (Visit | Leave)[] = [
    { source: attributes, target: holder, key: 'attributes', path: 'attributes', depth: 3 },
  ];
  while (stack.length > 0) {
    const item = stack.pop() as Visit | Leave;
    if ('snapshot' in item) {
      active.delete(item.source);
      Object.freeze(item.snapshot);
      continue;
    }
    snapshotMember(item, active, stack);
  }
  const { attributes: snapshot } = holder;
  return snapshot as SpanAttributes;
}

function snapshotMember(item: Visit, active: Set<object>, stack: (Visit | Leave)[]): void {
  const { source, target, key, path, depth } = item;
  if (!key.isWellFormed()) invalid('attributes key must not contain a lone surrogate', key);
  if (source === null || typeof source === 'string' || typeof source === 'boolean') {
    setMember(target, key, source);
    return;
  }
  if (typeof source === 'number' && Number.isFinite(source)) {
    setMember(target, key, source);
    return;
  }
  if (!(Array.isArray(source) || isPlainObject(source)) || active.has(source)) {
    invalid(`${path} must be a JSON value`, source);
  }
  if (depth >= MAX_JSON_DEPTH)
    invalid(`attributes exceed ${MAX_JSON_DEPTH} JSON levels`, depth + 1);
  const [symbol] = Object.getOwnPropertySymbols(source);
  if (symbol !== undefined) invalid('attributes key must be a string', symbol);
  const snapshot: Container = Array.isArray(source) ? [] : {};
  setMember(target, key, snapshot);
  active.add(source);
  stack.push({ source, snapshot });
  const entries = Array.isArray(source)
    ? Array.from(source, (member, index) => [String(index), member] as const)
    : Object.entries(source).sort(([left], [right]) => (left < right ? -1 : Number(left > right)));
  for (let index = entries.length - 1; index >= 0; index--) {
    const [memberKey, member] = entries[index] as readonly [string, unknown];
    stack.push({
      source: member,
      target: snapshot,
      key: memberKey,
      path: `${path}[${describeValue(memberKey)}]`,
      depth: depth + 1,
    });
  }
}

/** Define rather than assign, so a JSON key named __proto__ stays a data property. */
function setMember(target: Container, key: string, value: Json): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  });
}

/** Projects every execute_tool span in record order, including malformed semantic attributes. */
export function toolCalls(spans: readonly Span[]): ToolCall[] {
  const calls: ToolCall[] = [];
  for (const [index, span] of spans.entries()) {
    const { attributes, spanId, status } = span;
    if (attributes['gen_ai.operation.name'] !== 'execute_tool') continue;
    const name = attributes['gen_ai.tool.name'];
    calls.push({
      name: typeof name === 'string' ? name : null,
      arguments: attributes['gen_ai.tool.call.arguments'] ?? null,
      result: attributes['gen_ai.tool.call.result'] ?? null,
      spanId,
      index,
      ...(status === 'error' && { error: true as const }),
    });
  }
  return calls;
}

/** Projects chat and generate_content operations, without sorting or inferring a model. */
export function modelCalls(spans: readonly Span[]): ModelCall[] {
  const calls: ModelCall[] = [];
  for (const [index, span] of spans.entries()) {
    const { attributes, name, spanId } = span;
    const operation = attributes['gen_ai.operation.name'];
    if (operation !== 'chat' && operation !== 'generate_content') continue;
    const model = attributes['gen_ai.request.model'];
    calls.push({ name, model: typeof model === 'string' ? model : null, spanId, index });
  }
  return calls;
}
