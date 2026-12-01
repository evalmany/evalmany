// The Trials area: each case with the outcome, scores, output and trajectory of its trials, for one
// run or for the two runs of a pair side by side.

import type { TrialCompleted, TrialkitEvent } from '@trialkit/core';
import { type Html, html } from '@trialkit/core/internal';
import type { CaseFlip } from 'trialkit';
import type { JsonObject } from '../protocol.js';
import { clip, excerpt, oob } from './html.js';
import { type PageState, type RunView, rowId } from './state.js';
import { type RunSide, trajectoryCell } from './trajectory.js';

const OUTPUT_BYTES = 2000;
const REASON_BYTES = 300;
const ERROR_BYTES = 400;
const CASE_ID_BYTES = 200;

/** A run that Trials shows. `heading` names a side of a pair. */
export interface RunSlice {
  side: RunSide;
  heading?: string;
  view: RunView;
  /** True while this run runs or waits for the other run to end: a case without trials is not done. */
  waiting: boolean;
}

/** What the events say about one trial. */
interface TrialEntry {
  completed?: TrialCompleted;
  /** The output that the `run` attachment recorded. */
  output?: { value: unknown };
  ended?: { outcome: 'skip' | 'ended'; reason?: string };
}

type RunTrials = Map<string, Map<number, TrialEntry>>;

/** The one run of the page, or the run of the saved config and the run of your changes. */
export function runSlices(state: PageState): RunSlice[] {
  const { pair, busy } = state;
  if (pair) {
    return [
      { side: 'saved', heading: 'Saved config', view: pair.saved, waiting: busy === 'pair-saved' },
      {
        side: 'draft',
        heading: 'Your changes',
        view: pair.draft,
        waiting: busy === 'pair-saved' || busy === 'pair-draft',
      },
    ];
  }
  const view = { cases: state.runCases, events: state.events, runId: state.headId };
  return [{ side: 'single', view, waiting: busy === 'run' }];
}

/** The completed trial that the events of a run record, if any. */
export function completedTrial(
  events: readonly TrialkitEvent[],
  caseId: string,
  trial: number,
): TrialCompleted | undefined {
  return events.find(
    (event): event is TrialCompleted =>
      event.type === 'TrialCompleted' && event.caseId === caseId && event.trial === trial,
  );
}

function entryOf(run: RunTrials, { caseId, trial }: { caseId: string; trial: number }): TrialEntry {
  const byNumber = run.get(caseId) ?? new Map<number, TrialEntry>();
  run.set(caseId, byNumber);
  const entry = byNumber.get(trial) ?? {};
  byNumber.set(trial, entry);
  return entry;
}

function runOutput(value: unknown): { value: unknown } | undefined {
  return typeof value === 'object' && value !== null && 'output' in value
    ? { value: value.output }
    : undefined;
}

function endPending(
  entries: Map<number, TrialEntry> | undefined,
  ended: NonNullable<TrialEntry['ended']>,
): void {
  if (!entries) return;
  for (const entry of entries.values()) {
    if (!(entry.completed || entry.ended)) entry.ended = ended;
  }
}

function indexTrialEvent(run: RunTrials, event: TrialkitEvent): void {
  if (event.type === 'TrialStarted') entryOf(run, event);
  if (event.type === 'TrialCompleted') entryOf(run, event).completed = event;
  if (event.type === 'AttachmentAdded' && event.name === 'run') {
    const output = runOutput(event.value);
    if (output) entryOf(run, event).output = output;
  }
  if (event.type === 'CaseCompleted') {
    endPending(run.get(event.caseId), {
      outcome: event.outcome === 'skip' ? 'skip' : 'ended',
      ...(event.reason !== undefined && { reason: event.reason }),
    });
  }
  if (event.type === 'RunCompleted') {
    for (const entries of run.values()) endPending(entries, { outcome: 'ended' });
  }
}

function indexTrials(events: readonly TrialkitEvent[]): RunTrials {
  const run: RunTrials = new Map();
  for (const event of events) indexTrialEvent(run, event);
  return run;
}

/** The rows that ran, then any case that has trials but no row (a run that listed its own cases). */
function displayedCases(slices: readonly RunSlice[], runs: readonly RunTrials[]): JsonObject[] {
  const rows = slices.find(({ view }) => view.cases.length > 0)?.view.cases ?? [];
  const known = new Set(rows.map(rowId));
  const extra = new Set(runs.flatMap((run) => [...run.keys()]).filter((id) => !known.has(id)));
  return [...rows, ...[...extra].map((id) => ({ id }))];
}

/** The case at the position used by a trajectory link in the current run view. */
export function caseAt(state: PageState, index: number): JsonObject | undefined {
  const slices = runSlices(state);
  const runs = slices.map(({ view }) => indexTrials(view.events));
  return displayedCases(slices, runs)[index];
}

function outputText(value: unknown): string {
  return typeof value === 'string' ? value : (JSON.stringify(value, null, 2) ?? '');
}

function scoreItem(score: TrialCompleted['scores'][number]): Html {
  const result = score.pass ? 'pass' : 'fail';
  return html`<li class="score ${result}"><strong>${score.name}</strong> ${Math.round(score.value * 1000) / 1000} ${result}${
    score.reason && html` — ${clip(score.reason, REASON_BYTES)}`
  }</li>`;
}

/**
 * A finished trial. Its id names the run, the case's place in the run and the trial, so it never
 * meets a block of another run; htmx keeps a block with this id, and its open `<details>`, when a
 * poll sends the block again.
 */
