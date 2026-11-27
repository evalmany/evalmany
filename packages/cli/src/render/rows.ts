import { sep } from 'node:path';
import { percent, plural } from '@trialkit/core/internal';
import { caseText, commitText, evalText, policyValueText, rateText, timeText } from '../format.js';
import { summaryRuns } from '../model/summary.js';
import type {
  EvalSummary,
  HistorySummary,
  LabelChange,
  SeriesRun,
  SeriesSummary,
} from '../model/types.js';
import { judgeShareText, metricMeans, numberText, seriesUsage } from '../model/usage.js';
import { seriesEarlyStopWarning } from '../rates.js';
import { CASE_OUTCOMES } from '../read/decode.js';
import type { CaseRecord, HistoryRun, RateEstimate } from '../read/types.js';
import { label } from '../util.js';
import type { Align, Inline, Span, Table } from './document.js';
import { MAX_FLIP_ROWS, shortText } from './limits.js';
import { PAIRWISE_HEADERS, pairwiseCells } from './pairwise.js';

const BLOCKS = '▁▂▃▄▅▆▇█';

/** How to read the Trend column of the latest runs. */
export const TREND_NOTE = `Trend: the trial pass rate of each completed run in the window, oldest first, on a fixed scale from ${BLOCKS.charAt(0)} 0% to ${BLOCKS.charAt(BLOCKS.length - 1)} 100%, so rows compare.`;

/**
 * The facts of one eval that both report formats show, as plain text. The HTML report puts them in
 * tags and the Markdown report in blocks, so the two cannot show different facts.
 */
export interface EvalRows {
  /** The latest completed run of each series, the runs and the trend of the series, and its changes. */
  latest: Table;
  /** `<series>: <warning>` for each series whose trial pass rate early stop can bias. */
  warnings: string[];
  /** The usage totals of the completed runs of each series, in the columns that a series knows. */
  usage: Table | undefined;
  /** The metric means of each series that recorded a metric. */
  metrics: Table | undefined;
  /** Pairwise verdicts of the latest completed run of each series. */
  pairwise: Table | undefined;
  /** The flips of each series since its previous completed run, or why there is no flip. */
  flips: Table | string;
  /** The runs that did not complete. */
  incomplete: Table | undefined;
}

export function evalRows(
  { series }: EvalSummary,
  mark: readonly string[],
  k: readonly number[] = [],
): EvalRows {
  return {
    latest: latestTable(series, mark, k),
    warnings: series.flatMap(({ name, runs }) => {
      const warning = seriesEarlyStopWarning(runs);
      return warning ? [`${name}: ${warning}`] : [];
    }),
    usage: usageTable(series),
    metrics: metricTable(series),
    pairwise: pairwiseTable(series),
    flips: flipsTable(series),
    incomplete: incompleteTable(series),
  };
}

function latestTable(
  series: readonly SeriesSummary[],
  mark: readonly string[],
  k: readonly number[],
): Table {
  const changes = series.map(({ runs }) => changesText(runs.filter((run) => run.completed)));
  // The column is there when a series of the eval has a change in the window.
  const changeColumn = changes.some((text) => text !== '');
  const left = (count: number): Align[] => Array.from({ length: count }, () => 'left');
  return {
    type: 'table',
    header: [
      'Series',
      ...mark,
      'Runs',
      'Cases',
      'Case pass rate (95% CI)',
      'Trial pass rate (95% CI)',
      ...k.flatMap((value) => [`pass@${value}`, `pass^${value}`]),
      'Trend',
      'Error trials',
      'Mean trial',
      'Latest run (UTC)',
      ...(changeColumn ? ['Changes in the window'] : []),
    ],
    align: [
      ...left(1 + mark.length),
      'right',
      'left',
      'right',
      'right',
      ...k.flatMap((): Align[] => ['right', 'right']),
      'left',
      'right',
      'right',
      ...left(changeColumn ? 2 : 1),
    ],
    rows: series.map((item, index) => [
      ...latestCells(item, mark, k),
      ...(changeColumn ? [changes[index] || '–'] : []),
    ]),
  };
}

function latestCells(
  { name, runs, passK }: SeriesSummary,
  mark: readonly string[],
  k: readonly number[],
): Inline[] {
  const completed = runs.filter((run) => run.completed);
  const incomplete = runs.length - completed.length;
  const count = `${completed.length}${incomplete > 0 ? ` (+${incomplete} incomplete)` : ''}`;
  const latest = completed.at(-1);
  if (!latest) {
    const empty = [
      '–',
      '–',
      '–',
      ...k.flatMap(() => ['not computed: no completed run', 'not computed: no completed run']),
      '',
      '–',
      '–',
      'no completed run',
    ];
    return [seriesSpan(name), ...mark.map(() => '–'), count, ...empty];
  }
  return [
    seriesSpan(name),
    ...mark.map((labelName) => label(latest.labels, labelName) || '-'),
    count,
    outcomesText(latest),
    rateSpan(
      latest.casePassRate,
      'cases',
      latest.casePassRate?.n ?? 0,
      latest.trialPassRate?.n ?? 0,
    ),
    rateSpan(
      latest.trialPassRate,
      'trials',
      latest.casePassRate?.n ?? 0,
      latest.trialPassRate?.n ?? 0,
    ),
    ...k.flatMap((_, index) => {
      const estimate = passK?.[index];
      if (!estimate || estimate.passAtK === null || estimate.passHatK === null) {
        const reason = estimate?.reason ?? 'no completed run';
        const counts =
          estimate?.included != null && estimate.excluded !== null
            ? ` (${estimate.included} cases; ${estimate.excluded} left out)`
            : '';
        return [`not computed: ${reason}${counts}`, `not computed: ${reason}${counts}`];
      }
      const counts = ` (${estimate.included} cases, ${estimate.trials} trials; ${estimate.excluded} left out)`;
      return [`${percent(estimate.passAtK)}${counts}`, `${percent(estimate.passHatK)}${counts}`];
    }),
    { text: sparkline(completed), mark: 'code' },
    String(latest.errors),
    durationText(latest.meanTrialMs),
    latestRunText(latest),
  ];
}

