import { describeValue } from '@trialkit/core/util';
import { type Block, writeMarkdown, writeText } from './document.js';
import {
  caseText,
  evalText,
  percent,
  plural,
  shortCommit,
  shortHashes,
  signedPoints,
  timeText,
} from './format.js';
import type {
  CaseFlip,
  Comparison,
  Difference,
  EvalComparison,
  NotCompared,
  PassRates,
  RateEstimate,
  RunRef,
} from './types.js';

/** Per eval, the flips that get a table row; one more row counts the rest. */
const MAX_FLIP_ROWS = 20;
/** The case ids that a sentence lists; one more word counts the rest. */
const MAX_LISTED_IDS = 5;

/**
 * Writes a comparison as plain text (the default) or as GitHub-flavored Markdown, for a pull
 * request comment or `$GITHUB_STEP_SUMMARY`. JSON is `JSON.stringify(comparison)`.
 */
export function renderComparison(
  comparison: Comparison,
  format: 'text' | 'markdown' = 'text',
): string {
  if (format !== 'text' && format !== 'markdown') {
    throw new RangeError(
      `renderComparison: format must be "text" or "markdown", got ${describeValue(format)}`,
    );
  }
  const blocks = comparisonBlocks(comparison);
  return format === 'markdown' ? writeMarkdown(blocks) : writeText(blocks);
}

function comparisonBlocks({ by, evals, notCompared }: Comparison): Block[] {
  return [
    { type: 'heading', level: 1, text: 'trialkit compare' },
    { type: 'paragraph', text: summaryText(evals, by) },
    ...evals.flatMap(evalBlocks),
    ...notComparedBlocks(notCompared),
  ];
}

/** One paragraph: how many evals were compared and regressed, how the runs were paired, and how to read the changes. */
function summaryText(evals: readonly EvalComparison[], by: readonly string[]): string {
  const pairing =
    by.length === 0
      ? 'Runs are paired by eval name.'
      : `Runs are paired by eval name and by the ${by.length === 1 ? 'label' : 'labels'} ${by.join(', ')}.`;
  if (evals.length === 0) {
    return `Nothing was compared: no eval has a completed run in both base and head with a case in both. ${pairing}`;
  }
  const regressed = evals.filter(({ regression }) => regression).length;
  const verdict = regressed === 0 ? 'no regression' : `${regressed} with a regression`;
  return `${plural(evals.length, 'eval')} compared; ${verdict}. ${pairing} A change is head minus base, in percentage points (pp), with its 95% interval.`;
}

function evalBlocks(comparison: EvalComparison): Block[] {
  const { name, key, base, head, differences, cases, flips } = comparison;
  const labels = differences.filter(({ kind }) => kind === 'label');
  const warnings = differences.filter(({ kind }) => kind !== 'label');
  return [
    { type: 'heading', level: 2, text: evalText(name, key) },
    { type: 'paragraph', text: verdictText(comparison) },
    { type: 'list', items: [runText('Base', base), runText('Head', head), ...labelsText(labels)] },
    ...warningBlocks(warnings),
    ...casesBlocks(cases),
    ...flipBlocks(flips),
    ...rateBlocks(comparison),
  ];
}

/** `Regression: 2 cases changed from pass to fail or error; …` or `No regression.` */
function verdictText({ regression, rates, head }: EvalComparison): string {
  if (!regression) return 'No regression.';
  const { change } = rates.trials;
  const reasons = [
    ...(regression.cases > 0
      ? [`${plural(regression.cases, 'case')} changed from pass to fail or error`]
      : []),
    ...(regression.trialPassRate && change
      ? [
          `the trial pass rate changed by ${signedPoints(change.difference)} pp (95% CI ${signedPoints(change.low)} to ${signedPoints(change.high)})`,
        ]
      : []),
    ...(regression.stoppedEarly
      ? [`the head run stopped early${head.stoppedBy ? ` (${head.stoppedBy})` : ''}`]
      : []),
  ];
  return `Regression: ${reasons.join('; ')}.`;
}

/** `Base: run 3f2a…, started 2026-10-30 10:00 UTC, the latest completed of 3 runs, stopped early (tokenBudget)` */
function runText(side: string, { runId, time, runs, stoppedBy }: RunRef): string {
  const latest = runs > 1 ? `, the latest completed of ${runs} runs` : '';
  const stopped = stoppedBy === undefined ? '' : `, stopped early (${stoppedBy})`;
  return `${side}: run ${runId}, started ${timeText(time)} UTC${latest}${stopped}`;
}

/** One list item for the labels that differ, or none. */
function labelsText(labels: readonly Difference[]): string[] {
  if (labels.length === 0) return [];
  const changes = labels.map(({ name, base, head }) => {
    const short = name === 'commit' ? shortCommit : (value: string) => value;
    return `${name} ${short(base)} → ${short(head)}`;
  });
  return [`Labels that differ: ${changes.join('; ')}`];
}

