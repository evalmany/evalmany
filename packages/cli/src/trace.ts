import type { Span } from '@trialkit/core';
import type { LogEntry } from '@trialkit/core/util';
import { type Html, html } from './markup.js';
import type { TrialRecord } from './types.js';

const TRIAL_BYTES = 256 * 1024;
const REPORT_BYTES = 10 * 1024 * 1024;
const MARKDOWN_BYTES = 64 * 1024;
const encoder = new TextEncoder();

export interface TraceBudget {
  remaining: number;
  ordinal: number;
  omittedSpans: number;
  omittedLogs: number;
}

export function traceBudget(): TraceBudget {
  return { remaining: REPORT_BYTES - 256, ordinal: 0, omittedSpans: 0, omittedLogs: 0 };
}

interface Row {
  span: Span;
  depth: number;
}

/** Parent-first traversal without recursion, preserving root and sibling record order. */
function rows(spans: readonly Span[]): Row[] {
  const children = new Map<string, Span[]>();
  const roots: Span[] = [];
  for (const span of spans) {
    if (span.parentSpanId === undefined) roots.push(span);
    else {
      const siblings = children.get(span.parentSpanId) ?? [];
      siblings.push(span);
      children.set(span.parentSpanId, siblings);
    }
  }
  const result: Row[] = [];
  const stack = roots.map((span) => ({ span, depth: 0 })).reverse();
  while (stack.length > 0) {
    const row = stack.pop() as Row;
    result.push(row);
    const descendants = children.get(row.span.spanId) ?? [];
    for (let index = descendants.length - 1; index >= 0; index--) {
      stack.push({ span: descendants[index] as Span, depth: row.depth + 1 });
    }
  }
  return result;
}

function kind(span: Span): string {
  const operation = span.attributes['gen_ai.operation.name'];
  if (operation === 'chat' || operation === 'generate_content') return 'model';
  if (operation === 'execute_tool') return 'tool';
  return 'other';
}

const MODEL_FIELDS = ['gen_ai.request.model', 'gen_ai.input.messages', 'gen_ai.output.messages'];
const TOOL_FIELDS = ['gen_ai.tool.name', 'gen_ai.tool.call.arguments', 'gen_ai.tool.call.result'];
const ERROR_FIELDS = ['error.type', 'error.message', 'exception.message', 'exception.stacktrace'];

function selected(span: Span): string[] {
  let primary: readonly string[] = [];
  const step = kind(span);
  if (step === 'model') primary = MODEL_FIELDS;
  if (step === 'tool') primary = TOOL_FIELDS;
  return [...primary, ...ERROR_FIELDS];
}

function valueText(value: unknown): string {
  return typeof value === 'string' ? value : (JSON.stringify(value) ?? 'null');
}
const ESCAPED_BYTES: Record<string, number> = { '&': 5, '<': 4, '>': 4, '"': 6, "'": 5 };

function utf8Size(char: string): number {
  const point = char.codePointAt(0) ?? 0;
  if (point <= 0x7f) return 1;
  if (point <= 0x7ff) return 2;
  return point <= 0xffff ? 3 : 4;
}

export function preview(text: string, limit: number): { text: string; clipped: boolean } {
  let end = 0;
  let count = 0;
  for (const char of text) {
    if (count === limit) return { text: text.slice(0, end), clipped: true };
    end += char.length;
    count++;
  }
  return { text, clipped: false };
}

/** Limit escaped value bytes, so markup expansion cannot evade the value limit. */
export function bounded(text: string, maxBytes: number): { text: string; omitted: number } {
  let used = 0;
  let end = 0;
  let omitted = 0;
  let clipped = false;
  for (const char of text) {
    if (clipped) {
      omitted++;
      continue;
    }
    const size = ESCAPED_BYTES[char] ?? utf8Size(char);
    if (used + size > maxBytes) {
      omitted++;
      clipped = true;
      continue;
    }
    used += size;
    end += char.length;
  }
  return { text: text.slice(0, end), omitted };
}