/** The name of a series; HTML adds its color key. */
function seriesSpan(name: string): Span {
  return { text: name, mark: 'series' };
}

/** `85.0% (78.1–90.2%)`, or `–` without a rate; HTML adds the passed and the counted ones. */
function rateSpan(
  rate: RateEstimate | null,
  unit: 'cases' | 'trials',
  cases: number,
  trials: number,
): Inline {
  return rate
    ? {
        text: `${rateText(rate)} (${cases} cases, ${trials} trials)`,
        mark: { rate, unit, cases, trials },
      }
    : rateText(rate);
}

/** `3 pass, 1 error`: the number of cases of each outcome, or `no cases`. */
export function outcomesText({ outcomes }: HistoryRun): Inline {
  const counts = CASE_OUTCOMES.filter((outcome) => outcomes[outcome] > 0).map(
    (outcome): Span => ({ text: `${outcomes[outcome]} ${outcome}`, mark: { outcome } }),
  );
  if (counts.length === 0) return 'no cases';
  return counts.flatMap((count, index) => (index === 0 ? [count] : [', ', count]));
}

/** One block per run, from ▁ (0%) to █ (100%); `·` for a run without a counted trial. */
function sparkline(runs: readonly SeriesRun[]): string {
  return runs
    .map(({ trialPassRate }) =>
      trialPassRate ? BLOCKS.charAt(Math.round(trialPassRate.rate * (BLOCKS.length - 1))) : '·',
    )
    .join('');
}

function durationText(ms: number | null): string {
  if (ms === null) return '–';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return ms < 60_000 ? `${(ms / 1000).toFixed(1)} s` : `${(ms / 60_000).toFixed(1)} min`;
}

/** The start time and commit, and a warning when the run does not compare with the run before. */
function latestRunText(run: SeriesRun): Inline {
  const commit = label(run.labels, 'commit') ? [` · ${commitText(run.labels)}`] : [];
  return [
    { text: timeText(run.time), mark: { run: run.runId } },
    ...commit,
    ...breakTexts(run).map((text) => ` · ⚠ ${text}`),
  ];
}

/** `policy changed: trials 3 → 5 at 2026-10-31 14:40; prompt changed to p@2 at …`, or empty. */
function changesText(runs: readonly SeriesRun[]): string {
  return runs
    .flatMap((run) => changeTexts(run).map((change) => `${change} at ${timeText(run.time)}`))
    .join('; ');
}

function usageTable(series: readonly SeriesSummary[]): Table | undefined {
  const usages = series.map((item) => ({
    name: item.name,
    usage: seriesUsage(item),
    context: evalText(item.runs[0]?.evalName ?? '', item.key),
  }));
  type Usage = (typeof usages)[number];
  const columns = [
    { heading: 'Tokens in', value: ({ usage }: Usage) => usage.tokens?.input ?? null },
    { heading: 'Tokens out', value: ({ usage }: Usage) => usage.tokens?.output ?? null },
    { heading: 'Cached', value: ({ usage }: Usage) => usage.tokens?.cached ?? null },
    { heading: 'Reasoning', value: ({ usage }: Usage) => usage.tokens?.reasoning ?? null },
    { heading: 'Cost (USD)', value: ({ usage }: Usage) => usage.cost ?? null },
    {
      heading: 'Judge share',
      value: ({ usage, context }: Usage) => judgeShareText(usage, context),
    },
  ].filter((column) => usages.some((item) => column.value(item) !== null));
  if (columns.length === 0) return undefined;
  return {
    type: 'table',
    header: ['Series', ...columns.map(({ heading }) => heading)],
    align: ['left', ...columns.map((): Align => 'right')],
    rows: usages.map((item) => [
      seriesSpan(item.name),
      ...columns.map((column) => {
        const value = column.value(item);
        if (value === null) return 'unknown';
        return typeof value === 'number' ? numberText(value) : value;
      }),
    ]),
  };
}

