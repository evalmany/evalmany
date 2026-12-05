import { type Html, percent, plural, raw } from '@trialkit/core/internal';
import { commitText, intervalText, timeText } from '../format.js';
import { summaryRuns } from '../model/summary.js';
import type { EvalSummary, HistorySummary, SeriesRun } from '../model/types.js';
import { usageText } from '../model/usage.js';
import type { RateEstimate, TrialRecordsByRun } from '../read/types.js';
import { compareNames, label } from '../util.js';
import { type ChartSeries, histogram, maxShare, seriesKey, trendChart } from './charts.js';
import { type Inline, type Span, spans, type Table } from './document.js';
import { HtmlLimitError, html, htmlList } from './html-budget.js';
import { HTML_BYTES } from './limits.js';
import { PAIRWISE_NOTE } from './pairwise.js';
import {
  breakTexts,
  type EvalRows,
  evalRows,
  labelChangeText,
  outcomesText,
  overviewText,
  sourcePath,
  TREND_NOTE,
} from './rows.js';
import { CASES_STYLE, caseList } from './run-cases.js';
import { configDetails } from './run-config.js';
import { TRACE_STYLE, type TraceBudget, traceBudget } from './trace.js';

const CONSISTENCY_TICKS = ['0%', '≤25%', '≤50%', '≤75%', '<100%', '100%'];
const SCORE_TICKS = ['0', '.1', '.2', '.3', '.4', '.5', '.6', '.7', '.8', '.9', '1'];
/** Up to this many runs, the list of runs is open when the page loads. */
const OPEN_RUN_LIST = 30;

/** The anchor of the page of each run, by run id. */
type Anchors = ReadonlyMap<string, string>;

/** What the page adds to the text of a cell: the page of each run, and the color of each series. */
interface Context {
  anchors: Anchors;
  colors: ReadonlyMap<string, number>;
}

/** An eval, its rows, and its series with their colors. */
interface EvalPart {
  evalSummary: EvalSummary;
  rows: EvalRows;
  items: ChartSeries[];
}

/**
 * One self-contained HTML page: inline CSS and SVG, no script. Light and dark color schemes
 * follow the system setting. Every text from the history is escaped. With `trials`, each run has
 * a page in the same file, which the start time of the run links to: its cases with their trials.
 * A page shows when its link targets it (CSS `:target`), so the file needs no script and no other file.
 */
export function renderHtml(summary: HistorySummary, trials?: TrialRecordsByRun): string {
  try {
    return renderHtmlPage(summary, trials);
  } catch (error) {
    if (error instanceof HtmlLimitError)
      return '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>trialkit report</title></head><body><h1>trialkit report</h1><p>Report exceeds 10 MiB and was omitted; use --last or --eval and see source JSONL.</p></body></html>\n';
    throw error;
  }
}

function renderHtmlPage(summary: HistorySummary, trials?: TrialRecordsByRun): string {
  checkHtmlLowerBound(summary);
  // A series has the same color in each eval.
  const names = [
    ...new Set(summary.evals.flatMap((e) => e.series.map((series) => series.name))),
  ].sort(compareNames);
  const colors = new Map(names.map((name, index) => [name, index]));
  const anchors = pageAnchors(summary, trials);
  const context: Context = { anchors, colors };
  const budget = traceBudget();
  const parts: string[] = [];
  let bytes = 0;
  const append = (part: Html): void => {
    bytes += Buffer.byteLength(part.text, 'utf8');
    if (bytes > HTML_BYTES) throw new HtmlLimitError();
    parts.push(part.text);
  };
  append(html`<!doctype html>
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
${htmlList(overviewText(summary), (sentence) => html`<p class="muted">${sentence}</p>`)}
${
  summary.evals.length > 1 &&
  html`<nav><ul>${htmlList(summary.evals, (e, index) => html`<li><a href="#eval-${index}">${e.name}</a></li>`)}</ul></nav>`
}
</header>
${summary.evals.length === 0 && html`<p>No runs to report.</p>`}
`);
  const chartItems = (item: EvalSummary): ChartSeries[] =>
    item.series.map((series) => ({ series, colorIndex: colors.get(series.name) ?? 0 }));
  for (const [index, evalSummary] of summary.evals.entries()) {
    const part: EvalPart = {
      evalSummary,
      rows: evalRows(evalSummary, summary.mark, summary.k),
      items: chartItems(evalSummary),
    };
    append(evalSection(part, index, summary.mark, context));
  }
  append(raw('\n</div>\n'));
  if (trials) {
    for (const [index, evalSummary] of summary.evals.entries()) {
      append(
        runPages(
          index,
          evalSummary.name,
          chartItems(evalSummary),
          context,
          trials,
          budget,
          HTML_BYTES - bytes,
        ),
      );
    }
  }
  append(html`
${(budget.omittedSpans > 0 || budget.omittedLogs > 0) && html`<p>${budget.omittedSpans} span(s) and ${budget.omittedLogs} log(s) omitted; see source JSONL.</p>`}
</main>
</body>
</html>
`);
  return parts.join('');
}

