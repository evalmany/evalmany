// The sticky action bar: what a run costs, the Run buttons, Stop and the one status line.

import { type Html, html } from '@evalmany/core/internal';
import { flag, oob, RESULTS_SWAP, splitMessage } from './html.js';
import { discovering, type PageState } from './state.js';

const BUSY_TEXT = {
  load: 'Loading the studio…',
  run: 'Running your changes…',
  'pair-saved': 'Running the saved config (1 of 2)…',
  'pair-draft': 'Running your changes (2 of 2)…',
  save: 'Saving…',
} satisfies Record<NonNullable<PageState['busy']>, string>;

/** What the status line says while an action runs. A comparison that reuses a saved-config run has one run. */
function busyText(state: PageState, busy: NonNullable<PageState['busy']>): string {
  return busy === 'pair-draft' && state.pair?.savedSide?.reused ? BUSY_TEXT.run : BUSY_TEXT[busy];
}

/** Whether the Run buttons work: a valid form, nothing running, and a case to run. */
export function canRun(state: PageState): boolean {
  if (!state.loaded || state.busy !== undefined || state.form !== undefined) return false;
  return state.selected.length > 0 || discovering(state);
}

function attempts(state: PageState): Html | undefined {
  if (state.selected.length === 0 && !discovering(state)) return undefined;
  const policy = state.loaded?.policy;
  if (!state.policyCurrent) {
    return html`Trial attempts: unknown; the saved policy could not be reloaded.`;
  }
  if (!policy || state.policyFromRun)
    return html`Trial attempts: unknown until the run resolves its policy.`;
  const bound = state.selected.length * (state.trials + policy.errorRetries);
  if (!Number.isSafeInteger(bound))
    return html`Trial attempts: unknown; the saved estimate is too large.`;
  return html`At most ${bound} trial ${bound === 1 ? 'attempt' : 'attempts'} if run with the loaded saved settings. Draft attempts are unknown until the draft policy is resolved. Provider calls can differ.`;
}

function summaryText(state: PageState): Html | undefined {
  if (!state.loaded) return undefined;
  const { selected, cases, trials } = state;
  const chosen = discovering(state)
    ? 'The first run lists the cases'
    : `${selected.length} of ${cases.length} cases selected`;
  const advice = selected.length === 0 && !discovering(state) ? ' Select a case to run.' : '';
  return html`${chosen}, ${trials} ${trials === 1 ? 'trial' : 'trials'} per case.${advice} ${attempts(state)}`;
}

/** The cases, the trial count and the bound on trial attempts. */
export function summary(state: PageState, outOfBand = false): Html {
  return html`<p id="summary"${oob(outOfBand)}>${summaryText(state)}</p>`;
}

/**
 * Run and compare, Run without comparing and Stop. Polling leaves the buttons alone while an
 * action runs, so a click on Stop is never lost to a swap; a change in the form swaps them only
 * when `canRun` changed. Comparing needs a selected row, while a first run of a test file runs
 * with none (`canRun`).
 */
export function controls(state: PageState, outOfBand = false): Html {
  const runnable = canRun(state);
  const post = (path: string, label: string, enabled: boolean, className?: string) =>
    html`<button type="button"${className && html` class="${className}"`} hx-post="${path}" hx-include="#editor"${RESULTS_SWAP} hx-sync="#editor:queue last"${flag('disabled', !enabled)}>${label}</button>`;
  return html`<div id="controls"${oob(outOfBand)}>
    ${post('/run-pair', 'Run and compare', runnable && state.selected.length > 0, 'primary')}
    ${post('/run', 'Run without comparing', runnable)}
    <button type="button" hx-post="/stop" hx-swap="none" hx-sync="this:drop"${flag('disabled', state.busy === undefined)}>Stop</button>
  </div>`;
}

/** The button that loads the studio file again: the whole page before a first load, else Results. */
function retry(state: PageState): Html | undefined {
  if (state.busy !== undefined || (state.loaded && state.policyCurrent)) return undefined;
  return state.loaded
    ? html`<button type="button" hx-post="/load"${RESULTS_SWAP}>Retry load</button>`
    : html`<button type="button" hx-post="/load" hx-target="#workspace" hx-swap="outerHTML">Retry load</button>`;
}

/** The first line of an error, and the rest behind a disclosure. */
function problem(state: PageState, message: string): Html {
  const { first, rest } = splitMessage(message);
  return html`<p class="error">${first}</p>${rest}${retry(state)}`;
}

function statusText(state: PageState): Html | undefined {
  if (state.error !== undefined) return problem(state, state.error);
  if (state.busy !== undefined) return html`<p>${busyText(state, state.busy)}</p>`;
  if (state.notice !== undefined) return html`<p class="notice">${state.notice}</p>`;
  return undefined;
}

/**
 * The one live region of the page. It stays in the page, and an update swaps its content: a screen
 * reader announces a change of content, and it may miss a region that arrives with its content.
 */
export function status(state: PageState, outOfBand = false): Html {
  const attributes = outOfBand ? oob(true, 'innerHTML') : html` role="status" aria-live="polite"`;
  return html`<div id="status"${attributes}>${statusText(state)}</div>`;
}

/** The bar that stays at the top of the window. */
export function bar(state: PageState): Html {
  return html`<div class="bar">${summary(state)}${controls(state)}${status(state)}</div>`;
}