function metricTable(series: readonly SeriesSummary[]): Table | undefined {
  const rows = series.flatMap(({ name, runs }) => {
    const means = Object.entries(metricMeans(runs.filter((run) => run.completed)));
    if (means.length === 0) return [];
    const text = means.map(([metric, value]) => `${metric}: ${numberText(value)}`).join('; ');
    return [[seriesSpan(name), text]];
  });
  if (rows.length === 0) return undefined;
  return { type: 'table', header: ['Series', 'Metric means'], align: ['left', 'left'], rows };
}

function pairwiseTable(series: readonly SeriesSummary[]): Table | undefined {
  const rows = series.flatMap(({ name, pairwise }) => {
    return (pairwise ?? []).map((item) => [
      seriesSpan(name),
      `${item.name}@${item.version}`,
      ...pairwiseCells(item),
    ]);
  });
  if (rows.length === 0) return undefined;
  return {
    type: 'table',
    header: ['Series', 'Scorer', ...PAIRWISE_HEADERS],
    align: ['left', 'left', 'right', 'right', 'right', 'right', 'right', 'right', 'right'],
    rows,
  };
}

/** At most 20 flips of each series, and one more row that counts the rest. */
function flipsTable(series: readonly SeriesSummary[]): Table | string {
  const compared = series.filter(({ flips }) => flips !== null);
  if (compared.length === 0) return 'No series has two completed runs to compare.';
  const outcome = (record: CaseRecord): Span => ({
    text: caseText(record),
    mark: { outcome: record.outcome },
  });
  const rows = compared.flatMap(({ name, flips }) => {
    const cases = flips?.cases ?? [];
    const shown: Inline[][] = cases
      .slice(0, MAX_FLIP_ROWS)
      .map((flip) => [
        seriesSpan(name),
        flip.caseId,
        outcome(flip.previous),
        outcome(flip.latest),
        shortText(flip.latest.reason ?? ''),
      ]);
    const more = cases.length - shown.length;
    return more > 0 ? [...shown, [seriesSpan(name), `… ${more} more`, '', '', '']] : shown;
  });
  if (rows.length === 0) return 'No flips since the previous completed run of each series.';
  return {
    type: 'table',
    header: ['Series', 'Case', 'Previous', 'Latest', 'Reason (latest)'],
    align: ['left', 'left', 'left', 'left', 'left'],
    rows,
  };
}

function incompleteTable(series: readonly SeriesSummary[]): Table | undefined {
  const rows = series.flatMap(({ name, runs }) =>
    runs
      .filter((run) => !run.completed)
      .map((run): Inline[] => [
        seriesSpan(name),
        { text: timeText(run.time), mark: { run: run.runId } },
        run.runId,
        `${run.cases.length} of ${run.dataset.size}`,
      ]),
  );
  if (rows.length === 0) return undefined;
  return {
    type: 'table',
    header: ['Series', 'Started (UTC)', 'Run', 'Completed cases'],
    align: ['left', 'left', 'left', 'right'],
    rows,
  };
}

/** The file of a run as both reports show it: with `/` between its parts on every system. */
export function sourcePath(file: string): string {
  return file.split(sep).join('/');
}

/** True when the run does not compare with the previous completed run: its dataset or policy changed. */
export function breaksComparison(run: SeriesRun): boolean {
  return run.datasetChanged || run.policyChanges.length > 0;
}

/** Why the run does not compare: `dataset changed`, `policy changed: trials 3 → 5`. */
export function breakTexts(run: SeriesRun): string[] {
  const policy = run.policyChanges.map(
    ({ field, previous, latest }) =>
      `${field} ${policyValueText(previous)} → ${policyValueText(latest)}`,
  );
  return [
    ...(run.datasetChanged ? ['dataset changed'] : []),
    ...(policy.length > 0 ? [`policy changed: ${policy.join(', ')}`] : []),
  ];
}

/** The changes since the previous completed run: the breaks, then `prompt changed to p@2`. */
export function changeTexts(run: SeriesRun): string[] {
  return [...breakTexts(run), ...run.labelChanges.map(labelChangeText)];
}

/** `prompt changed to p@2`. */
export function labelChangeText({ label: name, latest }: LabelChange): string {
  return `${name} changed to ${latest}`;
}

/** One sentence each: what the report covers, how runs make series, and the window. */
export function overviewText(summary: HistorySummary): string[] {
  const { evals, by, since, last } = summary;
  const runs = summaryRuns(summary);
  const incomplete = runs.filter((run) => !run.completed).length;
  const times = runs.map((run) => Date.parse(run.time));
  const range =
    times.length === 0
      ? ''
      : `, from ${timeText(new Date(Math.min(...times)).toISOString())} to ${timeText(new Date(Math.max(...times)).toISOString())} UTC`;
  const window = [
    since === null ? '' : `runs that started at or after ${timeText(since)} UTC`,
    last === null ? '' : `the latest ${plural(last, 'run')} per series`,
  ].filter(Boolean);
  return [
    `${plural(evals.length, 'eval')}, ${plural(runs.length, 'run')}${incomplete > 0 ? ` (${incomplete} incomplete)` : ''}${range}.`,
    by.length === 0 ? 'One series per eval.' : `Series by ${by.join(' · ')}.`,
    ...(window.length > 0 ? [`Window: ${window.join(', ')}.`] : []),
  ];
}
