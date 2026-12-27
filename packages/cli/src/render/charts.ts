import { type Html, percent, requireTime } from '@evalmany/core/internal';
import { rateText, timeText } from '../format.js';
import type { HistogramBin, SeriesRun, SeriesSummary } from '../model/types.js';
import type { RateEstimate } from '../read/types.js';
import { html, htmlList } from './html-budget.js';
import { breaksComparison, changeTexts } from './rows.js';

/** The number of series colors in the style sheet (`.c0` to `.c9`). */
const PALETTE_SIZE = 10;

const TREND = { width: 960, height: 300, top: 16, right: 20, bottom: 40, left: 64, pad: 16 };
const PANEL = { width: 320, height: 150, top: 18, right: 8, bottom: 22, left: 8 };
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

export interface ChartSeries {
  series: SeriesSummary;
  colorIndex: number;
}

interface TrendPoint {
  x: number;
  run: SeriesRun;
  rate: RateEstimate;
}

interface Scales {
  x: (time: number) => number;
  y: (rate: number) => number;
}

/** The CSS classes of a series: a color, and a dash pattern after the colors repeat. */
function seriesClass(colorIndex: number): string {
  const dash = Math.floor(colorIndex / PALETTE_SIZE) % 3;
  return `c${colorIndex % PALETTE_SIZE}${dash > 0 ? ` d${dash}` : ''}`;
}

/** A short line in the series' color and dash pattern, for legends and table cells. */
export function seriesKey(colorIndex: number): Html {
  return html`<svg class="key ${seriesClass(colorIndex)}" viewBox="0 0 24 8" aria-hidden="true"><line class="line" x1="1" y1="4" x2="23" y2="4"/></svg>`;
}

/**
 * The trial pass rate of each completed run over time: one line per series, with a whisker where
 * the 95% interval is available. The y axis starts 10% below the lowest bound or point. A run
 * whose dataset or trial policy changed is a hollow diamond on a dashed vertical line, and the
 * series line breaks there. A run where a marked label changed is on a dotted vertical line with
 * the new value.
 */
export function trendChart(items: readonly ChartSeries[], label: string): Html {
  const plotted = items.map(({ series, colorIndex }) => ({
    series,
    colorIndex,
    runs: series.runs.flatMap((run) =>
      run.completed && run.trialPassRate ? [{ run, rate: run.trialPassRate }] : [],
    ),
  }));
  let minimum = Number.POSITIVE_INFINITY;
  let maximum = Number.NEGATIVE_INFINITY;
  let lowest = Number.POSITIVE_INFINITY;
  let count = 0;
  for (const { runs } of plotted) {
    for (const { run, rate } of runs) {
      const time = requireTime(run.time);
      minimum = Math.min(minimum, time);
      maximum = Math.max(maximum, time);
      lowest = Math.min(lowest, rate.low ?? rate.rate);
      count++;
    }
  }
  if (count === 0) return html`<p class="muted">No completed run has a counted trial.</p>`;
  // In tenths, so that the labels are exact: 0.3 * 100 is not 30 in floating point.
  const floor = Math.max(0, Math.floor(lowest * 10 + 1e-9) - 1);
  const scales = trendScales(minimum, maximum, floor);
  // Series whose runs started at the same time are shifted a little, so the whiskers do not overlap.
  const step = Math.min(4, 24 / plotted.length);
  const lines = plotted.map(({ series, colorIndex, runs }, index) => {
    const dx = (index - (plotted.length - 1) / 2) * step;
    const points = runs.map(({ run, rate }) => ({
      x: scales.x(requireTime(run.time)) + dx,
      run,
      rate,
    }));
    return { name: series.name, colorIndex, points };
  });
  return html`<svg class="trend" viewBox="0 0 ${TREND.width} ${TREND.height}" role="img" aria-label="${label}">
${yAxis(floor, scales.y)}
${xTicks(minimum, maximum, scales.x)}
${htmlList(lines, ({ name, colorIndex, points }) => seriesMarks(points, name, colorIndex, scales.y))}
${labelMarks(lines.flatMap(({ points }) => points))}
</svg>`;
}

