// The compare area: your changes against the saved config. It says only what the two runs support
// (docs/design.md, "Comparing with the saved config").

import { type Html, html } from '@evalmany/core/internal';
import type { EvalComparison, GateRule, RateEstimate } from 'evalmany';
import type { StudioComparison } from '../comparison-result.js';
import { clip, oob, splitMessage } from './html.js';
import { discovering, type PageState, type SavedSide } from './state.js';

type Failure = NonNullable<EvalComparison['failure']>;

function caseIds(ids: readonly string[]): string {
  return ids.map((id) => clip(id, 200)).join(', ');
}

function rate(value: RateEstimate | null): string {
  return value === null ? '—' : `${(value.rate * 100).toFixed(1)}%`;
}

function reasons(failure: Failure): string[] {
  const list: string[] = [];
  if (failure.cases.length > 0)
    list.push(`gated cases changed from pass to fail: ${caseIds(failure.cases)}`);
  if (failure.errored.length > 0) list.push(`cases ended in error: ${caseIds(failure.errored)}`);
  if (failure.removed?.length) list.push(`gated cases have no result: ${caseIds(failure.removed)}`);
  if (failure.partial)
    list.push(`only ${failure.partial.ran} of ${failure.partial.size} cases have a result`);
  if (failure.checks.length > 0)
    list.push(`set checks changed to fail: ${caseIds(failure.checks)}`);
  if (failure.missingChecks?.length)
    list.push(`set checks lost their verdict: ${caseIds(failure.missingChecks)}`);
  if (failure.trialPassRate) list.push('the trial pass rate fell, with its 95% interval below 0');
  if (failure.stoppedEarly) list.push('the run stopped early');
  if (failure.coverage)
    list.push(
      `baseline coverage ${failure.coverage.ratio * 100}% is below ${failure.coverage.minimum * 100}%`,
    );
  if (failure.cost)
    list.push(
      failure.cost.actual === null
        ? 'head cost is unknown'
        : `head cost ${failure.cost.actual} USD exceeds ${failure.cost.limit} USD`,
    );
  return list;
}

function whyNoVerdict(item: StudioComparison): string {
  return item.compared < item.total
    ? `only ${item.compared} of ${item.total} cases were compared`
    : 'the cases differ from the saved cases';
}

function verdict(item: StudioComparison, entry: EvalComparison | undefined): Html {
  if (!item.verdict) return html`<p>No gate verdict: ${whyNoVerdict(item)}.</p>`;
  if (!item.comparison.failed) return html`<p>Gate passed.</p>`;
  const categories = item.comparison.failureCategories.map((category) => {
    if (category === 'quality-regression') return 'quality regression';
    return category.startsWith('errors-') ? `errors (${category.slice(7)})` : category;
  });
  const why = entry?.failure ? reasons(entry.failure) : [];
  const errors =
    entry?.errors.map(
      (error) => `${error.kind} ${error.name}: ${error.errorClass}: ${error.message}`,
    ) ?? [];
  return html`<p>Gate failed: ${categories.join(', ')}.</p><ul class="reasons">${[...why, ...errors].map((reason) => html`<li>${reason}</li>`)}</ul>`;
}

function gateText(gate: GateRule): string {
  if (gate.flips === 'all') return 'Any case that goes from pass to fail fails the gate.';
  if (gate.flips === 'none') return 'No flip of a case fails the gate.';
  return `Only a case tagged ${gate.flips.join(' or ')} fails the gate when it goes from pass to fail.`;
}

/** The cases whose outcome changed, regressions first. A flip that the gate ignores says so. */
function flipList(item: StudioComparison, entry: EvalComparison | undefined): Html | undefined {
  if (!entry || entry.flips.length === 0) return undefined;
  const ungated = entry.flips.some((flip) => flip.kind === 'flipped');
  return html`<ul class="flips">${entry.flips.map(
    (flip) =>
      html`<li class="flip ${flip.kind}">${clip(flip.caseId, 200)}: ${flip.base.outcome} → ${flip.head.outcome} <span class="kind">${flip.kind}</span></li>`,
  )}</ul>${ungated && html`<p class="muted">${gateText(item.comparison.gate)}</p>`}`;
}

function rates(entry: EvalComparison | undefined): Html | undefined {
  if (!entry) return undefined;
  const { cases, trials } = entry.rates;
  return html`<p>Case pass rate: ${rate(cases.base)} → ${rate(cases.head)}. Trial pass rate: ${rate(trials.base)} → ${rate(trials.head)}.</p>`;
}

function comparisonBody(item: StudioComparison): Html {
  const entry = item.comparison.evals[0];
  return html`${verdict(item, entry)}${flipList(item, entry)}<p>Compared ${item.compared} of ${item.total} cases.</p>${rates(entry)}`;
}

/** `2026-03-04 10:15` in the time zone of the server. A text that is not a time shows as it is. */
function localTime(time: string): string {
  const date = new Date(time);
  if (Number.isNaN(date.getTime())) return clip(time, 100);
  const two = (number: number) => String(number).padStart(2, '0');
  const day = `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
  return `${day} ${two(date.getHours())}:${two(date.getMinutes())}`;
}

/** Where the run of the saved config came from. It is absent until that run is found or completed. */
function savedLine(side: SavedSide | undefined): Html | undefined {
  if (!side) return undefined;
  const where = side.reused ? html`reused the run from ${localTime(side.time)}` : 'ran now';
  return html`<p class="saved-side">Saved config: ${where}</p>`;
}

function pairBody(comparison: NonNullable<PageState['pair']>['comparison']): Html {
  if (comparison === undefined) return html`<p>The comparison appears when the runs end.</p>`;
  if ('refused' in comparison) {
    const { first, rest } = splitMessage(comparison.refused);
    return html`<p>No comparison: ${first}</p>${rest}`;
  }
  return comparisonBody(comparison);
}

/** What the area says when no comparison ran: before any run, or after a run without comparing. */
function noComparison(state: PageState): Html {
  if (state.singleRunRequested) {
    return html`<p>No comparison was asked for. Use Run and compare to compare your changes with the saved config.</p>`;
  }
  return discovering(state)
    ? html`<p>Run and compare needs cases to select. Run without comparing first; it lists the cases.</p>`
    : html`<p>Run and compare runs your changes on the selected cases and compares them with the saved config.</p>`;
}

/** The Compare section for the comparison that Trials shows, or the words that say there is none. */
export function compare(state: PageState, outOfBand = false): Html {
  const { pair } = state;
  return html`<section id="compare"${oob(outOfBand)}><h2>Your changes vs saved</h2>
    ${pair ? [savedLine(pair.savedSide), pairBody(pair.comparison)] : noComparison(state)}
  </section>`;
}
