import { type Html, raw } from '@evalmany/core/internal';
import type { Flips, HistorySummary, SeriesRun, SeriesSummary } from '../model/types.js';
import type { TrialRecord, TrialRecordsByRun } from '../read/types.js';
import { html, htmlList } from './html-budget.js';
import { shortText } from './limits.js';
import { caseAnchor, clipped, unfinishedAnchor, unfinishedCases } from './run-cases.js';
import type { TraceBudget } from './trace.js';

const OVERVIEW_LIMIT = 5;
const LINK_LIMIT = 10;
const CASE_PRIORITY = { error: 0, interrupted: 1, fail: 2, regression: 3 };
const TRIAL_STATUS = { fail: 'trial fail', error: 'trial error', both: 'trial fail, trial error' };
type TrialIssue = keyof typeof TRIAL_STATUS;
type RunTrials = ReadonlyMap<string, readonly TrialRecord[]>;

class Links {
  readonly items: Html[] = [];
  count = 0;

  reserve(): boolean {
    return ++this.count <= OVERVIEW_LIMIT;
  }
}

class CaseLinks {
  readonly items: { rank: number; anchor: string; text: string }[] = [];
  count = 0;

  add(
    kind: keyof typeof CASE_PRIORITY,
    anchor: string,
    caseId: string,
    status: string,
    label: string,
  ): void {
    this.count++;
    const rank = CASE_PRIORITY[kind];
    let index = 0;
    for (const entry of this.items) {
      if (entry.rank > rank) break;
      index++;
    }
    if (index === LINK_LIMIT) return;
    if (this.items.length === LINK_LIMIT) this.items.pop();
    this.items.splice(index, 0, { rank, anchor, text: `${caseId} (${status}) · ${label}` });
  }
}

export function attention(
  { evals }: HistorySummary,
  anchors: ReadonlyMap<string, string>,
  trials: TrialRecordsByRun | undefined,
): Html {
  const overview = new Links();
  const cases = new CaseLinks();
  for (const [index, item] of evals.entries()) {
    if (!item.series.some((series) => series.runs.some(needsAttention))) continue;
    if (overview.reserve()) overview.items.push(link(`eval-${index}`, item.name));
    for (const series of item.series) {
      seriesLinks(item.name, series, anchors, trials, overview, cases);
    }
  }
  if (overview.count === 0) return raw('');
  const picks = cases.items.slice(0, LINK_LIMIT - overview.items.length);
  const more = overview.count + cases.count - overview.items.length - picks.length;
  return html`<nav class="attention" aria-labelledby="needs-attention">
<h2 id="needs-attention">Needs attention</h2>
<ul>${overview.items}${htmlList(picks, ({ anchor, text }) => link(anchor, text))}</ul>${more > 0 && html`<p class="muted">and ${more} more</p>`}
</nav>
`;
}

function problem(outcome: string | undefined): boolean {
  return outcome === 'fail' || outcome === 'error';
}

function needsAttention(run: SeriesRun): boolean {
  return (
    !run.completed ||
    run.ok === false ||
    run.errorClass !== undefined ||
    run.outcomes.fail > 0 ||
    run.outcomes.error > 0 ||
    run.checks.some(({ outcome }) => problem(outcome))
  );
}

function seriesLinks(
  name: string,
  series: SeriesSummary,
  anchors: ReadonlyMap<string, string>,
  trials: TrialRecordsByRun | undefined,
  overview: Links,
  cases: CaseLinks,
): void {
  for (let i = series.runs.length - 1; i >= 0; i--) {
    const run = series.runs[i] as SeriesRun;
    const anchor = anchors.get(run.runId);
    if (anchor === undefined) continue;
    const label = `${name} · run ${run.runId}`;
    runLinks(overview, label, run, anchor);
    const flips = series.flips?.latestRunId === run.runId ? series.flips : null;
    const evidence = run.completed ? undefined : trials?.get(run.runId);
    recordedCaseLinks(cases, label, run, anchor, flips, evidence);
    if (evidence?.size)
      unfinishedCaseLinks(cases, label, anchor, unfinishedCases(run.cases, evidence));
  }
}