function trendScales(min: number, max: number, floor: number): Scales {
  const left = TREND.left + TREND.pad;
  const right = TREND.width - TREND.right - TREND.pad;
  const height = TREND.height - TREND.top - TREND.bottom;
  return {
    x: (time) =>
      max === min ? (left + right) / 2 : left + ((time - min) / (max - min)) * (right - left),
    y: (rate) => TREND.top + ((1 - rate) / (1 - floor / 10)) * height,
  };
}

/** Grid lines every 10% (every 20% when the axis spans more than 50%), and the axis title. */
function yAxis(floor: number, y: (rate: number) => number): Html {
  const step = 10 - floor > 5 ? 2 : 1;
  const tenths: number[] = [];
  for (let tenth = 10; tenth > floor; tenth -= step) tenths.push(tenth);
  tenths.push(floor);
  const middle = round((TREND.top + TREND.height - TREND.bottom) / 2);
  const title =
    floor > 0 ? `trial pass rate (the axis starts at ${floor * 10}%)` : 'trial pass rate';
  return html`<g class="grid">${tenths.map((tenth) => {
    const lineY = round(y(tenth / 10));
    return html`<line x1="${TREND.left}" x2="${TREND.width - TREND.right}" y1="${lineY}" y2="${lineY}"/><text x="${TREND.left - 8}" y="${lineY + 4}" text-anchor="end">${tenth * 10}%</text>`;
  })}</g>
<text class="axis-title" transform="rotate(-90 14 ${middle})" x="14" y="${middle}" text-anchor="middle">${title}</text>`;
}

/** The part of an ISO 8601 text that tells ticks apart: the date, the date and minute, or the time. */
function tickSlice(span: number): [start: number, end: number] {
  if (span >= 3 * DAY) return [0, 10];
  if (span >= HOUR) return [5, 16];
  return [11, 19];
}

function xTicks(min: number, max: number, x: (time: number) => number): Html {
  const ticks = max === min ? [min] : [0, 1, 2, 3, 4].map((i) => min + ((max - min) * i) / 4);
  // ISO 8601 text, cut to the parts that differ between ticks.
  const [start, end] = tickSlice(max - min);
  const y = TREND.height - TREND.bottom + 20;
  return html`<g class="ticks">${ticks.map(
    (time) =>
      html`<text x="${round(x(time))}" y="${y}" text-anchor="middle">${new Date(time).toISOString().slice(start, end).replace('T', ' ')}</text>`,
  )}</g>`;
}

function seriesMarks(
  points: readonly TrendPoint[],
  name: string,
  colorIndex: number,
  y: (rate: number) => number,
): Html {
  const segments: TrendPoint[][] = [];
  for (const point of points) {
    const segment = segments.at(-1);
    if (segment && !breaksComparison(point.run)) segment.push(point);
    else segments.push([point]);
  }
  const verticals = htmlList(points, (point) => {
    const kind = [
      ...(breaksComparison(point.run) ? ['change'] : []),
      ...(point.run.labelChanges.length > 0 ? ['label-change'] : []),
    ];
    return htmlList(
      kind,
      (className) =>
        html`<line class="${className}" x1="${round(point.x)}" x2="${round(point.x)}" y1="${TREND.top}" y2="${TREND.height - TREND.bottom}"/>`,
    );
  });
  return html`<g class="${seriesClass(colorIndex)}">
${verticals}
${htmlList(
  segments.filter((segment) => segment.length > 1),
  (segment) =>
    html`<polyline class="line" points="${segment.map((p) => `${round(p.x)},${round(y(p.rate.rate))}`).join(' ')}"/>`,
)}
${htmlList(points, (point) => pointMark(point, name, y))}
</g>`;
}

function pointMark({ x, run, rate }: TrendPoint, name: string, y: (rate: number) => number): Html {
  const cx = round(x);
  const cy = round(y(rate.rate));
  const tooltip = [
    name,
    `${timeText(run.time)} UTC, run ${run.runId}`,
    `trial pass rate ${rateText(rate)}, ${rate.passes}/${rate.n} passed; ${run.casePassRate?.n ?? 0} cases, ${rate.n} trials`,
    ...changeTexts(run).map((change) => `${change} since the previous run`),
  ].join('\n');
  const marker = breaksComparison(run)
    ? html`<path class="point changed" d="M${cx} ${cy - 5}L${cx + 5} ${cy}L${cx} ${cy + 5}L${cx - 5} ${cy}Z"/>`
    : html`<circle class="point" cx="${cx}" cy="${cy}" r="3.5"/>`;
  let whisker: Html | '' = '';
  if (rate.low !== undefined && rate.high !== undefined) {
    const low = round(y(rate.low));
    const high = round(y(rate.high));
    whisker = html`<path class="whisker" d="M${cx} ${low}V${high}M${cx - 3} ${low}H${cx + 3}M${cx - 3} ${high}H${cx + 3}"/>`;
  }
  return html`<g><title>${tooltip}</title>${whisker}${marker}</g>`;
}