function renderValue(value: unknown): Html {
  const text = valueText(value);
  const limited = bounded(text, 4096);
  const part = preview(limited.text, 300);
  const suffix =
    limited.omitted > 0 ? ` (${limited.omitted} characters omitted; see source JSONL)` : '';
  if (!part.clipped) return html`<span class="trace-value">${limited.text}${suffix}</span>`;
  return html`<details class="trace-value"><summary>${part.text}…</summary><span>${limited.text}${suffix}</span></details>`;
}

function times(span: Span): string {
  const parts: string[] = [];
  if (span.start !== undefined) parts.push(`start +${span.start} ms`);
  if (span.end !== undefined) parts.push(`end +${span.end} ms`);
  if (span.start !== undefined && span.end !== undefined)
    parts.push(`duration ${span.end - span.start} ms`);
  return parts.join('; ') || 'Times not recorded';
}

function spanRow({ span, depth }: Row, ordinal: number): Html {
  const keys = selected(span);
  const remaining = Object.keys(span.attributes).filter((key) => !keys.includes(key));
  const name = preview(span.name, 300);
  return html`<details class="trace-step" id="trace-${ordinal}" style="margin-left:${Math.min(depth, 20) * 12}px"><summary>${kind(span)} ${name.text}${name.clipped ? '…' : ''} · ${span.status}</summary>
<div>Name: ${renderValue(span.name)}</div><div>Span id: ${renderValue(span.spanId)} · Parent: ${span.parentSpanId === undefined ? 'none' : renderValue(span.parentSpanId)}</div><div>${times(span)}</div>
${keys.map((key) => html`<div>${key}: ${Object.hasOwn(span.attributes, key) ? renderValue(span.attributes[key]) : 'Not recorded'}</div>`)}
${remaining.length > 0 && html`<details><summary>Other attributes</summary>${remaining.map((key) => html`<div>${renderValue(key)}: ${renderValue(span.attributes[key])}</div>`)}</details>`}</details>`;
}

function take(fragment: Html, budget: TraceBudget, local: { remaining: number }): boolean {
  const size = encoder.encode(fragment.text).byteLength;
  if (size > local.remaining || size > budget.remaining) return false;
  local.remaining -= size;
  budget.remaining -= size;
  return true;
}

function renderLogs(
  logs: readonly LogEntry[],
  budget: TraceBudget,
  local: { remaining: number },
): Html[] {
  const fragments: Html[] = [];
  for (const entry of logs) {
    const fragment = html`<li>#${entry.sequence} +${entry.offsetMs} ms ${renderValue(entry.message)}${entry.data !== undefined && html` · data: ${renderValue(entry.data)}`}</li>`;
    if (!take(fragment, budget, local)) break;
    fragments.push(fragment);
  }
  return fragments;
}

/** Render static HTML with bounded, escaped fragments; caller shares the budget across the report. */
export function traceHtml(trial: TrialRecord, budget: TraceBudget): Html {
  if (budget.remaining < 512) {
    budget.omittedSpans += trial.spans?.length ?? 0;
    budget.omittedLogs += trial.logs?.length ?? 0;
    return html``;
  }
  const local = { remaining: Math.min(TRIAL_BYTES, budget.remaining) };
  // Reserve space for both omission notices and the section wrappers.
  local.remaining = Math.max(0, local.remaining - 512);
  const available = local.remaining;
  const spanRows = rows(trial.spans ?? []);
  const spanFragments: Html[] = [];
  for (const row of spanRows) {
    const fragment = spanRow(row, budget.ordinal++);
    if (!take(fragment, budget, local)) break;
    spanFragments.push(fragment);
  }
  const logs = trial.logs ?? [];
  const logFragments = renderLogs(logs, budget, local);
  const omittedSpans = spanRows.length - spanFragments.length;
  const omittedLogs = logs.length - logFragments.length;
  const wrapper = html`<details class="trace"><summary>Trace</summary>${spanRows.length === 0 ? html`<p>Not recorded</p>` : spanFragments}${omittedSpans > 0 && html`<p>${omittedSpans} span(s) omitted; see source JSONL.</p>`}</details>
<details class="trace"><summary>Logs</summary>${logs.length === 0 ? html`<p>Not recorded</p>` : html`<ol>${logFragments}</ol>`}${omittedLogs > 0 && html`<p>${omittedLogs} log(s) omitted; see source JSONL.</p>`}</details>`;
  const wrappers = encoder.encode(wrapper.text).byteLength - (available - local.remaining);
  budget.remaining = Math.max(0, budget.remaining - wrappers);
  return wrapper;
}

