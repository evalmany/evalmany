import type { ToolCall } from '@trialkit/core';
import { JUDGE_FIELDS, JUDGE_NAMES } from './decode.js';
import { caseText, plural, shortHashes } from './format.js';
import { type Html, html } from './markup.js';
import type { CaseRecord, TrialRecord, TrialScore } from './types.js';
import { compareNames } from './util.js';

/** A text with more characters than this shows its start, and the whole text behind a click. */
const PREVIEW_CHARS = 300;

/**
 * The cases of a run, by case id, each with its trials: the input and output of the task call, the
 * scores with their reasons and judges, and the error. Each text from the history goes through
 * `clipped`, so the markup escapes it and a long one does not fill the page.
 */
export function caseList(
  cases: readonly CaseRecord[],
  trials: ReadonlyMap<string, readonly TrialRecord[]> | undefined,
): Html {
  if (cases.length === 0) return html`<p class="muted">No case completed.</p>`;
  const sorted = [...cases].sort((a, b) => compareNames(a.caseId, b.caseId));
  return html`${sorted.map((record) => caseSection(record, trials?.get(record.caseId) ?? []))}`;
}

function caseSection(record: CaseRecord, trials: readonly TrialRecord[]): Html {
  return html`<article class="case">
<h4><code>${record.caseId}</code> <span class="o-${record.outcome}">${caseText(record)}</span></h4>
${record.tags.length > 0 && html`<p class="muted">Tags: ${record.tags.map((tag) => html`<code>${tag}</code> `)}</p>`}
${record.reason !== undefined && html`<div class="muted">${clipped(record.reason)}</div>`}
${
  trials.length === 0
    ? html`<p class="muted">No trial ran.</p>`
    : html`<div class="panels">${trials.map(trialPanel)}</div>`
}
</article>`;
}

function trialPanel({ trial, outcome, scores, error, run, toolCalls }: TrialRecord): Html {
  return html`<div class="panel">
<div class="panel-title">Trial ${trial} <span class="o-${outcome}">${outcome}</span></div>
<dl class="fields">
${callFields(run)}
${scores.length > 0 && html`<dt>Scores</dt><dd><ul class="scores">${scores.map(scoreItem)}</ul></dd>`}
${(toolCalls?.length ?? 0) > 0 && html`<dt>Tool calls</dt><dd><ol>${toolCalls?.map(toolItem)}</ol></dd>`}
${error !== undefined && html`<dt>Error</dt><dd class="o-error">${clipped(error)}</dd>`}
</dl>
</div>`;
}

function toolItem(call: ToolCall): Html {
  return html`<li><code>${call.name ?? 'null'}</code>
<dl class="fields">
<dt>Arguments</dt><dd class="io">${clipped(valueText(call.arguments))}</dd>
<dt>Result</dt><dd class="io">${clipped(valueText(call.result))}</dd>
<dt>Error</dt><dd>${call.error === true ? 'yes' : 'no'}</dd>
</dl></li>`;
}

/** The input and the output of the task call. A trial has no output when the task threw. */
function callFields(run: TrialRecord['run']): Html {
  if (!run) return html`<dt>Input and output</dt><dd class="muted">Not recorded.</dd>`;
  const output = Object.hasOwn(run, 'output')
    ? html`<dd class="io">${clipped(valueText(run.output))}</dd>`
    : html`<dd class="muted">None: the task threw.</dd>`;
  return html`<dt>Input</dt><dd class="io">${clipped(valueText(run.input))}</dd>
<dt>Output</dt>${output}`;
}

function scoreItem({ name, version, value, pass, reason, judge }: TrialScore): Html {
  const verdict = pass ? 'pass' : 'fail';
  const recorded = JUDGE_FIELDS.flatMap((field) => {
    const text = judge[field];
    return text === undefined ? [] : [{ name: JUDGE_NAMES[field], text }];
  });
  return html`<li><code>${name}@${version}</code> <span class="o-${verdict}">${verdict} ${value.toFixed(2)}</span>
${reason !== undefined && html`<div class="muted">${clipped(reason)}</div>`}
${
  recorded.length > 0 &&
  html`<div class="muted">Judge: ${recorded.map((field, index) => html`${index > 0 && ' · '}${field.name} <code title="${field.text}">${shortHashes(field.text)}</code>`)}</div>`
}</li>`;
}

/** A recorded value as text: a string as it is, any other JSON value as indented JSON. */
export function valueText(value: unknown): string {
  return typeof value === 'string' ? value : JSON.stringify(value, null, 2);
}

/**
 * A text from the history. A short one shows as it is. A long one shows its start, and a click on
 * it opens the whole text (`details`, so the page needs no script).
 */
export function clipped(text: string): Html {
  if (text === '') return html`<span class="muted">(empty)</span>`;
  if (text.length <= PREVIEW_CHARS) return html`<div class="text">${text}</div>`;
  return html`<details class="clip">
<summary><span class="preview text">${startOf(text, PREVIEW_CHARS)}…</span><span class="more">Show all ${plural(text.length, 'character')}</span><span class="less">Show less</span></summary>
<div class="text">${text}</div>
</details>`;
}

/** The first `limit` characters of the text, without half of a surrogate pair at the end. */
function startOf(text: string, limit: number): string {
  const last = text.charCodeAt(limit - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? limit - 1 : limit);
}

export const CASES_STYLE = `
.case { margin: 24px 0; }
.case h4 { margin: 0 0 4px; }
.case .panels { margin-top: 8px; }
.fields { margin: 0; }
.fields dt { margin-top: 8px; color: var(--muted); font-size: 12px; }
.fields dd { margin: 0; }
.io { font: 12px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
.scores { margin: 0; padding: 0; list-style: none; }
.scores li + li { margin-top: 6px; }
.text { white-space: pre-wrap; overflow-wrap: anywhere; }
details.clip { margin: 0; }
.clip summary { color: inherit; list-style: none; }
.clip summary::-webkit-details-marker { display: none; }
.clip .preview { display: block; }
.clip .more, .clip .less { color: var(--s0); font: 12px system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
.clip[open] .preview, .clip[open] .more, .clip:not([open]) .less { display: none; }
`;
