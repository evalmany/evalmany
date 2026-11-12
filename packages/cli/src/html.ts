import { type ChartSeries, histogram, maxShare, seriesKey, trendChart } from './charts.js';
import {
  breakTexts,
  caseText,
  changeTexts,
  commitText,
  intervalText,
  labelChangeText,
  overviewText,
  percent,
  plural,
  timeText,
} from './format.js';
import { type Html, html, raw } from './markup.js';
import { seriesEarlyStopWarning } from './rates.js';
import { CASES_STYLE, caseList } from './run-cases.js';
import { configDetails } from './run-config.js';
import { TRACE_STYLE, type TraceBudget, traceBudget } from './trace.js';
import type {
  EvalSummary,
  HistorySummary,
  RateEstimate,
  SeriesRun,
  SeriesSummary,
  Trials,
} from './types.js';
import { metricText, seriesUsageText, usageText } from './usage.js';
import { compareNames, label } from './util.js';

const CONSISTENCY_TICKS = ['0%', '≤25%', '≤50%', '≤75%', '<100%', '100%'];
const SCORE_TICKS = ['0', '.1', '.2', '.3', '.4', '.5', '.6', '.7', '.8', '.9', '1'];
const OUTCOMES = ['pass', 'fail', 'error', 'skip', 'xfail', 'xpass'] as const;
/** Up to this many runs, the list of runs is open when the page loads. */
const OPEN_RUN_LIST = 30;

/** The anchor of the page of each run. */
type Anchors = ReadonlyMap<SeriesRun, string>;

/**
 * One self-contained HTML page: inline CSS and SVG, no script. Light and dark color schemes
 * follow the system setting. Every text from the history is escaped. With `trials`, each run has
 * a page in the same file, which the start time of the run links to: its cases with their trials.
 * A page shows when its link targets it (CSS `:target`), so the file needs no script and no other file.
 */
