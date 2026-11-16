// A trial's recorded spans as steps: the short list in a grid cell and the "All steps" panel.

import { type ModelCall, modelCalls, type Span, type ToolCall, toolCalls } from '@trialkit/core';
import { type Html, html } from '@trialkit/core/util';
import { clip } from './html.js';

/** Which run of the page a trial belongs to: the single run, or a side of a comparison (`draft` is your changes). */
export type RunSide = 'single' | 'saved' | 'draft';

/** The trial whose steps a request shows. */
export interface StepsTarget {
  side: RunSide;
  runId: string;
  caseIndex: number;
  trial: number;
}

/** One recorded operation, in record order. */
export interface Step {
  kind: 'tool' | 'model' | 'span';
  /** The tool name, the model, or the span name. */
  name: string;
  /** Tool steps only; absent when the span did not record them. */
  arguments?: unknown;
  result?: unknown;
  /** The `error.type` attribute, or `error`, when the span ended in error. */
  error?: string;
  /** Milliseconds; only when the span has both times. */
  durationMs?: number;
}

const ROUTE = '/trajectory';
const SIDES: readonly string[] = ['single', 'saved', 'draft'] satisfies readonly RunSide[];
const CELL_STEPS = 5;
const CELL_VALUE_BYTES = 100;
const PANEL_STEPS = 16;
const PANEL_VALUE_BYTES = 1024;
/** The cap of a panel response. */
export const PANEL_BYTES = 64 * 1024;
/** Room in a panel for the `<ol>` around the steps. */
const PANEL_FRAME_BYTES = 128;
const NAME_BYTES = 200;

function isSide(value: string | null): value is RunSide {
  return value !== null && SIDES.includes(value);
}

/** The path and query of a request for the steps of `target` from the step number `from` (0-based). */
export function stepsUrl(target: StepsTarget, from: number): string {
  const query = new URLSearchParams({
    side: target.side,
    run: target.runId,
    case: String(target.caseIndex),
    trial: String(target.trial),
    from: String(from),
  });
  return `${ROUTE}?${query}`;
}

/** The inverse of `stepsUrl` for the query of a request; `undefined` when a field is missing or not valid. */
export function parseStepsQuery(
  params: URLSearchParams,
): { target: StepsTarget; from: number } | undefined {
  const side = params.get('side');
  const runId = params.get('run');
  const caseIndex = params.get('case');
  const trial = params.get('trial');
  const from = params.get('from');
  if (runId === null || runId.length === 0 || runId.length > 128) return undefined;
  if (!isSide(side) || caseIndex === null || !/^(0|[1-9]\d{0,15})$/.test(caseIndex))
    return undefined;
  if (trial === null || !/^[1-9]\d{0,15}$/.test(trial)) return undefined;
  if (from === null || !/^(0|[1-9]\d{0,15})$/.test(from)) return undefined;
  const position = Number(caseIndex);
  const trialNumber = Number(trial);
  const offset = Number(from);
  if (![position, trialNumber, offset].every(Number.isSafeInteger)) return undefined;
  return { target: { side, runId, caseIndex: position, trial: trialNumber }, from: offset };
}

function stepOf(span: Span, tool: ToolCall | undefined, model: ModelCall | undefined): Step {
  const step: Step = { kind: 'span', name: span.name };
  if (tool) {
    step.kind = 'tool';
    step.name = tool.name ?? span.name;
    if (tool.arguments !== null) step.arguments = tool.arguments;
    if (tool.result !== null) step.result = tool.result;
  } else if (model) {
    step.kind = 'model';
    step.name = model.model ?? span.name;
  }
  if (span.status === 'error') {
    const type = span.attributes['error.type'];
    step.error = typeof type === 'string' ? type : 'error';
  }
  if (typeof span.start === 'number' && typeof span.end === 'number') {
    step.durationMs = span.end - span.start;
  }
  return step;
}

