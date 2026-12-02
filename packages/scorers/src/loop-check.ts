import { modelCallsOf, type Span } from '@trialkit/core';
import { optionNames, rejectUnknownKeys } from '@trialkit/core/internal';
import { describeValue, isPlainObject, misuseError, trimText } from '@trialkit/core/util';
import { lowercase } from './lowercase.js';

export interface LoopCheckOptions {
  /** Name of the scorer. Default: `loop-check`. */
  name?: string | undefined;
  /**
   * Maximum consecutive model calls whose output text is identical, or identical after
   * normalization. An integer of 1 or more. Default: this check is off.
   */
  maxStagnant?: number | undefined;
  /**
   * Maximum times a span name may occur on one span's ancestor chain, counting the span. An
   * integer of 1 or more. Default: this check is off.
   */
  maxRecursion?: number | undefined;
}

/** One enabled check. `pass` is false when this check found a loop. */
export interface LoopFinding {
  pass: boolean;
  limit: number;
  /** The length of the reported run, or the times the name occurs on the reported chain. */
  count: number;
}

/** The stagnant-output check. `spanIds` are the model calls of the reported run, in record order. */
export interface StagnantFinding extends LoopFinding {
  /** True when that run is identical before normalization. */
  identical: boolean;
  spanIds: readonly string[];
}

/**
 * The ancestor-chain check. `spanIds` runs from the reported span through its ancestors to the
 * root.
 */
export interface RecursionFinding extends LoopFinding {
  name: string;
  spanId: string;
  spanIds: readonly string[];
}

/** Findings for the checks that are enabled, in check order. */
export interface LoopCheckData {
  stagnant?: StagnantFinding;
  recursion?: RecursionFinding;
}

