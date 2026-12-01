import { type Html, percent, plural } from '@trialkit/core/internal';
import { caseText, judgeTemplateText, shortHashes } from '../format.js';
import type { PassKCase, PassKSummary } from '../model/types.js';
import {
  type CaseRecord,
  JUDGE_FIELDS,
  JUDGE_NAMES,
  type JudgeFields,
  type TrialRecord,
  type TrialScore,
} from '../read/types.js';
import { compareNames } from '../util.js';
import { HtmlLimitError, html, htmlList } from './html-budget.js';
import { clip, HTML_BYTES } from './limits.js';
import { type TraceBudget, traceBudget, traceHtml } from './trace.js';

/**
 * The cases of a run, by case id, each with its trials: the input and output of the task call, the
 * scores with their reasons and judges, and the error. Each text from the history goes through
 * `clipped`, so the markup escapes it and a long one does not fill the page.
 */
export function caseList(
  cases: readonly CaseRecord[],
  trials: ReadonlyMap<string, readonly TrialRecord[]> | undefined,
  budget: TraceBudget = traceBudget(),
  passK?: readonly PassKSummary[],
  limit = HTML_BYTES,
): Html {
  if (cases.length * '<article class="case">\n<h4><code></code></h4></article>'.length > limit)
    throw new HtmlLimitError();
  const sorted = [...cases].sort((a, b) => compareNames(a.caseId, b.caseId));
  const completed = new Set(cases.map((record) => record.caseId));
  const incomplete = [...(trials ?? [])].filter(([id]) => !completed.has(id));
  let estimates: Map<string, { k: number; value: PassKCase }[]> | undefined;
  if (passK) {
    estimates = new Map();
    for (const result of passK) {
      for (const value of result.cases) {
        const list = estimates.get(value.caseId) ?? [];
        list.push({ k: result.k, value });
        estimates.set(value.caseId, list);
      }
    }
  }
  if (sorted.length === 0 && incomplete.length === 0)
    return html`<p class="muted">No case completed.</p>`;
  const complete = htmlList(
    sorted,
    (record) =>
      caseSection(record, trials?.get(record.caseId) ?? [], budget, estimates?.get(record.caseId)),
    limit,
  );
  const remaining = limit - Buffer.byteLength(complete.text, 'utf8');
  const unfinished = htmlList(
    incomplete,
    ([id, records]) =>
      html`<article class="case"><h4><code>${id}</code></h4><div class="panels">${htmlList(records, (record) => trialPanel(record, budget), remaining)}</div></article>`,
    remaining,
  );
  return html`${complete}${unfinished}`;
}

function caseSection(
  record: CaseRecord,
  trials: readonly TrialRecord[],
  budget: TraceBudget,
  passK?: readonly { k: number; value: PassKCase }[],
): Html {
  return html`<article class="case">
<h4><code>${record.caseId}</code> <span class="o-${record.outcome}">${caseText(record)}</span></h4>${passK && htmlList(passK, ({ k, value }) => html`<p class="muted">pass@${k}: ${value.passAtK === null ? `not computed: ${value.reason}` : `${percent(value.passAtK)} (1 case, ${value.trials} trials)`} · pass^${k}: ${value.passHatK === null ? `not computed: ${value.reason}` : `${percent(value.passHatK)} (1 case, ${value.trials} trials)`}</p>`)}
${record.tags.length > 0 && html`<p class="muted">Tags: ${htmlList(record.tags, (tag) => html`<code>${tag}</code> `)}</p>`}
${record.reason !== undefined && html`<div class="muted">${clipped(record.reason, budget)}</div>`}
${
  trials.length === 0
    ? html`<p class="muted">No trial ran.</p>`
    : html`<div class="panels">${htmlList(trials, (trial) => trialPanel(trial, budget))}</div>`
}
</article>`;
}

function trialPanel(record: TrialRecord, budget: TraceBudget): Html {
  const { trial, outcome, scores, error, run } = record;
  return html`<div class="panel">
<div class="panel-title">Trial ${trial} ${outcome === undefined ? 'No trial completion recorded' : html`<span class="o-${outcome}">${outcome}</span>`}</div>
<dl class="fields">
${callFields(run, budget)}
${scores.length > 0 && html`<dt>Scores</dt><dd><ul class="scores">${htmlList(scores, (score) => scoreItem(score, budget))}</ul></dd>`}
${error !== undefined && html`<dt>Error</dt><dd class="o-error">${clipped(error, budget)}</dd>`}
</dl>
${traceHtml(record, budget)}
</div>`;
}

/** The input and the output of the task call. A trial has no output when the task threw. */
function callFields(run: TrialRecord['run'], budget: TraceBudget): Html {
  if (!run) return html`<dt>Input and output</dt><dd class="muted">Not recorded.</dd>`;
  const output = Object.hasOwn(run, 'output')
    ? html`<dd class="io">${clipped(valueText(run.output), budget)}</dd>`
    : html`<dd class="muted">None: the task threw.</dd>`;
  return html`<dt>Input</dt><dd class="io">${clipped(valueText(run.input), budget)}</dd>
<dt>Output</dt>${output}`;
}

function scoreItem(
  { name, version, value, pass, reason, judge }: TrialScore,
  budget: TraceBudget,
): Html {
  const verdict = pass ? 'pass' : 'fail';
  const recorded = judgeEntries(judge);
  return html`<li><code>${name}@${version}</code> <span class="o-${verdict}">${verdict} ${value.toFixed(2)}</span>
${reason !== undefined && html`<div class="muted">${clipped(reason, budget)}</div>`}
${
  recorded.length > 0 &&
  html`<div class="muted">Judge: ${recorded.map((field, index) => html`${index > 0 && ' · '}${field.name} <code title="${field.text}">${shortHashes(field.text)}</code>`)}</div>`
}</li>`;
}

/** What a score records about its judge, as the page names it. The template shows an override. */
function judgeEntries(judge: JudgeFields): { name: string; text: string }[] {
  return JUDGE_FIELDS.flatMap((field) => {
    if (field === 'promptSource') return [];
    const text = field === 'template' ? judgeTemplateText(judge) : judge[field];
    return text === undefined ? [] : [{ name: JUDGE_NAMES[field], text }];
  });
}

/** A recorded value as text: a string as it is, any other JSON value as indented JSON. */
export function valueText(value: unknown): string {
  return typeof value === 'string' ? value : JSON.stringify(value, null, 2);
}

/**
 * A text from the history. A short one shows as it is. A long one shows its preview, and the
 * whole text (cut as `clip` cuts it) behind a click.
 */
export function clipped(text: string, budget?: TraceBudget): Html {
  if (budget && budget.remaining < 128) return html`<span>Value omitted; see source JSONL.</span>`;
  if (text === '') return html`<span class="muted">(empty)</span>`;
  const { whole, preview, omitted } = clip(text);
  const disclosure = omitted > 0 ? 'preview of' : 'all';
  const result =
    preview === undefined
      ? html`<div class="text">${whole}</div>`
      : html`<details class="clip">
<summary><span class="preview text">${preview}</span><span class="more">Show ${disclosure} ${plural(text.length, 'character')}</span><span class="less">Show less</span></summary>
<div class="text">${whole}</div>
</details>`;
  if (budget) {
    const bytes = new TextEncoder().encode(result.text).byteLength;
    if (bytes > budget.remaining) return html`<span>Value omitted; see source JSONL.</span>`;
    budget.remaining -= bytes;
  }
  return result;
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
