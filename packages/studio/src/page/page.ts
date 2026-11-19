// The page: the HTML of the whole document and of each fragment that htmx swaps in. The areas of
// the page (docs/design.md, "The page") each have a module; this module puts them together.

import { type Html, html } from '@trialkit/core/internal';
import { bar, canRun, controls, status, summary } from './bar.js';
import { pageChanges, type SavedChanges } from './changes-view.js';
import { compare } from './comparison-view.js';
import { caseLabels, caseList, changeParts, editor, formVersion, resetButton } from './editor.js';
import { save } from './save.js';
import { type PageState, rowId, runActive } from './state.js';
import { parseStepsQuery, stepsPanel } from './trajectory.js';
import { caseAt, completedTrial, runNote, runSlices, trials } from './trials.js';

export { canRun } from './bar.js';
export type { PageState, PairView, RunView, SavedSide } from './state.js';

/**
 * The sentinel that asks `/grid` for an update every second while an action runs. Its address
 * holds the phase that the page shows, so that the answer can tell a change of phase.
 */
function poll(state: PageState, version = String(state.version)): Html | undefined {
  if (state.busy === undefined) return undefined;
  return html`<div id="poll" hx-get="/grid?busy=${state.busy}&amp;version=${version}" hx-trigger="every 1s" hx-swap="outerHTML"></div>`;
}

function workspace(state: PageState, changes: SavedChanges | undefined): Html {
  if (!state.loaded) {
    const loading = state.busy === 'load';
    return html`<div id="workspace"${loading && html` hx-get="/workspace" hx-trigger="every 1s" hx-swap="outerHTML"`}>
      <p>${state.error === undefined ? 'Loading studio…' : 'The studio file did not load.'}</p>
    </div>`;
  }
  return html`<div id="workspace" class="columns">
    <div class="left">${editor(state, changes)}</div>
    <div id="results" class="right">${trials(state)}${poll(state)}${compare(state)}${save(state)}</div>
  </div>`;
}

export function page(token: string, state: PageState): string {
  return html`<!doctype html><html lang="en"><head>
    <meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
    <meta name="htmx-config" content='{"allowEval":false,"allowScriptTags":false}'>
    <title>trialkit studio</title><link rel="stylesheet" href="/static/studio.css">
    <script src="/static/htmx.min.js" defer></script>
    <script src="/static/studio.js" defer></script>
  </head><body hx-headers="${JSON.stringify({ 'X-Studio-Token': token })}">
    <header class="top"><h1>trialkit studio</h1></header>
    ${bar(state)}
    <main>${workspace(state, pageChanges(state))}</main>
  </body></html>`.text;
}

/**
 * The answer to an action: the workspace, and the parts of the bar. The bar stays in the page, so
 * its parts arrive out of band. A button that must not replace the editor selects `#results` and
 * the Reset button (`RESULTS_SWAP`).
 */
export function workspaceUpdates(state: PageState): string {
  return html`${workspace(state, pageChanges(state))}${summary(state, true)}${controls(state, true)}${status(state, true)}`
    .text;
}

/**
 * The answer to a change in the form. It leaves the editor in place, and the Run buttons too unless
 * their state changed: `wasRunnable` is `canRun` before the change. A swap of a button between the
 * press and the release of a click would lose the click.
 */
export function draftUpdates(state: PageState, wasRunnable: boolean): string {
  const editable = state.loaded?.casesEditable === true;
  return html`${status(state, true)}${formVersion(state, true)}${summary(state, true)}${runNote(state, true)}${save(state, true)}${changeParts(state, pageChanges(state))}${
    editable && caseLabels(state)
  }${canRun(state) !== wasRunnable && controls(state, true)}`.text;
}

/**
 * The answer to a poll while an action runs. A run sends Trials again, and the other actions send
 * nothing but the next poll. A change of phase (`shown` is the phase that the page shows, from the
 * poll address) sends the status and the comparison once: a pair that reuses a saved run goes from
 * checking to running your changes, and the live region says so once, not every second. The poll
 * ends with the action: the last answer has no sentinel, and it carries the parts that the action
 * changed, among them what you changed from the saved values (a save or a load changes the saved
 * values). Polls leave the Run and Stop buttons alone, so that a click on Stop is never lost to a
 * swap.
 */
export function gridUpdates(
  state: PageState,
  shown?: string | null,
  version?: string | null,
  updateVersion = false,
): string {
  const idle = state.busy === undefined;
  const listed = state.loaded?.casesFromRun === true;
  const changes = idle ? pageChanges(state) : undefined;
  const phase = !idle && typeof shown === 'string' && shown !== state.busy;
  return html`${poll(state, version ?? String(state.version))}${updateVersion && formVersion(state, true)}${(idle || runActive(state)) && trials(state, true)}${
    phase && html`${status(state, true)}${compare(state, true)}`
  }${
    idle &&
    html`${controls(state, true)}${summary(state, true)}${status(state, true)}${compare(state, true)}${save(state, true)}${listed && caseList(state, changes, true)}${changeParts(state, changes)}${state.loaded && resetButton(state, true)}`
  }`.text;
}

/** The "All steps" panel for the trial that the query names, or `undefined` for no such step. */
export function trajectoryPanel(state: PageState, params: URLSearchParams): string | undefined {
  const query = parseStepsQuery(params);
  if (!query) return undefined;
  const { target, from } = query;
  const slice = runSlices(state).find(({ side }) => side === target.side);
  if (!slice || slice.view.events[0]?.runId !== target.runId) {
    return html`<p>This run is no longer shown; reopen the steps.</p>`.text;
  }
  const row = caseAt(state, target.caseIndex);
  const trial = row && completedTrial(slice.view.events, rowId(row), target.trial);
  if (!trial || trial.runId !== target.runId) return undefined;
  return trial.spans && stepsPanel(trial.spans, target, from);
}
