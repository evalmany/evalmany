import type { TrialkitEvent } from '@trialkit/core';
import type { StudioComparison } from './compare.js';
import { type DiffLine, jsonDiff, normalizeCases } from './diff.js';
import { type Html, html } from './html.js';
import type { JsonObject, LoadValue } from './protocol.js';

export interface PageState {
  loaded: LoadValue | undefined;
  config: JsonObject;
  cases: JsonObject[];
  selected: number[];
  trials: number;
  events: TrialkitEvent[];
  runCases: JsonObject[];
  busy: 'load' | 'run' | 'baseline' | 'save' | undefined;
  error: string | undefined;
  form: URLSearchParams | undefined;
  comparison: StudioComparison | undefined;
  headId: string | undefined;
  needsBase: boolean;
  baselineCalls: number;
  policyCurrent: boolean;
  canSave: boolean;
}

function json(value: unknown): string {
  return JSON.stringify(value, null, 2) ?? '';
}

function checked(value: boolean): Html | undefined {
  return value ? html` checked` : undefined;
}

function disabled(value: boolean): Html | undefined {
  return value ? html` disabled` : undefined;
}

function field(state: PageState, name: string, fallback: string): string {
  return state.form?.get(name) ?? fallback;
}

function configFields(state: PageState): Html[] {
  return Object.entries(state.config).map(([key, value], index) => {
    const name = `config.${index}`;
    if (typeof value === 'boolean') {
      const selected = state.form ? state.form.has(name) : value;
      return html`<label><input type="checkbox" name="${name}"${checked(selected)}> ${key}</label>`;
    }
    if (typeof value === 'string' && /[\r\n]/.test(value)) {
      // HTML discards one leading newline in a textarea; add one before the actual value.
      return html`<label>${key}<textarea name="${name}" rows="4">
${field(state, name, value)}</textarea></label>`;
    }
    if (typeof value === 'number' || typeof value === 'string') {
      const type = typeof value === 'number' ? 'number' : 'text';
      return html`<label>${key}<input type="${type}" name="${name}" value="${field(state, name, String(value))}"${typeof value === 'number' && html` step="any"`}></label>`;
    }
    return html`<label>${key}<textarea name="${name}" rows="4">${field(state, name, json(value))}</textarea></label>`;
  });
}

function caseFields(state: PageState, row: JsonObject, index: number): Html {
  const { id } = row;
  const name = (part: string) => `case.${index}.${part}`;
  const isSelected = state.form
    ? state.form.getAll('selected').includes(String(index))
    : state.selected.includes(index);
  const editable = state.loaded?.casesEditable === true;
  return html`<fieldset>
    <legend><label><input type="checkbox" name="selected" value="${index}"${checked(isSelected)}> Case ${index + 1}</label></legend>
    ${
      editable
        ? html`
      <label>Id<input name="${name('id')}" value="${field(state, name('id'), String(id ?? ''))}"></label>
      ${['input', 'expected', 'tags'].map((part) => html`<label>${part} (JSON)<textarea name="${name(part)}" rows="3">${field(state, name(part), json(row[part]))}</textarea></label>`)}
      <button type="button" name="remove" value="${index}" hx-post="/case/remove" hx-include="#editor" hx-target="#workspace" hx-swap="outerHTML" hx-sync="#editor:queue last"${disabled(state.cases.length <= 1)}>Remove case</button>
    `
        : html`<p>${String(id ?? '')}</p><pre>${json(row)}</pre>`
    }
  </fieldset>`;
}

export function page(token: string, state: PageState): string {
  return html`<!doctype html><html lang="en"><head>
    <meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
    <meta name="htmx-config" content='{"allowEval":false,"allowScriptTags":false}'>
    <title>trialkit studio</title><link rel="stylesheet" href="/static/studio.css">
    <script src="/static/htmx.min.js" defer></script>
  </head><body hx-headers="${JSON.stringify({ 'X-Studio-Token': token })}">
    <main><h1>trialkit studio</h1>${workspace(state)}</main>
  </body></html>`.text;
}

