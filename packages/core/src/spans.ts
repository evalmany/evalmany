import { misuse } from './brands.js';
import { isPlainObject, MAX_JSON_DEPTH } from './json.js';
import { describeValue } from './text.js';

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

/**
 * A tool operation, with its position in the original span list. An absent attribute and a JSON
 * `null` both give `null` in `arguments` and `result`, so `hasArguments` and `hasResult` say whether
 * the span has the attribute.
 */
export interface ToolCall {
  name: string | null;
  arguments: Json;
  hasArguments: boolean;
  result: Json;
  hasResult: boolean;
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

/**
 * Validates an append and returns its frozen structural snapshot and the new array byte count.
 * `prior` contains the accepted IDs; `priorBytes` is their array's byte count (2 for no span). A
 * message starts with `label`, the call that the caller made: `ctx.span` by default.
 */
export function validateSpan(
  value: unknown,
  prior: ReadonlySet<string>,
  priorBytes: number,
  label = 'ctx.span',
): { span: Span; bytes: number } {
  checkSpanCount(label, prior.size + 1);
  requireSpanObject(value, label);
  const { name, spanId, parentSpanId: rawParent, start, end, attributes, status } = value;
  if (typeof name !== 'string' || name === '') {
    invalid(label, 'name must be a non-empty string', name);
  }
  validateId(label, 'spanId', spanId);
  if (prior.has(spanId)) {
    invalid(label, 'spanId must be unique within the trial', spanId);
  }
  const parentSpanId = checkedParent(rawParent, prior, label);
  validateTime(label, 'start', start);
  validateTime(label, 'end', end);
  if (start != null && end != null && start > end) invalid(label, 'end must be >= start', end);
  if (status !== 'ok' && status !== 'error') {
    invalid(label, 'status must be "ok" or "error"', status);
  }
  if (!isPlainObject(attributes)) invalid(label, 'attributes must be an object', attributes);
  const span: Span = {
    name,
    spanId,
    ...(parentSpanId != null && { parentSpanId }),
    ...(start != null && { start }),
    ...(end != null && { end }),
    attributes: snapshotAttributes(attributes, label),
    status,
  };
  const bytes = priorBytes + jsonBytes(span) + Number(prior.size > 0);
  if (bytes > MAX_SPAN_BYTES) {
    invalid(label, `spans must not exceed ${MAX_SPAN_BYTES} UTF-8 bytes`, bytes);
  }
  return { span: Object.freeze(span), bytes };
}

/** Refuses a span list of `count` spans that is longer than the limit; the converters ask first. */
export function checkSpanCount(label: string, count: number): void {
  if (count > MAX_SPANS) invalid(label, `spans length must be at most ${MAX_SPANS}`, count);
}

function requireSpanObject(
  value: unknown,
  label: string,
): asserts value is Record<string, unknown> {
  if (!isPlainObject(value)) invalid(label, 'span must be an object', value);
  const keys = Reflect.ownKeys(value);
  const strings = keys.filter((key): key is string => typeof key === 'string');
  strings.sort((left, right) => (left < right ? -1 : Number(left > right)));
  for (const key of strings) {
    if (!Object.hasOwn(FIELDS, key)) {
      invalid(label, `unexpected field ${describeValue(key)}`, value[key]);
    }
  }
  for (const key of keys) {
    if (typeof key !== 'string') {
      invalid(label, `unexpected field ${describeValue(key)}`, Reflect.get(value, key));
    }
  }
}

function checkedParent(
  value: unknown,
  prior: ReadonlySet<string>,
  label: string,
): string | undefined {
  if (value == null) return undefined;
  validateId(label, 'parentSpanId', value);
  if (!prior.has(value)) {
    invalid(label, 'parentSpanId must name an earlier span', value);
  }
  return value;
}

/**
 * The same append validator for a complete list, with incremental byte counting. A message starts
 * with `label`, the call that the caller made: `ctx.span` by default, `spansOf` for a converter.
 */
export function validateSpans(value: unknown, label = 'ctx.span'): readonly Span[] {
  if (!Array.isArray(value)) invalid(label, 'spans must be an array', value);
  const spans: Span[] = [];
  const ids = new Set<string>();
  let bytes = 2;
  for (const item of value) {
    const checked = validateSpan(item, ids, bytes, label);
    spans.push(checked.span);
    ids.add(checked.span.spanId);
    bytes = checked.bytes;
  }
  return Object.freeze(spans);
}

/**
 * The error for a span, or a span argument, that breaks a rule: `<label>: <rule>, got <value>`. A
 * `TypeError` that marks a mistake in the use of evalmany (`misuse`). The converters use it for
 * their own arguments too.
 */
export function spanError(label: string, rule: string, value: unknown): TypeError {
  return misuse(new TypeError(`${label}: ${rule}, got ${describeValue(value)}`));
}

function invalid(label: string, rule: string, value: unknown): never {
  throw spanError(label, rule, value);
}

function validateId(label: string, field: string, value: unknown): asserts value is string {
  if (typeof value !== 'string' || value === '' || Array.from(value).length > 64) {
    invalid(label, `${field} must be a string of 1 to 64 characters`, value);
  }
}

function validateTime(
  label: string,
  field: string,
  value: unknown,
): asserts value is number | null | undefined {
  if (value != null && (typeof value !== 'number' || !Number.isFinite(value) || value < 0)) {
    invalid(label, `${field} must be a finite number >= 0`, value);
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
function snapshotAttributes(attributes: Record<string, unknown>, label: string): SpanAttributes {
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
    snapshotMember(item, active, stack, label);
  }
  const { attributes: snapshot } = holder;
  return snapshot as SpanAttributes;
}

function snapshotMember(
  item: Visit,
  active: Set<object>,
  stack: (Visit | Leave)[],
  label: string,
): void {
  const { source, target, key, path, depth } = item;
  if (!key.isWellFormed()) invalid(label, 'attributes key must not contain a lone surrogate', key);
  if (source === null || typeof source === 'string' || typeof source === 'boolean') {
    setMember(target, key, source);
    return;
  }
  if (typeof source === 'number' && Number.isFinite(source)) {
    setMember(target, key, source);
    return;
  }
  if (!(Array.isArray(source) || isPlainObject(source)) || active.has(source)) {
    invalid(label, `${path} must be a JSON value`, source);
  }
  if (depth >= MAX_JSON_DEPTH) {
    invalid(label, `attributes exceed ${MAX_JSON_DEPTH} JSON levels`, depth + 1);
  }
  const [symbol] = Object.getOwnPropertySymbols(source);
  if (symbol !== undefined) invalid(label, 'attributes key must be a string', symbol);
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
export function toolCallsOf(spans: readonly Span[]): ToolCall[] {
  const calls: ToolCall[] = [];
  for (const [index, span] of spans.entries()) {
    const { attributes, spanId, status } = span;
    if (attributes['gen_ai.operation.name'] !== 'execute_tool') continue;
    const name = attributes['gen_ai.tool.name'];
    const hasArguments = Object.hasOwn(attributes, 'gen_ai.tool.call.arguments');
    const hasResult = Object.hasOwn(attributes, 'gen_ai.tool.call.result');
    calls.push({
      name: typeof name === 'string' ? name : null,
      // A present value is read as it is, so that a reader still sees a value that is not JSON;
      // the flags tell an absent field from a recorded null.
      arguments: hasArguments ? (attributes['gen_ai.tool.call.arguments'] as Json) : null,
      hasArguments,
      result: hasResult ? (attributes['gen_ai.tool.call.result'] as Json) : null,
      hasResult,
      spanId,
      index,
      ...(status === 'error' && { error: true as const }),
    });
  }
  return calls;
}

/** Projects chat and generate_content operations, without sorting or inferring a model. */
export function modelCallsOf(spans: readonly Span[]): ModelCall[] {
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