function counted(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

const OPTIONS = optionNames<LoopCheckOptions>({
  name: true,
  maxStagnant: true,
  maxRecursion: true,
});

/**
 * ECMAScript whitespace, the set `trimText` removes: U+FEFF included, U+0085 and U+001C–U+001F
 * excluded. Collapsing uses the same set in both languages.
 */
const OUTPUT_SPACE = /[\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]+/;

interface OutputCall {
  spanId: string;
  raw: string;
  norm: string;
}

interface Run {
  start: number;
  length: number;
  identical: boolean;
}

interface Chain {
  name: string;
  spanId: string;
  count: number;
  spanIds: string[];
}

/**
 * Fails a recorded trace for stagnant consecutive model outputs, a span name that repeats along
 * its ancestor chain, or both. At least one limit is required. The score is pass or fail. Repeated
 * tool calls stay on `toolPolicy`.
 */
export function loopCheck(options: LoopCheckOptions = {}): {
  name: string;
  version: string;
  score(args: { spans?: readonly Span[] | undefined }): {
    value: number;
    pass: boolean;
    reason: string;
    data: LoopCheckData;
  };
} {
  rejectUnknownKeys('loopCheck', options, OPTIONS);
  const { name = 'loop-check', maxStagnant, maxRecursion } = options;
  if (typeof name !== 'string' || name === '') {
    throw new TypeError(`loopCheck: name must be a non-empty string, got ${describeValue(name)}`);
  }
  checkInteger(name, 'maxStagnant', maxStagnant, 1);
  checkInteger(name, 'maxRecursion', maxRecursion, 1);
  if (maxStagnant === undefined && maxRecursion === undefined) {
    throw new TypeError(`${name}: set at least one check`);
  }
  return {
    name,
    version: '3',
    score({ spans }) {
      if (spans === undefined || spans.length === 0) {
        throw misuseError(`${name}: recorded spans are required`);
      }
      const stagnant =
        maxStagnant === undefined ? undefined : stagnantCheck(name, spans, maxStagnant);
      const recursion =
        maxRecursion === undefined ? undefined : recursionCheck(name, spans, maxRecursion);
      const reason =
        stagnant?.reason ?? recursion?.reason ?? passReason(spans, stagnant, recursion);
      const pass = stagnant?.reason === undefined && recursion?.reason === undefined;
      const data: LoopCheckData = {};
      if (stagnant !== undefined) data.stagnant = stagnant.finding;
      if (recursion !== undefined) data.recursion = recursion.finding;
      return { value: Number(pass), pass, reason, data };
    },
  };
}

function passReason(
  spans: readonly Span[],
  stagnant: Check<StagnantFinding> | undefined,
  recursion: Check<RecursionFinding> | undefined,
): string {
  if (stagnant !== undefined && recursion !== undefined) {
    return `no stagnant model output or recursive span name in ${counted(spans.length, 'span')}`;
  }
  if (stagnant !== undefined) {
    return `no stagnant model output in ${counted(stagnant.calls, 'model call')}`;
  }
  return `no recursive span name in ${counted(spans.length, 'span')}`;
}

interface Check<Finding extends LoopFinding> {
  finding: Finding;
  reason?: string;
  calls: number;
}

function stagnantCheck(
  name: string,
  spans: readonly Span[],
  limit: number,
): Check<StagnantFinding> {
  const modelCalls = modelCallsOf(spans);
  const calls: (OutputCall | undefined)[] = [];
  for (const call of modelCalls) {
    const span = spans[call.index];
    if (span === undefined) {
      throw misuseError(`${name}: model call ${call.spanId} is outside the span list`);
    }
    const raw = outputText(name, span);
    calls.push(raw === undefined ? undefined : { spanId: call.spanId, raw, norm: normalized(raw) });
  }
  const run = reportedRun(calls, limit);
  const spanIds = calls
    .slice(run.start, run.start + run.length)
    .flatMap((call) => (call === undefined ? [] : [call.spanId]));
  const finding: StagnantFinding = {
    pass: run.length <= limit,
    limit,
    count: run.length,
    identical: run.identical,
    spanIds,
  };
  if (finding.pass) return { finding, calls: modelCalls.length };
  const kind = run.identical ? 'identical' : 'normalized-identical';
  const first = run.start + 1;
  const last = run.start + run.length;
  return {
    finding,
    calls: modelCalls.length,
    reason: `model calls ${first}-${last} repeat ${kind} output ${run.length} times in a row (maximum ${limit}), at span ids ${listed(spanIds)}`,
  };
}

function reportedRun(calls: readonly (OutputCall | undefined)[], limit: number): Run {
  let longest: Run | undefined;
  let reported: Run | undefined;
  let index = 0;
  while (index < calls.length) {
    const start = nextText(calls, index);
    const head = calls[start];
    if (head === undefined) break;
    const end = sameTextEnd(calls, start, head);
    const run = textRun(calls, start, end, head);
    if (longest === undefined || run.length > longest.length) longest = run;
    if (run.length > limit && reported === undefined) reported = run;
    index = end;
  }
  return reported ?? longest ?? { start: 0, length: 0, identical: true };
}

/** The index of the next call with text, or `calls.length` when none remain. */
function nextText(calls: readonly (OutputCall | undefined)[], index: number): number {
  let cursor = index;
  while (cursor < calls.length && calls[cursor] === undefined) cursor += 1;
  return cursor;
}

/** The index after the text run that starts at `start`. A call without text ends it. */
function sameTextEnd(
  calls: readonly (OutputCall | undefined)[],
  start: number,
  head: OutputCall,
): number {
  let index = start + 1;
  while (index < calls.length) {
    const next = calls[index];
    if (next === undefined || next.norm !== head.norm) return index;
    index += 1;
  }
  return index;
}

function textRun(
  calls: readonly (OutputCall | undefined)[],
  start: number,
  end: number,
  head: OutputCall,
): Run {
  const identical = calls.slice(start, end).every((call) => call?.raw === head.raw);
  return { start, length: end - start, identical };
}

function recursionCheck(
  name: string,
  spans: readonly Span[],
  limit: number,
): Check<RecursionFinding> {
  const byId = new Map<string, Span>();
  for (const span of spans) {
    if (byId.has(span.spanId)) {
      throw misuseError(`${name}: spanId ${describeValue(span.spanId)} is not unique`);
    }
    byId.set(span.spanId, span);
  }
  const counts = ancestorCounts(name, spans, byId);
  let selected: Span | undefined;
  let longest = 0;
  let pass = true;
  for (const span of spans) {
    const count = counts.get(span.spanId) ?? 0;
    if (count > limit) {
      selected = span;
      pass = false;
      break;
    }
    if (count > longest) {
      selected = span;
      longest = count;
    }
  }
  if (selected === undefined) throw misuseError(`${name}: recorded spans are required`);
  const chain = ancestorChain(name, selected, byId);
  const finding: RecursionFinding = {
    pass,
    limit,
    count: chain.count,
    name: chain.name,
    spanId: chain.spanId,
    spanIds: chain.spanIds,
  };
  if (finding.pass) return { finding, calls: 0 };
  return {
    finding,
    calls: 0,
    reason: `span ${describeValue(chain.spanId)} repeats name ${describeValue(chain.name)} ${chain.count} times along its ancestor chain (maximum ${limit}), at span ids ${listed(chain.spanIds)}`,
  };
}

function ancestorChain(name: string, span: Span, byId: ReadonlyMap<string, Span>): Chain {
  const spanIds = [span.spanId];
  const seen = new Set(spanIds);
  let count = 1;
  let parentId = span.parentSpanId;
  while (parentId !== undefined) {
    const parent = byId.get(parentId);
    if (parent === undefined) {
      throw misuseError(
        `${name}: span ${describeValue(span.spanId)} parentSpanId ${describeValue(parentId)} does not name a recorded span`,
      );
    }
    if (seen.has(parent.spanId)) {
      throw misuseError(`${name}: span ${describeValue(span.spanId)} is in a parent cycle`);
    }
    seen.add(parent.spanId);
    spanIds.push(parent.spanId);
    if (parent.name === span.name) count += 1;
    parentId = parent.parentSpanId;
  }
  return { name: span.name, spanId: span.spanId, count, spanIds };
}

function spanForest(
  name: string,
  spans: readonly Span[],
  byId: ReadonlyMap<string, Span>,
): { children: Map<string, Span[]>; roots: Span[] } {
  const children = new Map<string, Span[]>();
  const roots: Span[] = [];
  for (const span of spans) {
    const parent = span.parentSpanId;
    if (parent === undefined) {
      roots.push(span);
    } else {
      if (!byId.has(parent)) {
        throw misuseError(
          `${name}: span ${describeValue(span.spanId)} parentSpanId ${describeValue(parent)} does not name a recorded span`,
        );
      }
      const siblings = children.get(parent);
      if (siblings === undefined) children.set(parent, [span]);
      else siblings.push(span);
    }
  }
  return { children, roots };
}

function ancestorCounts(
  name: string,
  spans: readonly Span[],
  byId: ReadonlyMap<string, Span>,
): Map<string, number> {
  const { children, roots } = spanForest(name, spans, byId);
  const counts = new Map<string, number>();
  const names = new Map<string, number>();
  const pending = roots.map((span) => ({ span, leave: false }));
  for (let entry = pending.pop(); entry !== undefined; entry = pending.pop()) {
    const { span, leave } = entry;
    const count = names.get(span.name) ?? 0;
    if (leave) {
      names.set(span.name, count - 1);
      continue;
    }
    names.set(span.name, count + 1);
    counts.set(span.spanId, count + 1);
    pending.push({ span, leave: true });
    const descendants = children.get(span.spanId);
    if (descendants === undefined) continue;
    for (const child of descendants) pending.push({ span: child, leave: false });
  }
  const cycle = spans.find((span) => !counts.has(span.spanId));
  if (cycle !== undefined) {
    throw misuseError(`${name}: span ${describeValue(cycle.spanId)} is in a parent cycle`);
  }
  return counts;
}

function listed(ids: readonly string[]): string {
  return ids.map((id) => describeValue(id)).join(', ');
}

function normalized(text: string): string {
  return lowercase(trimText(text))
    .split(OUTPUT_SPACE)
    .filter((part) => part !== '')
    .join(' ');
}

/**
 * The output text of a model span, or `undefined` when the call has no textual output. Text parts
 * of one message are concatenated. A message with no text part uses a string `content`, including
 * `""`. Messages are joined with newlines. An absent attribute, or messages with no text, is not
 * empty text: that call ends the stagnant run.
 */
function outputText(name: string, span: Span): string | undefined {
  const messages = span.attributes['gen_ai.output.messages'];
  if (messages === undefined) return undefined;
  if (!Array.isArray(messages)) {
    throw bad(name, span.spanId, 'attribute gen_ai.output.messages must be an array', messages);
  }
  let textual = false;
  const lines: string[] = [];
  for (const message of messages) {
    const text = messageText(name, span.spanId, message);
    if (text !== undefined) textual = true;
    lines.push(text ?? '');
  }
  return textual ? lines.join('\n') : undefined;
}

/** Recorded text, including `""`, or `undefined` when the message has none. */
function messageText(name: string, spanId: string, message: unknown): string | undefined {
  if (!isPlainObject(message)) bad(name, spanId, 'output message must be an object', message);
  const fromParts = textFromParts(name, spanId, message);
  if (fromParts !== undefined) return fromParts;
  if (!Object.hasOwn(message, 'content')) return undefined;
  const { content } = message;
  if (typeof content !== 'string') {
    bad(name, spanId, 'output message content must be a string', content);
  }
  return content;
}

/** Text parts joined, or `undefined` when the message has no text part. */
function textFromParts(
  name: string,
  spanId: string,
  message: Record<string, unknown>,
): string | undefined {
  if (!Object.hasOwn(message, 'parts')) return undefined;
  const { parts } = message;
  if (!Array.isArray(parts)) bad(name, spanId, 'output message parts must be an array', parts);
  const bits: string[] = [];
  for (const part of parts) {
    const text = textPart(name, spanId, part);
    if (text !== undefined) bits.push(text);
  }
  return bits.length > 0 ? bits.join('') : undefined;
}

/** The text of one part, or `undefined` when the part is not a text part. */
function textPart(name: string, spanId: string, part: unknown): string | undefined {
  if (!isPlainObject(part)) bad(name, spanId, 'output part must be an object', part);
  if (typeof part['type'] !== 'string' || part['type'] === '') {
    bad(name, spanId, 'output part type must be a non-empty string', part['type']);
  }
  if (part['type'] !== 'text') return undefined;
  const content = part['content'];
  if (typeof content !== 'string') bad(name, spanId, 'text part content must be a string', content);
  return content;
}

function bad(name: string, spanId: string, rule: string, value: unknown): never {
  throw misuseError(`${name}: span ${describeValue(spanId)} ${rule}, got ${describeValue(value)}`);
}

function checkInteger(
  name: string,
  option: string,
  value: number | undefined,
  minimum: number,
): void {
  if (value !== undefined && !(Number.isInteger(value) && value >= minimum)) {
    throw new RangeError(
      `${name}: ${option} must be a finite integer of ${minimum} or more, got ${describeValue(value)}`,
    );
  }
}