/** Each eval, series legend and run table row has at least nine markup bytes. */
function checkHtmlLowerBound(summary: HistorySummary): void {
  let minimum = 0;
  for (const { series } of summary.evals) {
    minimum += 9;
    for (const item of series) {
      minimum += 9 * (1 + item.runs.length);
      if (minimum > HTML_BYTES) throw new HtmlLimitError();
    }
    if (minimum > HTML_BYTES) throw new HtmlLimitError();
  }
}

/**
 * The anchors of the pages, `run-0`, `run-1` and so on, in the order of the page. A run has a page
 * when `trials` has its trials.
 */
function pageAnchors(summary: HistorySummary, trials: TrialRecordsByRun | undefined): Anchors {
  const runs = summaryRuns(summary).filter((run) => trials?.has(run.runId));
  return new Map(runs.map((run, index) => [run.runId, `run-${index}`]));
}

function evalSection(
  { evalSummary, rows, items }: EvalPart,
  index: number,
  mark: readonly string[],
  context: Context,
): Html {
  return html`<section id="eval-${index}">
<h2>${evalSummary.name}</h2>
${datasets(items)}
<h3>Trial pass rate over time</h3>
${htmlList(rows.warnings, (warning) => html`<p class="flag">${warning}</p>`)}
<figure>
${trendChart(items, `Trial pass rate over time, eval ${evalSummary.name}`)}
<ul class="legend">${htmlList(
    items,
    ({ series, colorIndex }) =>
      html`<li>${seriesLabel(series.name, colorIndex)} <span class="muted">(${plural(series.runs.filter((run) => run.completed).length, 'run')})</span></li>`,
  )}</ul>
<figcaption class="muted">X: start time of the run (UTC). Y: passed / (passed + failed) trials of the run. Whisker: 95% Wilson interval. Hollow diamond, dashed line and a break in the line: the dataset or the trial policy differs from the previous run of the series, so the rates do not compare.${mark.length > 0 && ` Dotted line with a value: the run where ${mark.join(' or ')} changed to that value.`}</figcaption>
</figure>
<h3>Latest completed run per series</h3>
${context.anchors.size > 0 && html`<p class="muted">Select the start time of a run to see its cases and trials.</p>`}
${tableHtml(rows.latest, context)}
<p class="muted">${TREND_NOTE}</p>
${runList(items, mark, context.anchors)}
${
  (rows.usage || rows.metrics) &&
  html`<h3>Usage and metric means</h3>
${rows.usage && tableHtml(rows.usage, context)}
${rows.metrics && tableHtml(rows.metrics, context)}`
}${rows.pairwise && html`<h3>Pairwise verdicts</h3><p class="muted">${PAIRWISE_NOTE}</p>${tableHtml(rows.pairwise, context)}`}
<h3>Case consistency</h3>
<p class="muted">Per case, the trial pass rate over the completed runs in the window. At 0% and 100%, the task gives the same result each time; the bins between hold the cases where it is not consistent.</p>
${consistencyPanels(items)}
<h3>Score distributions</h3>
<p class="muted">Per scorer, the score values of all trials of the completed runs in the window, in 10 bins from 0 to 1.</p>
${scorePanels(items)}
<h3>Flips</h3>
${
  typeof rows.flips === 'string'
    ? html`<p class="muted">${rows.flips}</p>`
    : html`<p class="muted">Cases whose outcome changed from the previous completed run of the series to the latest one. The outcome shows passed / counted trials.</p>
${tableHtml(rows.flips, context)}`
}
${
  rows.incomplete &&
  html`<h3>Incomplete runs</h3>
<p class="muted">These runs have no RunCompleted event: the process stopped, or the file is cut off. They are not in the trend, the histograms or the flips.</p>
${tableHtml(rows.incomplete, context)}`
}
</section>`;
}