/** The differences that make the pass rates or the outcomes of the two runs not comparable. */
function warningBlocks(warnings: readonly Difference[]): Block[] {
  if (warnings.length === 0) return [];
  return [
    { type: 'paragraph', text: '⚠ The runs may not compare:' },
    {
      type: 'list',
      items: warnings.map(
        ({ kind, name, base, head }) =>
          `${kind} ${name}: ${shortHashes(base)} → ${shortHashes(head)}`,
      ),
    },
  ];
}

/** The cases that only one run has, and the cases that the rates leave out. */
function casesBlocks({ onlyBase, onlyHead, uncounted }: EvalComparison['cases']): Block[] {
  const sentences = [
    ...(onlyBase.length > 0 ? [`Cases in the base run only: ${idsText(onlyBase)}.`] : []),
    ...(onlyHead.length > 0 ? [`Cases in the head run only: ${idsText(onlyHead)}.`] : []),
    ...(uncounted.length > 0
      ? [
          `Cases that did not pass or fail in both runs, so the rates leave them out: ${idsText(uncounted)}.`,
        ]
      : []),
  ];
  return sentences.length === 0 ? [] : [{ type: 'paragraph', text: sentences.join(' ') }];
}

function idsText(ids: readonly string[]): string {
  const more = ids.length - MAX_LISTED_IDS;
  return more > 0 ? `${ids.slice(0, MAX_LISTED_IDS).join(', ')}, … ${more} more` : ids.join(', ');
}

function flipBlocks(flips: readonly CaseFlip[]): Block[] {
  if (flips.length === 0) return [{ type: 'paragraph', text: 'No case changed outcome.' }];
  const rows = flips
    .slice(0, MAX_FLIP_ROWS)
    .map(({ caseId, base, head, kind }) => [caseId, caseText(base), caseText(head), kind]);
  const more = flips.length - rows.length;
  return [
    {
      type: 'paragraph',
      text: `${plural(flips.length, 'case')} changed outcome (outcome, passed / counted trials), regressions first:`,
    },
    {
      type: 'table',
      header: ['Case', 'Base', 'Head', 'Kind'],
      align: ['left', 'left', 'left', 'left'],
      rows: more > 0 ? [...rows, [`… ${more} more`, '', '', '']] : rows,
    },
  ];
}

function rateBlocks({ cases, rates, tags }: EvalComparison): Block[] {
  const counted = cases.compared - cases.uncounted.length;
  if (counted === 0) {
    return [
      {
        type: 'paragraph',
        text: 'No case passed or failed in both runs, so there are no pass rates to compare.',
      },
    ];
  }
  const scopes = [
    { scope: 'All cases', rates },
    ...tags.map((tag) => ({ scope: `Tag ${tag.tag}`, rates: tag })),
  ];
  return [
    {
      type: 'paragraph',
      text: `Trial pass rate (passed / counted trials), over the ${plural(counted, 'case')} that passed or failed in both runs:`,
    },
    rateTable(scopes, 'trials'),
    { type: 'paragraph', text: 'Case pass rate (passed / counted cases):' },
    rateTable(scopes, 'cases'),
  ];
}

function rateTable(
  scopes: readonly { scope: string; rates: PassRates }[],
  measure: keyof PassRates,
): Block {
  const cell = (rate: RateEstimate | null) =>
    rate ? `${percent(rate.rate)} (${rate.passes}/${rate.n})` : '–';
  return {
    type: 'table',
    header: ['Scope', 'Base', 'Head', 'Change (95% CI)'],
    align: ['left', 'right', 'right', 'right'],
    rows: scopes.map(({ scope, rates }) => {
      const { base, head, change } = rates[measure];
      const changeCell = change
        ? `${signedPoints(change.difference)} pp (${signedPoints(change.low)} to ${signedPoints(change.high)})`
        : '–';
      return [scope, cell(base), cell(head), changeCell];
    }),
  };
}

function notComparedBlocks(notCompared: readonly NotCompared[]): Block[] {
  if (notCompared.length === 0) return [];
  return [
    { type: 'heading', level: 2, text: 'Not compared' },
    { type: 'list', items: notCompared.map(notComparedText) },
  ];
}

/**
 * `triage: no run in base`, `broken: no run in head completed`, `stable: no case is in both runs
 * (only in base: a; only in head: b)`. An eval with `by` labels gets its values: `triage · gpt-5.2`.
 */
export function notComparedText({ name, key, base, head, cases }: NotCompared): string {
  const sides = [
    ['base', base],
    ['head', head],
  ] as const;
  const problems = sides.flatMap(([side, state]) => {
    if (state === 'none') return [`no run in ${side}`];
    return state === 'incomplete' ? [`no run in ${side} completed`] : [];
  });
  return `${evalText(name, key)}: ${[...problems, ...(cases ? [noCaseText(cases)] : [])].join('; ')}`;
}

function noCaseText({ onlyBase, onlyHead }: NonNullable<NotCompared['cases']>): string {
  const ids = [
    ...(onlyBase.length > 0 ? [`only in base: ${idsText(onlyBase)}`] : []),
    ...(onlyHead.length > 0 ? [`only in head: ${idsText(onlyHead)}`] : []),
  ];
  return `no case is in both runs${ids.length > 0 ? ` (${ids.join('; ')})` : ''}`;
}