/** At most `count` steps from the step number `from`, in the order of the span list. */
export function stepsOf(spans: readonly Span[], from: number, count: number): Step[] {
  const tools = new Map(toolCalls(spans).map((call) => [call.index, call]));
  const models = new Map(modelCalls(spans).map((call) => [call.index, call]));
  return spans
    .slice(from, from + count)
    .map((span, offset) => stepOf(span, tools.get(from + offset), models.get(from + offset)));
}

function duration(milliseconds: number): string {
  if (milliseconds < 1) return '<1 ms';
  if (milliseconds < 1000) return `${Math.round(milliseconds)} ms`;
  return `${(milliseconds / 1000).toFixed(1)} s`;
}

function valueText(value: unknown, bytes: number, pretty: boolean): string {
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, pretty ? 2 : 0);
  return clip(text ?? '', bytes);
}

function stepItem(step: Step, bytes: number, pretty: boolean): Html {
  return html`<li class="step ${step.kind}"><span class="kind">${step.kind}</span> <strong>${clip(step.name, NAME_BYTES)}</strong>${
    step.arguments !== undefined &&
    html` <code class="args">${valueText(step.arguments, bytes, pretty)}</code>`
  }${
    step.result !== undefined &&
    html` <span class="arrow">→</span> <code class="result">${valueText(step.result, bytes, pretty)}</code>`
  }${step.error !== undefined && html` <span class="failed">${clip(step.error, NAME_BYTES)}</span>`}${
    step.durationMs !== undefined && html` <span class="time">${duration(step.durationMs)}</span>`
  }</li>`;
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

/**
 * The trajectory of a trial in its grid cell: the number of model calls and the first five steps.
 * A trial without spans says so; that is not the same as a trial without tool calls.
 */
export function trajectoryCell(spans: readonly Span[] | undefined, target: StepsTarget): Html {
  if (spans === undefined || spans.length === 0) {
    return html`<p class="muted">No trajectory recorded</p>`;
  }
  const steps = stepsOf(spans, 0, CELL_STEPS);
  return html`<details><summary>Trajectory: ${plural(modelCalls(spans).length, 'model call')}, ${plural(spans.length, 'step')}</summary>
    <ol class="steps">${steps.map((step) => stepItem(step, CELL_VALUE_BYTES, false))}</ol>
    <div class="steps-box"><button type="button" hx-get="${stepsUrl(target, 0)}" hx-target="closest .steps-box" hx-swap="innerHTML">All steps</button></div>
  </details>`;
}

/** The button that loads the next page. */
function moreButton(target: StepsTarget, next: number, left: number): Html {
  return html`<button type="button" hx-get="${stepsUrl(target, next)}" hx-target="this" hx-swap="outerHTML">More steps (${left} left)</button>`;
}

/**
 * One page of the "All steps" panel: up to 16 steps from the step number `from`, each value clipped
 * to 1 KiB, and the whole fragment at most `PANEL_BYTES`. A page that would be larger ends early; the
 * "More steps" button continues from the first step that it left out. `undefined` when the trial
 * has no step number `from`.
 */
export function stepsPanel(
  spans: readonly Span[],
  target: StepsTarget,
  from: number,
): string | undefined {
  if (from >= spans.length) return undefined;
  const items: Html[] = [];
  // Reserve the largest button: the step number and the count have at most this many digits.
  let size =
    PANEL_FRAME_BYTES + Buffer.byteLength(moreButton(target, spans.length, spans.length).text);
  for (const step of stepsOf(spans, from, PANEL_STEPS)) {
    const item = stepItem(step, PANEL_VALUE_BYTES, true);
    size += Buffer.byteLength(item.text);
    if (items.length > 0 && size > PANEL_BYTES) break;
    items.push(item);
  }
  const next = from + items.length;
  return html`<ol class="steps all" start="${from + 1}">${items}</ol>${
    next < spans.length && moreButton(target, next, spans.length - next)
  }`.text;
}