/** A table of the rows that the Markdown report has too. A right-aligned column holds numbers. */
function tableHtml({ header, align, rows }: Table, context: Context): Html {
  const num = (column: number) => align[column] === 'right' && raw(' class="num"');
  return html`<div class="scroll"><table>
<thead><tr>${htmlList(header, (cell, column) => html`<th${num(column)}>${cell}</th>`)}</tr></thead>
<tbody>${htmlList(rows, (cells) => html`<tr>${htmlList(cells, (cell, column) => html`<td${num(column)}>${inlineHtml(cell, context)}</td>`)}</tr>\n`)}</tbody>
</table></div>`;
}

function inlineHtml(text: Inline, context: Context): Html {
  return html`${spans(text).map((part) => (typeof part === 'string' ? part : spanHtml(part, context)))}`;
}

function spanHtml({ text, mark }: Span, { anchors, colors }: Context): Html {
  if (mark === 'strong') return html`<strong>${text}</strong>`;
  if (mark === 'em') return html`<em>${text}</em>`;
  if (mark === 'code') return html`<code>${text}</code>`;
  if (mark === 'series') return seriesLabel(text, colors.get(text) ?? 0);
  if ('run' in mark) return runLink(mark.run, text, anchors);
  if ('rate' in mark) return rateCell(mark.rate, mark.unit, mark.cases, mark.trials);
  return html`<span class="o-${mark.outcome}">${text}</span>`;
}

/** The start time of a run, a link to its page when it has one. */
function runLink(runId: string, text: string, anchors: Anchors): Html {
  const anchor = anchors.get(runId);
  return html`<span title="run ${runId}">${anchor ? html`<a href="#${anchor}">${text}</a>` : text}</span>`;
}

/** The rate and the counts on one line, with the interval below when available. */
function rateCell(rate: RateEstimate | null, unit: string, cases: number, trials: number): Html {
  if (!rate) return html`–`;
  const interval = intervalText(rate);
  const bounds = interval === undefined ? '' : html`<br><span class="muted">${interval}</span>`;
  return html`${percent(rate.rate)} <span class="muted" title="${rate.passes} of ${rate.n} ${unit} passed">${rate.passes}/${rate.n}</span>${bounds} (${cases} cases, ${trials} trials)`;
}

/** A page for each run of the eval that has one: where it came from, and its cases with their trials. */
function runPages(
  evalIndex: number,
  evalName: string,
  items: readonly ChartSeries[],
  context: Context,
  trials: TrialRecordsByRun,
  budget: TraceBudget,
  limit: number,
): Html {
  const parts: string[] = [];
  let bytes = 0;
  for (const item of items) {
    const latest =
      item.series.passK && item.series.runs.findLast((candidate) => candidate.completed);
    for (const run of item.series.runs) {
      const anchor = context.anchors.get(run.runId);
      if (anchor === undefined) continue;
      const start = html`<section class="run-page" id="${anchor}">
<p><a href="#eval-${evalIndex}">← Back to the report</a></p>
${runHeader(evalName, item, run, budget, context)}
<h3>Cases</h3>
`;
      const end = '\n</section>';
      const available = htmlSpace(
        limit - bytes - Buffer.byteLength(start.text, 'utf8') - Buffer.byteLength(end, 'utf8'),
      );
      const cases = caseList(
        run.cases,
        trials.get(run.runId),
        budget,
        run.runId === latest?.runId ? item.series.passK : undefined,
        available,
      );
      const section = `${start.text}${cases.text}${end}`;
      bytes += Buffer.byteLength(section, 'utf8');
      htmlSpace(limit - bytes);
      parts.push(section);
    }
  }
  return raw(parts.join(''));
}

function htmlSpace(remaining: number): number {
  if (remaining < 0) throw new HtmlLimitError();
  return remaining;
}

/** What the page says about the run: eval, series, start, id, outcomes, usage, flags, labels and config. */
function runHeader(
  evalName: string,
  { series, colorIndex }: ChartSeries,
  run: SeriesRun,
  budget: TraceBudget,
  context: Context,
): Html {
  const labels = Object.entries(run.labels);
  const flags = notes(run);
  return html`<h2>${evalName}</h2>
<p>${seriesLabel(series.name, colorIndex)}</p>
<p class="muted">Started ${timeText(run.time)} UTC · run <code>${run.runId}</code></p>
<p class="muted">Source JSONL: <code>${sourcePath(run.file)}</code></p>
<p>${inlineHtml(outcomesText(run), context)}</p>
<p class="muted">${usageText(run)}</p>
${flags.text !== '' && html`<p>${flags}</p>`}
<p class="muted">${labels.length === 0 ? 'No labels.' : html`Labels: ${htmlList(labels, ([name, value], i) => html`${i > 0 && ' '}<code>${name}=${value}</code>`)}`}</p>
${configDetails(run, budget)}`;
}