export function renderHtml(summary: HistorySummary, trials?: Trials): string {
  // A series has the same color in each eval.
  const names = [
    ...new Set(summary.evals.flatMap((e) => e.series.map((series) => series.name))),
  ].sort(compareNames);
  const colors = new Map(names.map((name, index) => [name, index]));
  const evals = summary.evals.map((evalSummary) => ({
    evalSummary,
    items: evalSummary.series.map((series) => ({
      series,
      colorIndex: colors.get(series.name) ?? 0,
    })),
  }));
  const anchors = pageAnchors(summary, trials);
  const budget = traceBudget();
  const page = html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>trialkit report</title>
<style>${raw(STYLE)}${raw(CASES_STYLE)}${raw(TRACE_STYLE)}</style>
</head>
<body>
<main>
<div class="report">
<header>
<h1>trialkit report</h1>
${overviewText(summary).map((sentence) => html`<p class="muted">${sentence}</p>`)}
${
  summary.evals.length > 1 &&
  html`<nav><ul>${summary.evals.map((e, index) => html`<li><a href="#eval-${index}">${e.name}</a></li>`)}</ul></nav>`
}
</header>
${summary.evals.length === 0 && html`<p>No runs to report.</p>`}
${evals.map(({ evalSummary, items }, index) => evalSection(evalSummary, index, items, summary.mark, anchors))}
</div>
${trials && evals.map(({ evalSummary, items }, index) => runPages(index, evalSummary.name, items, anchors, trials, budget))}
${(budget.omittedSpans > 0 || budget.omittedLogs > 0) && html`<p>${budget.omittedSpans} span(s) and ${budget.omittedLogs} log(s) omitted; see source JSONL.</p>`}
</main>
</body>
</html>
`;
  if (new TextEncoder().encode(page.text).byteLength > 10 * 1024 * 1024) {
    return '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>trialkit report</title></head><body><h1>trialkit report</h1><p>Report exceeds 10 MiB and was omitted; use --last or --eval and see source JSONL.</p></body></html>\n';
  }
  return page.text;
}

/**
 * The anchors of the pages, `run-0`, `run-1` and so on, in the order of the page. A run has a page
 * when `trials` has its trials.
 */
function pageAnchors(summary: HistorySummary, trials: Trials | undefined): Anchors {
  const runs = summary.evals
    .flatMap((e) => e.series.flatMap((series) => series.runs))
    .filter((run) => trials?.has(run.runId));
  return new Map(runs.map((run, index) => [run, `run-${index}`]));
}

function evalSection(
  evalSummary: EvalSummary,
  index: number,
  items: ChartSeries[],
  mark: readonly string[],
  anchors: Anchors,
): Html {
  return html`<section id="eval-${index}">
<h2>${evalSummary.name}</h2>
${datasets(items)}
<h3>Trial pass rate over time</h3>
${items.map(({ series }) => {
  const warning = seriesEarlyStopWarning(series.runs);
  return warning ? html`<p class="flag">${series.name}: ${warning}</p>` : '';
})}
<figure>
${trendChart(items, `Trial pass rate over time, eval ${evalSummary.name}`)}
<ul class="legend">${items.map(
    ({ series, colorIndex }) =>
      html`<li>${seriesLabel(series, colorIndex)} <span class="muted">(${plural(completedRuns(series).length, 'run')})</span></li>`,
  )}</ul>
<figcaption class="muted">X: start time of the run (UTC). Y: passed / (passed + failed) trials of the run. Whisker: 95% Wilson interval. Hollow diamond, dashed line and a break in the line: the dataset or the trial policy differs from the previous run of the series, so the rates do not compare.${mark.length > 0 && ` Dotted line with a value: the run where ${mark.join(' or ')} changed to that value.`}</figcaption>
</figure>
<h3>Latest completed run per series</h3>
${anchors.size > 0 && html`<p class="muted">Select the start time of a run to see its cases and trials.</p>`}
${latestTable(items, mark, anchors)}
${runList(items, mark, anchors)}
<h3>Usage and metric means</h3>
${items.map(
  ({ series }) => html`<section>
<h4>${series.name}</h4>
<p>Series total of completed runs: ${seriesUsageText(series.runs)}</p>
<p>Metric means: ${metricText(completedRuns(series))}</p>
<ul>${series.runs.map((run) => html`<li>Run <code>${run.runId}</code>: ${usageText(run)}</li>`)}</ul>
</section>`,
)}
<h3>Case consistency</h3>
<p class="muted">Per case, the trial pass rate over the completed runs in the window. At 0% and 100%, the task gives the same result each time; the bins between hold the cases where it is not consistent.</p>
${consistencyPanels(items)}
<h3>Score distributions</h3>
<p class="muted">Per scorer, the score values of all trials of the completed runs in the window, in 10 bins from 0 to 1.</p>
${scorePanels(items)}
<h3>Flips</h3>
${flipsTable(items)}
${incompleteTable(items, anchors)}
</section>`;
}

/** A page for each run of the eval that has one: where it came from, and its cases with their trials. */
function runPages(
  evalIndex: number,
  evalName: string,
  items: readonly ChartSeries[],
  anchors: Anchors,
  trials: Trials,
  budget: TraceBudget,
): Html {
  return html`${items.flatMap((item) =>
    item.series.runs.map((run) => {
      const anchor = anchors.get(run);
      return (
        anchor !== undefined &&
        html`<section class="run-page" id="${anchor}">
<p><a href="#eval-${evalIndex}">← Back to the report</a></p>
${runHeader(evalName, item, run, budget)}
<h3>Cases</h3>
${caseList(run.cases, trials.get(run.runId), budget)}
</section>`
      );
    }),
  )}`;
}

/** What the page says about the run: eval, series, start, id, outcomes, flags, labels and config. */
function runHeader(
  evalName: string,
  { series, colorIndex }: ChartSeries,
  run: SeriesRun,
  budget: TraceBudget,
): Html {
  const labels = Object.entries(run.labels);
  const flags = notes(run);
  return html`<h2>${evalName}</h2>
<p>${seriesLabel(series, colorIndex)}</p>
<p class="muted">Started ${timeText(run.time)} UTC · run <code>${run.runId}</code></p>
<p class="muted">Source JSONL: <code>${run.file}</code></p>
<p>${outcomes(run)}</p>
${flags.text !== '' && html`<p>${flags}</p>`}
<p class="muted">${labels.length === 0 ? 'No labels.' : html`Labels: ${labels.map(([name, value], i) => html`${i > 0 && ' '}<code>${name}=${value}</code>`)}`}</p>
${configDetails(run, budget)}`;
}

/** The series' line key and name, kept on one line. */
function seriesLabel(series: SeriesSummary, colorIndex: number): Html {
  return html`<span class="series">${seriesKey(colorIndex)}<span>${series.name}</span></span>`;
}

function completedRuns(series: SeriesSummary): SeriesRun[] {
  return series.runs.filter((run) => run.completed);
}

/** The datasets of the runs in the window: id, hash and size. */
function datasets(items: readonly ChartSeries[]): Html {
  const found = new Map<string, SeriesRun['dataset']>();
  for (const { series } of items) {
    for (const { dataset } of series.runs) found.set(`${dataset.id} ${dataset.hash}`, dataset);
  }
  const list = [...found.values()].map(
    ({ id, hash, size }) =>
      html`<code title="${hash}">${id} ${hash.replace(/^sha256:/, '').slice(0, 8)}</code> (${plural(size, 'case')})`,
  );
  return html`<p class="muted">${list.length === 1 ? 'Dataset' : 'Datasets'}: ${list.map((item, i) => html`${i > 0 && ', '}${item}`)}.</p>`;
}

function latestTable(
  items: readonly ChartSeries[],
  mark: readonly string[],
  anchors: Anchors,
): Html {
  const rows = items.map(({ series, colorIndex }) => {
    const name = seriesLabel(series, colorIndex);
    const run = series.runs.findLast((r) => r.completed);
    if (!run) {
      return html`<tr><td>${name}</td><td colspan="${8 + mark.length}" class="muted">No completed run in the window.</td></tr>`;
    }
    // The changes go under the series name, the widest cell of the row.
    return html`<tr><td>${name}${changeTexts(run).length > 0 && html`<br>${notes(run)}`}</td>${labelCells(run, mark)}
<td>${timeCell(run, anchors.get(run))}</td>
<td>${outcomes(run)}</td>
<td class="num">${rateCell(run.casePassRate, 'cases')}</td>
<td class="num">${rateCell(run.trialPassRate, 'trials')}</td>
<td class="num">${run.errors}</td>
<td class="num">${run.tokens ? `${count(run.tokens.input)} / ${count(run.tokens.output)}` : '–'}</td>
<td class="num">${duration(run.meanTrialMs)}</td>
<td>${commitCell(run)}</td>
</tr>`;
  });
  return html`<div class="scroll"><table>
<thead><tr><th>Series</th>${mark.map((name) => html`<th>${name}</th>`)}<th>Started (UTC)</th><th>Cases</th><th class="num">Case pass rate (95% CI)</th><th class="num">Trial pass rate (95% CI)</th><th class="num">Error trials</th><th class="num">Tokens in / out</th><th class="num">Mean trial</th><th>Commit</th></tr></thead>
<tbody>${rows}</tbody>
</table></div>`;
}

/** Each run in the window, per series and oldest first, with the values of the marked labels. */
function runList(items: readonly ChartSeries[], mark: readonly string[], anchors: Anchors): Html {
  const total = items.reduce((sum, { series }) => sum + series.runs.length, 0);
  const rows = items.flatMap(({ series, colorIndex }) =>
    series.runs.map(
      (
        run,
        index,
      ) => html`<tr>${index === 0 && html`<td rowspan="${series.runs.length}">${seriesLabel(series, colorIndex)}</td>`}${labelCells(run, mark)}
<td>${timeCell(run, anchors.get(run))}</td>
<td class="num">${rateCell(run.trialPassRate, 'trials')}</td>
<td class="num">${rateCell(run.casePassRate, 'cases')}</td>
<td class="num">${run.errors}</td>
<td>${commitCell(run)}</td>
<td>${notes(run)}</td>
</tr>`,
    ),
  );
  return html`<details${total <= OPEN_RUN_LIST && raw(' open')}>
<summary>All ${plural(total, 'run')} in the window</summary>
<div class="scroll"><table>
<thead><tr><th>Series</th>${mark.map((name) => html`<th>${name}</th>`)}<th>Started (UTC)</th><th class="num">Trial pass rate (95% CI)</th><th class="num">Case pass rate (95% CI)</th><th class="num">Error trials</th><th>Commit</th><th>Notes</th></tr></thead>
<tbody>${rows}</tbody>
</table></div>
</details>`;
}

/** Incomplete, and the changes since the previous completed run: one per line. */
function notes(run: SeriesRun): Html {
  const flags = [...(run.completed ? [] : ['incomplete']), ...breakTexts(run)];
  return html`${flags.map((text) => html`<span class="flag">${text}</span><br>`)}${run.labelChanges.map(
    (change) => html`<span class="muted">${labelChangeText(change)}</span><br>`,
  )}`;
}

function labelCells(run: SeriesRun, mark: readonly string[]): Html {
  return html`${mark.map((name) => html`<td><code>${label(run.labels, name) || '-'}</code></td>`)}`;
}

function commitCell(run: SeriesRun): Html {
  const commit = label(run.labels, 'commit');
  return commit ? html`<code title="${commit}">${commitText(run.labels)}</code>` : html`–`;
}

function outcomes(run: SeriesRun): Html {
  const counts = OUTCOMES.filter((outcome) => run.outcomes[outcome] > 0).map(
    (outcome) => html`<span class="o-${outcome} nowrap">${run.outcomes[outcome]} ${outcome}</span>`,
  );
  return counts.length === 0
    ? html`<span class="muted">no cases</span>`
    : html`${counts.map((item, i) => html`${i > 0 && ', '}${item}`)}`;
}

/** The rate and the counts on one line, the interval below. */
function rateCell(rate: RateEstimate | null, unit: string): Html {
  return rate
    ? html`${percent(rate.rate)} <span class="muted" title="${rate.passes} of ${rate.n} ${unit} passed">${rate.passes}/${rate.n}</span><br><span class="muted">${intervalText(rate)}</span>`
    : html`–`;
}

/** The start time of the run, a link to its page when it has one. The line breaks only between the date and the time. */
function timeCell(run: SeriesRun, anchor: string | undefined): Html {
  const [date, time] = timeText(run.time).split(' ');
  const text = html`<span class="nowrap">${date}</span> ${time}`;
  return html`<span title="run ${run.runId}">${anchor ? html`<a href="#${anchor}">${text}</a>` : text}</span>`;
}

function consistencyPanels(items: readonly ChartSeries[]): Html {
  const scale = Math.max(0, ...items.map(({ series }) => maxShare(series.caseConsistency)));
  return html`<div class="panels">${items.map(({ series, colorIndex }) => {
    const cases = series.caseConsistency.reduce((sum, bin) => sum + bin.count, 0);
    const runs = completedRuns(series).length;
    return panel(
      seriesLabel(series, colorIndex),
      `${plural(cases, 'case')}, ${plural(runs, 'run')}`,
      histogram({
        bins: series.caseConsistency,
        ticks: CONSISTENCY_TICKS,
        maxShare: scale,
        colorIndex,
        label: `Case consistency, series ${series.name}`,
        unit: 'cases',
      }),
    );
  })}</div>`;
}

function scorePanels(items: readonly ChartSeries[]): Html {
  const scorers = [
    ...new Set(
      items.flatMap(({ series }) => series.scoreDistributions.map(({ scorer }) => scorer)),
    ),
  ].sort(compareNames);
  if (scorers.length === 0) return html`<p class="muted">No scores.</p>`;
  return html`${scorers.map((scorer) => {
    const charts = items.flatMap(({ series, colorIndex }) => {
      const distribution = series.scoreDistributions.find((d) => d.scorer === scorer);
      return distribution ? [{ series, colorIndex, bins: distribution.bins }] : [];
    });
    const scale = Math.max(0, ...charts.map(({ bins }) => maxShare(bins)));
    return html`<h4><code>${scorer}</code></h4>
<div class="panels">${charts.map(({ series, colorIndex, bins }) =>
      panel(
        seriesLabel(series, colorIndex),
        plural(
          bins.reduce((sum, bin) => sum + bin.count, 0),
          'score',
        ),
        histogram({
          bins,
          ticks: SCORE_TICKS,
          maxShare: scale,
          colorIndex,
          label: `Scores of ${scorer}, series ${series.name}`,
          unit: 'scores',
        }),
      ),
    )}</div>`;
  })}`;
}

function panel(title: Html, note: string, chart: Html): Html {
  return html`<div class="panel"><div class="panel-title">${title}</div><div class="muted">${note}</div>${chart}</div>`;
}

function flipsTable(items: readonly ChartSeries[]): Html {
  const compared = items.filter(({ series }) => series.flips !== null);
  if (compared.length === 0) {
    return html`<p class="muted">No series has two completed runs to compare.</p>`;
  }
  const rows = compared.flatMap(({ series, colorIndex }) => {
    const flips = series.flips?.cases ?? [];
    const previous = series.runs.find((run) => run.runId === series.flips?.previousRunId);
    const latest = series.runs.find((run) => run.runId === series.flips?.latestRunId);
    const runs = `${previous ? timeText(previous.time) : 'before the window'} → ${latest ? timeText(latest.time) : ''}`;
    return flips.map(
      (flip, index) =>
        html`<tr>${
          index === 0 &&
          html`<td rowspan="${flips.length}">${seriesLabel(series, colorIndex)}<br><span class="muted">${runs}</span></td>`
        }<td><code>${flip.caseId}</code></td><td class="o-${flip.previous.outcome}">${caseText(flip.previous)}</td><td class="o-${flip.latest.outcome}">${caseText(flip.latest)}</td><td class="muted">${flip.latest.reason ?? ''}</td></tr>`,
    );
  });
  if (rows.length === 0) {
    return html`<p class="muted">No flips: each case has the same outcome in the latest two completed runs of its series.</p>`;
  }
  return html`<p class="muted">Cases whose outcome changed from the previous completed run of the series to the latest one. The outcome shows passed / counted trials.</p>
<div class="scroll"><table>
<thead><tr><th>Series (UTC)</th><th>Case</th><th>Previous</th><th>Latest</th><th>Reason (latest)</th></tr></thead>
<tbody>${rows}</tbody>
</table></div>`;
}

function incompleteTable(items: readonly ChartSeries[], anchors: Anchors): Html {
  const rows = items.flatMap(({ series, colorIndex }) =>
    series.runs
      .filter((run) => !run.completed)
      .map(
        (run) =>
          html`<tr><td>${seriesLabel(series, colorIndex)}</td><td>${timeCell(run, anchors.get(run))}</td><td><code>${run.runId}</code></td><td class="num">${run.cases.length} of ${run.dataset.size}</td><td><code>${run.file}</code></td></tr>`,
      ),
  );
  if (rows.length === 0) return html``;
  return html`<h3>Incomplete runs</h3>
<p class="muted">These runs have no RunCompleted event: the process stopped, or the file is cut off. They are not in the trend, the histograms or the flips.</p>
<div class="scroll"><table>
<thead><tr><th>Series</th><th>Started (UTC)</th><th>Run</th><th class="num">Completed cases</th><th>File</th></tr></thead>
<tbody>${rows}</tbody>
</table></div>`;
}

function count(value: number): string {
  if (value < 1000) return String(value);
  return value < 1_000_000 ? `${(value / 1000).toFixed(1)}k` : `${(value / 1_000_000).toFixed(1)}M`;
}

function duration(ms: number | null): string {
  if (ms === null) return '–';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return ms < 60_000 ? `${(ms / 1000).toFixed(1)} s` : `${(ms / 60_000).toFixed(1)} min`;
}

// Series colors: Tableau 10, with lighter tones for the dark scheme.
const STYLE = `
:root {
  color-scheme: light dark;
  --bg: #ffffff; --fg: #1f2328; --muted: #59636e; --border: #d1d9e0; --grid: #e8ebef; --panel: #f6f8fa;
  --pass: #1a7f37; --fail: #cf222e; --warn: #9a6700;
  --s0: #4e79a7; --s1: #f28e2b; --s2: #e15759; --s3: #76b7b2; --s4: #59a14f;
  --s5: #edc948; --s6: #b07aa1; --s7: #ff9da7; --s8: #9c755f; --s9: #bab0ac;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #0d1117; --fg: #e6edf3; --muted: #9198a1; --border: #3d444d; --grid: #262c36; --panel: #151b23;
    --pass: #3fb950; --fail: #f85149; --warn: #d29922;
    --s0: #7aa6d6; --s1: #ffa654; --s2: #ff7b7d; --s3: #8fd1cb; --s4: #7cc771;
    --s5: #f5d76e; --s6: #cf9cc2; --s7: #ffb8c0; --s8: #c49a83; --s9: #d4ccc8;
  }
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--fg); font: 14px/1.5 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
main { max-width: 1100px; margin: 0 auto; padding: 24px; }
h1 { font-size: 24px; margin: 0 0 8px; }
h2 { font-size: 20px; margin: 48px 0 4px; padding-bottom: 4px; border-bottom: 1px solid var(--border); }
h3 { font-size: 16px; margin: 28px 0 8px; }
h4 { font-size: 14px; margin: 16px 0 8px; }
p { margin: 4px 0; }
nav ul { display: flex; flex-wrap: wrap; gap: 4px 16px; padding: 0; list-style: none; }
a { color: var(--s0); }
code { font: 12px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; overflow-wrap: break-word; }
figure { margin: 0; }
figcaption { margin-top: 4px; }
.muted { color: var(--muted); }
.flag { color: var(--warn); font-weight: 600; }
.nowrap { white-space: nowrap; }
.scroll { overflow-x: auto; }
table { width: 100%; border-collapse: collapse; font-variant-numeric: tabular-nums; }
th, td { padding: 6px; border-bottom: 1px solid var(--border); text-align: left; vertical-align: top; }
th { font-weight: 600; }
.num { text-align: right; }
td.num { white-space: nowrap; }
.o-pass, .o-xpass { color: var(--pass); }
.o-fail, .o-error { color: var(--fail); }
svg { display: block; width: 100%; height: auto; }
svg text { fill: var(--muted); font-size: 11px; }
.grid line, .axis { stroke: var(--grid); }
.histogram text { font-size: 10px; }
svg.key { display: inline-block; flex: none; width: 24px; height: 8px; margin-right: 6px; }
.series { display: inline-flex; align-items: center; min-width: 12em; overflow-wrap: break-word; }
.c0 { --c: var(--s0); } .c1 { --c: var(--s1); } .c2 { --c: var(--s2); } .c3 { --c: var(--s3); } .c4 { --c: var(--s4); }
.c5 { --c: var(--s5); } .c6 { --c: var(--s6); } .c7 { --c: var(--s7); } .c8 { --c: var(--s8); } .c9 { --c: var(--s9); }
.line { fill: none; stroke: var(--c); stroke-width: 2; }
.d1 .line { stroke-dasharray: 6 3; }
.d2 .line { stroke-dasharray: 2 3; }
.whisker { fill: none; stroke: var(--c); stroke-width: 1.5; opacity: 0.6; }
.point { fill: var(--c); stroke: var(--bg); stroke-width: 1.5; }
.point.changed { fill: var(--bg); stroke: var(--c); stroke-width: 2; }
.change { stroke: var(--c); stroke-dasharray: 3 3; opacity: 0.7; }
.label-change { stroke: var(--c); stroke-dasharray: 1 3; stroke-width: 1.5; }
.mark-labels text { fill: var(--fg); font-size: 10px; paint-order: stroke; stroke: var(--bg); stroke-width: 3px; stroke-linejoin: round; }
.bar { fill: var(--c); }
.legend { display: flex; flex-wrap: wrap; gap: 4px 20px; margin: 8px 0; padding: 0; list-style: none; }
.panels { display: grid; grid-template-columns: repeat(auto-fill, minmax(300px, 1fr)); gap: 12px; }
.panel { padding: 8px 12px; border: 1px solid var(--border); border-radius: 6px; background: var(--panel); }
.panel-title { font-weight: 600; overflow-wrap: anywhere; }
details { margin: 12px 0; }
summary { cursor: pointer; color: var(--muted); }
/* A run page is hidden until a link targets it. Then it replaces the report. */
.run-page { display: none; }
.run-page:target { display: block; }
main:has(.run-page:target) > .report { display: none; }
`;