function link(anchor: string, text: string): Html {
  return html`<li><a href="#${anchor}">${text}</a></li>`;
}

function runLinks(links: Links, label: string, run: SeriesRun, anchor: string): void {
  if (!run.completed && links.reserve()) links.items.push(link(anchor, `${label} (interrupted)`));
  for (const [index, check] of run.checks.entries()) {
    if (!(problem(check.outcome) && links.reserve())) continue;
    const reason = check.reason ? `: ${shortText(check.reason)}` : '';
    links.items.push(
      link(checkAnchor(anchor, index), `${check.name} (${check.outcome})${reason} · ${label}`),
    );
  }
}

function recordedCaseLinks(
  links: CaseLinks,
  label: string,
  run: SeriesRun,
  anchor: string,
  flips: Flips | null,
  trials: RunTrials | undefined,
): void {
  if (run.completed && run.outcomes.fail === 0 && run.outcomes.error === 0) return;
  const regressions = regressionIds(flips);
  for (const [index, { caseId, outcome }] of run.cases.entries()) {
    if (outcome === 'xfail') continue;
    const trial = trialIssue(trials?.get(caseId));
    const verdict = caseVerdict(outcome, regressions?.has(caseId));
    const status = caseStatus(verdict, trial);
    if (!status) continue;
    links.add(casePriority(verdict, trial), caseAnchor(anchor, index), caseId, status, label);
  }
}

function unfinishedCaseLinks(
  links: CaseLinks,
  label: string,
  anchor: string,
  entries: Iterable<[string, readonly TrialRecord[]]>,
): void {
  let index = 0;
  for (const [caseId, records] of entries) {
    const trial = trialIssue(records);
    if (trial)
      links.add(
        trial === 'fail' ? 'interrupted' : 'error',
        unfinishedAnchor(anchor, index),
        caseId,
        TRIAL_STATUS[trial],
        label,
      );
    index++;
  }
}

function regressionIds(flips: Flips | null): Set<string> | undefined {
  if (!flips) return;
  const ids = new Set<string>();
  for (const flip of flips.cases) {
    if (flip.previous.outcome === 'pass' && flip.latest.outcome === 'fail') ids.add(flip.caseId);
  }
  return ids;
}

function caseVerdict(outcome: string, regressed: boolean | undefined): string | undefined {
  if (outcome === 'fail' && regressed) return 'regression';
  return problem(outcome) ? outcome : undefined;
}

function caseStatus(verdict: string | undefined, trial: TrialIssue | undefined): string {
  const text = trial === undefined ? '' : TRIAL_STATUS[trial];
  return verdict && text ? `${verdict}, ${text}` : (verdict ?? text);
}

function casePriority(
  verdict: string | undefined,
  trial: TrialIssue | undefined,
): keyof typeof CASE_PRIORITY {
  if (verdict === 'error' || trial === 'error' || trial === 'both') return 'error';
  return verdict === 'regression' ? 'regression' : 'fail';
}

function trialIssue(records: readonly TrialRecord[] | undefined): TrialIssue | undefined {
  if (!records) return;
  let fail = false;
  let error = false;
  for (const { outcome } of records) {
    fail ||= outcome === 'fail';
    error ||= outcome === 'error';
    if (fail && error) return 'both';
  }
  if (fail) return 'fail';
  return error ? 'error' : undefined;
}

function checkAnchor(runAnchor: string, index: number): string {
  return `${runAnchor}-check-${index}`;
}

export function checkList(run: SeriesRun, anchor: string, budget: TraceBudget): Html {
  const rows = htmlList(run.checks, ({ name, outcome, reason }, index) =>
    problem(outcome)
      ? html`<li class="check" id="${checkAnchor(anchor, index)}"><code>${name}</code> <span class="o-${outcome}">${outcome}</span>${reason !== undefined && clipped(reason, budget)}</li>`
      : raw(''),
  );
  return rows.text === ''
    ? rows
    : html`<h3>Failed or errored set checks</h3>
<ul>${rows}</ul>
`;
}