export function workspace(state: PageState): Html {
  if (!state.loaded) {
    return html`<div id="workspace"${state.busy === 'load' && html` hx-get="/workspace" hx-trigger="every 1s" hx-swap="outerHTML"`}>
      ${state.error ? html`<p role="alert">${state.error}</p><button hx-post="/load" hx-target="#workspace" hx-swap="outerHTML">Retry load</button>` : html`<p>Loading studio…</p><button hx-post="/stop" hx-target="#workspace" hx-swap="outerHTML">Stop</button>`}
    </div>`;
  }
  return html`<div id="workspace">
    ${status(state)}
    <form id="editor" hx-post="/draft" hx-trigger="change" hx-target="#workspace" hx-swap="none" hx-sync="this:queue last">
      <section><h2>Config</h2><p>Config is recorded in each run. Do not put secrets here.</p>${configFields(state)}</section>
      <section><h2>Cases</h2>${state.cases.map((row, index) => caseFields(state, row, index))}
        ${state.loaded.casesEditable && html`<button type="button" hx-post="/case/add" hx-include="#editor" hx-target="#workspace" hx-swap="outerHTML" hx-sync="#editor:queue last">Add case</button>`}
      </section>
      <section><h2>Run</h2><label>Trials per case<input type="number" name="trials" min="1" step="1" value="${field(state, 'trials', String(state.trials))}"></label>
        ${estimate(state)}
        ${controls(state)}
      </section>
    </form>
    ${grid(state)}${compare(state)}${save(state)}
  </div>`;
}

function estimate(state: PageState, outOfBand = false): Html {
  return html`<p id="estimate"${outOfBand && html` hx-swap-oob="outerHTML"`}>${state.policyCurrent && state.loaded ? html`Most model calls: ${state.selected.length * state.trials * (1 + state.loaded.policy.errorRetries)}, based on the saved config's policy. A config change can change the policy; scorers and judges can make additional calls.` : html`Most model calls: unknown; the saved policy could not be reloaded. Scorers and judges can make additional calls.`}</p>`;
}

function controls(state: PageState, outOfBand = false): Html {
  return html`<div id="controls"${outOfBand && html` hx-swap-oob="outerHTML"`}>
    <button type="button" hx-post="/run" hx-include="#editor" hx-target="#workspace" hx-swap="outerHTML" hx-sync="#editor:queue last"${disabled(state.busy !== undefined)}>Run</button>
    <button type="button" hx-post="/stop" hx-target="#workspace" hx-swap="outerHTML" hx-sync="this:drop"${disabled(state.busy === undefined)}>Stop</button>
    ${state.busy && html`<span>${state.busy === 'baseline' ? 'Running saved config' : state.busy}…</span>`}
  </div>`;
}

function status(state: PageState, outOfBand = false): Html {
  return html`<div id="status"${outOfBand && html` hx-swap-oob="outerHTML"`}>${state.error && html`<p role="alert">${state.error}</p>`}${state.error && !state.policyCurrent && state.busy === undefined && html`<button hx-post="/load" hx-target="#workspace" hx-swap="outerHTML">Retry load</button>`}</div>`;
}

function grid(state: PageState): Html {
  const trials = new Map<string, Extract<TrialkitEvent, { type: 'TrialCompleted' }>>();
  const outputs = new Map<string, unknown>();
  const columns = new Set<number>();
  for (const event of state.events) {
    if (event.type === 'TrialStarted' || event.type === 'TrialCompleted') columns.add(event.trial);
    if (event.type === 'TrialCompleted')
      trials.set(JSON.stringify([event.caseId, event.trial]), event);
    if (
      event.type === 'Attachment' &&
      event.name === 'run' &&
      typeof event.value === 'object' &&
      event.value !== null &&
      'output' in event.value
    ) {
      outputs.set(JSON.stringify([event.caseId, event.trial]), event.value.output);
    }
  }
  const numbers = [...columns].sort((a, b) => a - b);
  const hasUsage = state.events.some(
    (event) => event.type === 'TrialCompleted' && event.usage !== undefined,
  );
  return html`<section id="grid"${state.busy !== undefined && html` hx-get="/grid" hx-trigger="every 1s" hx-swap="outerHTML"`}>
    <h2>Trials</h2>
    ${state.events.length > 0 && !hasUsage && html`<p>No trial reported usage; the token budget is not enforced.</p>`}
    ${
      numbers.length === 0
        ? html`<p>No trials yet.</p>`
        : html`<div class="scroll"><table><thead><tr><th scope="col">Case</th>${numbers.map((number) => html`<th scope="col">Trial ${number}</th>`)}</tr></thead>
      <tbody>${state.runCases.map(
        ({ id }) =>
          html`<tr><th scope="row">${String(id ?? '')}</th>${numbers.map((number) => {
            const key = JSON.stringify([id, number]);
            const trial = trials.get(key);
            if (!trial) return html`<td>—</td>`;
            return html`<td><strong>${trial.outcome}</strong>${trial.error && html`<p>${trial.error.name}: ${trial.error.message}</p>`}
          ${trial.scores.map((score) => html`<p>${score.name}: ${score.value} (${score.pass ? 'pass' : 'fail'})${score.reason && html` — ${score.reason}`}</p>`)}
          ${outputs.has(key) && html`<pre>${json(outputs.get(key))}</pre>`}</td>`;
          })}</tr>`,
      )}</tbody></table></div>`
    }
    ${state.headId && html`<div id="report-link"><button hx-get="/report-link" hx-target="#report-link" hx-swap="innerHTML">Prepare trial detail</button></div>`}
  </section>`;
}