function trialBlock(
  event: TrialCompleted,
  caseIndex: number,
  runSide: RunSide,
  output: TrialEntry['output'],
): Html {
  const id = `trial-${event.runId.replace(/[^\w-]/g, '_')}-${caseIndex}-${event.trial}`;
  const target = { side: runSide, runId: event.runId, caseIndex, trial: event.trial };
  return html`<div class="trial ${event.outcome}" id="${id}" hx-preserve>
    <p class="head"><strong>${event.outcome}</strong> <span class="muted">trial ${event.trial}</span></p>
    ${event.error && html`<p class="error">${clip(`${event.error.name}: ${event.error.message}`, ERROR_BYTES)}</p>`}
    ${event.scores.length > 0 && html`<ul class="scores">${event.scores.map(scoreItem)}</ul>`}
    ${output && html`<details><summary>Output</summary><pre class="clip">${clip(outputText(output.value), OUTPUT_BYTES)}</pre></details>`}
    ${trajectoryCell(event.spans, target)}
  </div>`;
}

function pendingBlock(trial: number, entry: TrialEntry, waiting: boolean): Html {
  const outcome = entry.ended?.outcome ?? (waiting ? 'running' : 'ended');
  return html`<div class="trial ${outcome}"><p class="head"><strong>${outcome}</strong> <span class="muted">${outcome === 'running' ? 'trial' : 'attempt'} ${trial}</span></p>
    ${entry.ended?.reason && html`<p>${clip(entry.ended.reason, REASON_BYTES)}</p>`}</div>`;
}

/** The trials of one case in one run, in trial order. */
function sideCell(
  slice: RunSlice,
  caseIndex: number,
  byNumber: Map<number, TrialEntry> | undefined,
): Html {
  const blocks = [...(byNumber?.keys() ?? [])]
    .sort((a, b) => a - b)
    .map((number) => {
      const entry = byNumber?.get(number) ?? {};
      const { completed, output }: TrialEntry = entry;
      return completed
        ? trialBlock(completed, caseIndex, slice.side, output)
        : pendingBlock(number, entry, slice.waiting);
    });
  return html`<div class="side">${slice.heading && html`<h4>${slice.heading}</h4>`}${
    blocks.length > 0 ? blocks : html`<p class="muted">${slice.waiting ? 'Waiting' : '—'}</p>`
  }</div>`;
}

/** The case flips between the two runs of a pair, by case id. */
function pairFlips(state: PageState): Map<string, CaseFlip> {
  const comparison = state.pair?.comparison;
  const entry =
    comparison && !('refused' in comparison) ? comparison.comparison.evals[0] : undefined;
  return new Map((entry?.flips ?? []).map((flip) => [flip.caseId, flip]));
}

function caseCard(
  row: JsonObject,
  index: number,
  slices: readonly RunSlice[],
  runs: readonly RunTrials[],
  flip: CaseFlip | undefined,
): Html {
  const id = rowId(row);
  const { input } = row;
  const cells = slices.map((slice, number) => sideCell(slice, index, runs[number]?.get(id)));
  return html`<li class="case-card">
    <h3>${clip(id, CASE_ID_BYTES)} <span class="excerpt">${excerpt(input)}</span>${
      flip &&
      html` <span class="flip ${flip.kind}">${flip.base.outcome} → ${flip.head.outcome} · ${flip.kind}</span>`
    }</h3>
    <div class="sides">${cells}</div>
  </li>`;
}

/** The note that you changed the config or the cases after the run that Trials shows. */
export function runNote(state: PageState, outOfBand = false): Html {
  const shown = state.pair !== undefined || state.events.length > 0;
  return html`<div id="run-note"${oob(outOfBand)}>${
    shown &&
    state.runStale &&
    html`<p class="note">Last run — you changed the config or the cases after it.</p>`
  }</div>`;
}

function usageNote(slices: readonly RunSlice[]): Html | undefined {
  const finished = slices
    .flatMap(({ view }) => view.events)
    .filter((event): event is TrialCompleted => event.type === 'TrialCompleted');
  if (finished.length === 0 || finished.some(({ usage }) => usage !== undefined)) return undefined;
  return html`<p class="muted">No trial reported usage; the token budget is not enforced.</p>`;
}

const SIDE_NAMES: Record<Exclude<RunSide, 'single'>, string> = {
  saved: 'saved config',
  draft: 'your changes',
};

function reportButton({ side, view }: RunSlice): Html | undefined {
  if (view.runId === undefined) return undefined;
  const single = side === 'single';
  const id = single ? 'report-link' : `report-link-${side}`;
  const path = single ? '/report-link' : `/report-link?side=${side}`;
  const label = single ? 'Prepare trial detail' : `Prepare trial detail (${SIDE_NAMES[side]})`;
  return html`<div id="${id}"><button type="button" hx-get="${path}" hx-target="#${id}" hx-swap="innerHTML">${label}</button></div>`;
}

/** The Trials section. While a run is active, each poll sends it again out of band (`gridUpdates`). */
export function trials(state: PageState, outOfBand = false): Html {
  const slices = runSlices(state);
  const runs = slices.map(({ view }) => indexTrials(view.events));
  const flips = pairFlips(state);
  return html`<section id="grid"${oob(outOfBand)}>
    <h2>Trials</h2>
    <p class="muted">A config change can change the policy. Scorers and judges can make additional calls.</p>
    ${runNote(state)}
    ${usageNote(slices)}
    ${
      runs.some((run) => run.size > 0)
        ? html`<ol class="case-cards">${displayedCases(slices, runs).map((row, index) => caseCard(row, index, slices, runs, flips.get(rowId(row))))}</ol>`
        : html`<p>No trials yet.</p>`
    }
    ${slices.map(reportButton)}
  </section>`;
}