/** The series' line key and name, kept on one line. */
function seriesLabel(name: string, colorIndex: number): Html {
  return html`<span class="series">${seriesKey(colorIndex)}<span>${name}</span></span>`;
}

/** The datasets of the runs in the window: id, hash and size. */
function datasets(items: readonly ChartSeries[]): Html {
  const found = new Map<string, SeriesRun['dataset']>();
  for (const { series } of items) {
    for (const { dataset } of series.runs) found.set(`${dataset.id} ${dataset.hash}`, dataset);
  }
  return html`<p class="muted">${found.size === 1 ? 'Dataset' : 'Datasets'}: ${htmlList(found.values(), ({ id, hash, size }, i) => html`${i > 0 && ', '}<code title="${hash}">${id} ${hash.replace(/^sha256:/, '').slice(0, 8)}</code> (${plural(size, 'case')})`)}.</p>`;
}

/** Each run in the window, per series and oldest first, with the values of the marked labels. */
function runList(items: readonly ChartSeries[], mark: readonly string[], anchors: Anchors): Html {
  const total = items.reduce((sum, { series }) => sum + series.runs.length, 0);
  const rows = htmlList(items, ({ series, colorIndex }) =>
    htmlList(
      series.runs,
      (
        run,
        index,
      ) => html`<tr>${index === 0 && html`<td rowspan="${series.runs.length}">${seriesLabel(series.name, colorIndex)}</td>`}${labelCells(run, mark)}
<td>${runLink(run.runId, timeText(run.time), anchors)}</td>
<td class="num">${rateCell(run.trialPassRate, 'trials', run.casePassRate?.n ?? 0, run.trialPassRate?.n ?? 0)}</td>
<td class="num">${rateCell(run.casePassRate, 'cases', run.casePassRate?.n ?? 0, run.trialPassRate?.n ?? 0)}</td>
<td class="num">${run.errors}</td>
<td>${commitCell(run)}</td>
<td>${notes(run)}</td>
</tr>`,
    ),
  );
  return html`<details${total <= OPEN_RUN_LIST && raw(' open')}>
<summary>All ${plural(total, 'run')} in the window</summary>
<div class="scroll"><table>
<thead><tr><th>Series</th>${htmlList(mark, (name) => html`<th>${name}</th>`)}<th>Started (UTC)</th><th class="num">Trial pass rate (95% CI)</th><th class="num">Case pass rate (95% CI)</th><th class="num">Error trials</th><th>Commit</th><th>Notes</th></tr></thead>
<tbody>${rows}</tbody>
</table></div>
</details>`;
}

/** Incomplete, and the changes since the previous completed run: one per line. */
function notes(run: SeriesRun): Html {
  const flags = [...(run.completed ? [] : ['incomplete']), ...breakTexts(run)];
  return html`${htmlList(flags, (text) => html`<span class="flag">${text}</span><br>`)}${htmlList(
    run.labelChanges,
    (change) => html`<span class="muted">${labelChangeText(change)}</span><br>`,
  )}`;
}

function labelCells(run: SeriesRun, mark: readonly string[]): Html {
  return html`${htmlList(mark, (name) => html`<td><code>${label(run.labels, name) || '-'}</code></td>`)}`;
}

function commitCell(run: SeriesRun): Html {
  const commit = label(run.labels, 'commit');
  return commit ? html`<code title="${commit}">${commitText(run.labels)}</code>` : html`–`;
}

function consistencyPanels(items: readonly ChartSeries[]): Html {
  const scale = items.reduce(
    (maximum, { series }) => Math.max(maximum, maxShare(series.caseConsistency)),
    0,
  );
  return html`<div class="panels">${htmlList(items, ({ series, colorIndex }) => {
    const cases = series.caseConsistency.reduce((sum, bin) => sum + bin.count, 0);
    const runs = series.runs.filter((run) => run.completed).length;
    return panel(
      seriesLabel(series.name, colorIndex),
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
  return html`${htmlList(scorers, (scorer) => {
    const charts = items.flatMap(({ series, colorIndex }) => {
      const distribution = series.scoreDistributions.find((d) => d.scorer === scorer);
      return distribution ? [{ series, colorIndex, bins: distribution.bins }] : [];
    });
    const scale = charts.reduce((maximum, { bins }) => Math.max(maximum, maxShare(bins)), 0);
    return html`<h4><code>${scorer}</code></h4>
<div class="panels">${htmlList(charts, ({ series, colorIndex, bins }) =>
      panel(
        seriesLabel(series.name, colorIndex),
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