function rate(value: { rate: number } | null): string {
  return value === null ? '—' : `${(value.rate * 100).toFixed(1)}%`;
}

function compare(state: PageState, outOfBand = false): Html {
  const item = state.comparison;
  return html`<section id="compare"${outOfBand && html` hx-swap-oob="outerHTML"`}><h2>Compare with saved config</h2>
    ${state.needsBase && html`<p>No saved-config base run for this eval. The saved-config run uses the last run's selection and trial count. ${state.policyCurrent ? html`Most model calls: ${state.baselineCalls}, based on the saved config's policy` : html`Most model calls: unknown; the saved policy could not be reloaded`}; scorers and judges can make additional calls.</p><button hx-post="/run-saved" hx-target="#workspace" hx-swap="outerHTML"${disabled(state.busy !== undefined)}>Run saved config on this selection</button>`}
    ${
      item &&
      html`<p>Compared ${item.compared} of ${item.total} cases.</p>
      ${item.notComparable.length > 0 && html`<p>Edited cases are not comparable: ${item.notComparable.join(', ')}</p>`}
      ${item.verdict ? html`<p>${item.comparison.regressed ? 'Regression.' : 'No regression.'}</p>` : html`<p>No regression verdict for a partial or edited comparison.</p>`}
      ${item.comparison.evals.map(
        (
          entry,
        ) => html`<p>Case pass rate: ${rate(entry.rates.cases.base)} → ${rate(entry.rates.cases.head)}. Trial pass rate: ${rate(entry.rates.trials.base)} → ${rate(entry.rates.trials.head)}.</p>
        <ul>${entry.flips.map((flip) => html`<li>${flip.caseId}: ${flip.base.outcome} → ${flip.head.outcome}</li>`)}</ul>`,
      )}
    `
    }
  </section>`;
}

function save(state: PageState, outOfBand = false): Html {
  if (!state.loaded) return html`<section id="save"></section>`;
  const configDiff = jsonDiff(state.loaded.config, state.config);
  const caseDiff = jsonDiff(normalizeCases(state.loaded.cases), normalizeCases(state.cases));
  return html`<section id="save"${outOfBand && html` hx-swap-oob="outerHTML"`}><h2>Save candidate</h2>
    <h3>Config diff</h3><pre>${diffLines(configDiff)}</pre>
    ${state.loaded.casesEditable && html`<h3>Cases diff</h3><pre>${diffLines(caseDiff)}</pre>`}
    <button hx-post="/save" hx-include="#editor" hx-sync="#editor:queue last" hx-target="#workspace" hx-swap="outerHTML"${disabled(!state.canSave || state.busy !== undefined || state.form !== undefined)}>Save</button>
    ${!state.canSave && html`<p>Complete a run of the current draft before saving.</p>`}
  </section>`;
}

function diffLines(lines: readonly DiffLine[]): Html[] {
  const markers = { added: '+', removed: '-', same: ' ' };
  return lines.map(({ kind, text }) => html`${markers[kind]}${text}\n`);
}

/** Draft updates leave the editor and its queued buttons in place. */
export function draftUpdates(state: PageState): string {
  return html`${status(state, true)}${estimate(state, true)}${save(state, true)}`.text;
}

/** Polling keeps Stop mounted during work and updates the controls when it ends. */
export function gridUpdates(state: PageState): string {
  return html`${grid(state)}${state.busy === undefined && controls(state, true)}${status(state, true)}${estimate(state, true)}${compare(state, true)}${save(state, true)}`
    .text;
}