/**
 * The new values of the marked labels, along the dotted line of the run where they changed.
 * Series that change to the same value at about the same time share one text.
 */
function labelMarks(points: readonly TrendPoint[]): Html {
  const placed: { x: number; text: string }[] = [];
  for (const { x, run } of [...points].sort((a, b) => a.x - b.x)) {
    if (run.labelChanges.length === 0) continue;
    const text = run.labelChanges.map((change) => change.latest).join(', ');
    if (!placed.some((mark) => mark.text === text && Math.abs(mark.x - x) < 24)) {
      placed.push({ x, text });
    }
  }
  return html`<g class="mark-labels">${htmlList(placed, ({ x, text }) => {
    // Rotated to run down the line, on its right side.
    const textX = round(x + 12);
    const textY = TREND.top + 2;
    return html`<text transform="rotate(-90 ${textX} ${textY})" x="${textX}" y="${textY}" text-anchor="end">${text}</text>`;
  })}</g>`;
}

interface HistogramChart {
  bins: readonly HistogramBin[];
  /** One label per bin, under its bar; or one more than the bins, at the bin edges. */
  ticks: readonly string[];
  /** The largest share of a bin over the charts that are compared, so they share a scale. */
  maxShare: number;
  colorIndex: number;
  label: string;
  /** What the bins count, for example `cases`. */
  unit: string;
}

/** Bars whose height is the bin's share of the total; the count is on each bar. */
export function histogram({
  bins,
  ticks,
  maxShare: scale,
  colorIndex,
  label,
  unit,
}: HistogramChart): Html {
  const total = bins.reduce((sum, bin) => sum + bin.count, 0);
  const plotWidth = PANEL.width - PANEL.left - PANEL.right;
  const plotHeight = PANEL.height - PANEL.top - PANEL.bottom;
  const baseline = PANEL.top + plotHeight;
  const step = plotWidth / bins.length;
  const bars = bins.map((bin, index) => {
    const share = total === 0 ? 0 : bin.count / total;
    const height = scale === 0 ? 0 : (share / scale) * plotHeight;
    const x = PANEL.left + index * step + 1.5;
    const width = step - 3;
    return html`<g><title>${bin.label}: ${bin.count} of ${total} ${unit} (${percent(share)})</title><rect class="bar" x="${round(x)}" y="${round(baseline - height)}" width="${round(width)}" height="${round(height)}"/>${bin.count > 0 && html`<text x="${round(x + width / 2)}" y="${round(baseline - height - 4)}" text-anchor="middle">${bin.count}</text>`}</g>`;
  });
  const atEdges = ticks.length === bins.length + 1;
  const labels = ticks.map((tick, index) => {
    const tickX = PANEL.left + (atEdges ? index : index + 0.5) * step;
    return html`<text x="${round(tickX)}" y="${baseline + 15}" text-anchor="middle">${tick}</text>`;
  });
  return html`<svg class="histogram ${seriesClass(colorIndex)}" viewBox="0 0 ${PANEL.width} ${PANEL.height}" role="img" aria-label="${label}">
${bars}
<line class="axis" x1="${PANEL.left}" x2="${PANEL.width - PANEL.right}" y1="${baseline}" y2="${baseline}"/>
<g class="ticks">${labels}</g>
</svg>`;
}

/** The largest share of one bin in the histogram. */
export function maxShare(bins: readonly HistogramBin[]): number {
  const total = bins.reduce((sum, bin) => sum + bin.count, 0);
  return total === 0 ? 0 : bins.reduce((maximum, bin) => Math.max(maximum, bin.count), 0) / total;
}

function round(value: number): number {
  return Math.round(value * 10) / 10;
}