/** Escapes Markdown syntax and flattens line breaks. */
export function escapeMarkdown(text: string): string {
  return text.replace(/[\\`*_[\]<>|#~&]/g, '\\$&').replace(/\s*[\r\n]+\s*/g, ' ');
}

function short(value: unknown): string {
  const part = preview(valueText(value), 300);
  return escapeMarkdown(part.clipped ? `${part.text}…` : part.text);
}

export interface MarkdownTraceBudget {
  remaining: number;
  omittedSpans: number;
  omittedLogs: number;
  omittedSources: number;
}

/** Markdown trace lines, bounded across the report and per trial. */
export function traceMarkdown(trial: TrialRecord, budget: MarkdownTraceBudget): string[] {
  const spanRows = rows(trial.spans ?? []);
  const logs = trial.logs ?? [];
  if (spanRows.length === 0 && logs.length === 0) return [];
  const lines: string[] = [];
  const add = (line: string, reserve = 128): boolean => {
    const size = encoder.encode(`${line}\n`).byteLength;
    if (size > budget.remaining - reserve) return false;
    budget.remaining -= size;
    lines.push(line);
    return true;
  };
  const shownSpans = appendMarkdown(spanRows.slice(0, 20).map(spanMarkdownRow), add);
  const shownLogs = appendMarkdown(logs.slice(0, 20).map(logMarkdownRow), add);
  if (
    spanRows.length > shownSpans &&
    !add(`- ${spanRows.length - shownSpans} span(s) omitted; see source JSONL.`, 0)
  )
    budget.omittedSpans += spanRows.length - shownSpans;
  if (
    logs.length > shownLogs &&
    !add(`- ${logs.length - shownLogs} log(s) omitted; see source JSONL.`, 0)
  )
    budget.omittedLogs += logs.length - shownLogs;
  return lines;
}

function appendMarkdown(items: readonly string[], add: (line: string) => boolean): number {
  let shown = 0;
  for (const item of items) {
    if (!add(item)) break;
    shown++;
  }
  return shown;
}

function spanMarkdownRow({ span, depth }: Row): string {
  const fields = selected(span)
    .filter((key) => Object.hasOwn(span.attributes, key))
    .map((key) => `${escapeMarkdown(key)}: ${short(span.attributes[key])}`)
    .join('; ');
  return `${'  '.repeat(Math.min(depth, 20))}- ${kind(span)} ${short(span.name)} [${span.status}]; id ${short(span.spanId)}; parent ${span.parentSpanId === undefined ? 'none' : short(span.parentSpanId)}; ${times(span)}${fields ? `; ${fields}` : ''}`;
}

function logMarkdownRow(entry: LogEntry): string {
  return `- Log #${entry.sequence} +${entry.offsetMs} ms: ${short(entry.message)}${entry.data === undefined ? '' : `; data: ${short(entry.data)}`}`;
}

export function markdownTraceBudget(): MarkdownTraceBudget {
  return { remaining: MARKDOWN_BYTES - 256, omittedSpans: 0, omittedLogs: 0, omittedSources: 0 };
}

export const TRACE_STYLE = `
.trace { margin: 8px 0; }
.trace-step { border-left: 1px solid var(--muted); padding-left: 8px; }
.trace-value { white-space: pre-wrap; overflow-wrap: anywhere; }
`;
