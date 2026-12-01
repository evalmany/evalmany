import type { Span } from '@trialkit/core';
import type { Html, LogEntry } from '@trialkit/core/internal';
import type { TrialRecord } from '../read/types.js';
import { escapeMarkdown } from './document.js';
import { html, htmlList } from './html-budget.js';
import {
  clip,
  HTML_BYTES,
  MARKDOWN_BYTES,
  MARKDOWN_TRACE_ROWS,
  shortText,
  TRIAL_BYTES,
} from './limits.js';

const encoder = new TextEncoder();

export interface TraceBudget {
  remaining: number;
  ordinal: number;
  omittedSpans: number;
  omittedLogs: number;
}

export function traceBudget(): TraceBudget {
  return { remaining: HTML_BYTES - 256, ordinal: 0, omittedSpans: 0, omittedLogs: 0 };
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
/** A recorded value: its preview with the whole value behind a click when it is long (see `clip`). */
function renderValue(value: unknown): Html {
  const { whole, preview } = clip(valueText(value));
  if (preview === undefined) return html`<span class="trace-value">${whole}</span>`;
  return html`<details class="trace-value"><summary>${preview}</summary><span>${whole}</span></details>`;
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
  return html`<details class="trace-step" id="trace-${ordinal}" style="margin-left:${Math.min(depth, 20) * 12}px"><summary>${kind(span)} ${shortText(span.name)} · ${span.status}</summary>
<div>Name: ${renderValue(span.name)}</div><div>Span id: ${renderValue(span.spanId)} · Parent: ${span.parentSpanId === undefined ? 'none' : renderValue(span.parentSpanId)}</div><div>${times(span)}</div>
${htmlList(keys, (key) => html`<div>${key}: ${Object.hasOwn(span.attributes, key) ? renderValue(span.attributes[key]) : 'Not recorded'}</div>`)}
${remaining.length > 0 && html`<details><summary>Other attributes</summary>${htmlList(remaining, (key) => html`<div>${renderValue(key)}: ${renderValue(span.attributes[key])}</div>`)}</details>`}</details>`;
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

function short(value: unknown): string {
  return escapeMarkdown(shortText(valueText(value)));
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
  const shownSpans = appendMarkdown(
    spanRows.slice(0, MARKDOWN_TRACE_ROWS).map(spanMarkdownRow),
    add,
  );
  const shownLogs = appendMarkdown(logs.slice(0, MARKDOWN_TRACE_ROWS).map(logMarkdownRow), add);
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
