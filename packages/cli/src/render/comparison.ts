import { describeValue } from '@trialkit/core/util';
import {
  caseText,
  evalText,
  percent,
  plural,
  shortCommit,
  shortHashes,
  signedPoints,
  timeText,
} from '../format.js';
import { byText } from '../model/config.js';
import { trialRateFell, unpairedRegression } from '../model/gate.js';
import type {
  CaseFlip,
  CheckFlip,
  Comparison,
  Difference,
  EvalComparison,
  GateRule,
  NotCompared,
  PassRates,
  RunRef,
} from '../model/types.js';
import { numberText } from '../model/usage.js';
import { earlyStopWarning } from '../rates.js';
import type { RateEstimate } from '../read/types.js';
import { type Block, writeMarkdown, writeText } from './document.js';
import { MAX_FLIP_ROWS } from './limits.js';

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

function comparisonBlocks({ by, gate, evals, notCompared }: Comparison): Block[] {
  return [
    { type: 'heading', level: 1, text: 'trialkit compare' },
    { type: 'paragraph', text: summaryText(evals, notCompared, by) },
    ...evals.flatMap((comparison) => evalBlocks(comparison, gate)),
    ...notComparedBlocks(notCompared),
  ];
}

/** One paragraph: how many evals were compared and regressed, how the runs were paired, and how to read the changes. */
function summaryText(
  evals: readonly EvalComparison[],
  notCompared: readonly NotCompared[],
  by: readonly string[],
): string {
  const pairing =
    by.length === 0
      ? 'Runs are paired by eval name.'
      : `Runs are paired by eval name and by ${byText(by)}.`;
  const failures = notCompared.filter(unpairedRegression).length;
  const extra = failures > 0 ? ` ${plural(failures, 'uncompared series')} failed the gate.` : '';
  if (evals.length === 0) {
    return `Nothing was compared: no eval has a completed run in both base and head with a case that passed or failed in both runs.${extra} ${pairing}`;
  }
  const regressed = evals.filter(({ regression }) => regression).length;
  const verdict =
    regressed === 0 ? 'none with a compared regression' : `${regressed} with a regression`;
  const shownVerdict = regressed === 0 && failures === 0 ? 'no regression' : verdict;
  return `${plural(evals.length, 'eval')} compared; ${shownVerdict}.${extra} ${pairing} A change is head minus base, in percentage points (pp), with its 95% interval.`;
}

function evalBlocks(comparison: EvalComparison, gate: GateRule): Block[] {
  const { name, key, base, head, differences, cases, flips, checkFlips } = comparison;
  const labels = differences.filter(({ kind }) => kind === 'label');
  const configs = differences.filter(({ kind }) => kind === 'config');
  const warnings = differences.filter(({ kind }) => kind !== 'label' && kind !== 'config');
  return [
    { type: 'heading', level: 2, text: evalText(name, key) },
    { type: 'paragraph', text: verdictText(comparison, gate) },
    {
      type: 'list',
      items: [
        runText('Base', base),
        runText('Head', head),
        ...configText(configs),
        ...labelsText(labels),
      ],
    },
    ...warningBlocks(warnings),
    ...casesBlocks(cases),
    ...flipBlocks(flips, trialRateFell(comparison.rates)),
    ...checkFlipBlocks(checkFlips),
    ...checkSidesBlocks(comparison.checksOnlyBase, comparison.checksOnlyHead),
    ...rateBlocks(comparison),
    ...valueBlocks('Usage', comparison.usage),
    ...valueBlocks('Trial metric means', comparison.metrics),
  ];
}

function valueBlocks(title: string, values: EvalComparison['usage']): Block[] {
  if (values === undefined) return [];
  const shown = (value: number | null) => (value === null ? 'unknown' : numberText(value));
  return [
    { type: 'paragraph', text: `${title} (head minus base):` },
    {
      type: 'table',
      header: ['Name', 'Base', 'Head', 'Change'],
      align: ['left', 'right', 'right', 'right'],
      rows: Object.entries(values).map(([name, value]) => [
        name,
        shown(value.base),
        shown(value.head),
        shown(value.change),
      ]),
    },
  ];
}

/** `Regression: 1 case tagged regression changed from pass to fail or error (b); …` or `No regression.` */
function verdictText(comparison: EvalComparison, gate: GateRule): string {
  if (!comparison.regression) return 'No regression.';
  return `Regression: ${regressionText(comparison, gate)}.`;
}

/**
 * The reasons that an eval regressed, in one text: `1 case tagged regression changed from pass to
 * fail or error (b); 2 cases ended in error in head (c, d); the trial pass rate changed by -66.7 pp
 * (95% CI -80.8 to -45.5)`. Empty for an eval that did not regress.
 */
export function regressionText(
  { regression, rates, head, cases: caseSet, checkFlips }: EvalComparison,
  { flips }: GateRule,
): string {
  if (!regression) return '';
  const { change } = rates.trials;
  const { cases, errored, checks, removed = [], partial } = regression;
  const changedChecks = checks.filter((name) =>
    checkFlips.some((check) => check.name === name && check.kind === 'regression'),
  );
  const missingChecks = checks.filter((name) => !changedChecks.includes(name));
  const worse = 'changed from pass to fail or error';
  // A rule that covers some tags names them. `all` covers every case, so it needs no words.
  const tagged = typeof flips === 'string' ? '' : `tagged ${flips.join(' or ')} `;
  const reasons = [
    ...(cases.length > 0
      ? [`${plural(cases.length, 'case')} ${tagged}${worse} (${idsText(cases)})`]
      : []),
    ...(errored.length > 0
      ? [`${plural(errored.length, 'case')} ended in error in head (${idsText(errored)})`]
      : []),
    ...coverageReasons(removed, caseSet.onlyBase, tagged),
    ...(changedChecks.length > 0
      ? [`${plural(changedChecks.length, 'set check')} ${worse} (${idsText(changedChecks)})`]
      : []),
    ...lostCheckReasons(missingChecks),
    ...(regression.trialPassRate && change
      ? [
          `the trial pass rate changed by ${signedPoints(change.difference)} pp (95% CI ${signedPoints(change.low)} to ${signedPoints(change.high)})`,
        ]
      : []),
    ...(regression.stoppedEarly
      ? [`the head run stopped early${head.stoppedBy ? ` (${head.stoppedBy})` : ''}`]
      : []),
    ...(partial ? [`${partial.ran} of ${partial.size} cases ran in head`] : []),
    ...(regression.cost
      ? [
          regression.cost.actual === null
            ? `head cost is unknown (limit ${numberText(regression.cost.limit)} USD)`
            : `head cost ${numberText(regression.cost.actual)} USD exceeds ${numberText(regression.cost.limit)} USD`,
        ]
      : []),
  ];
  return reasons.join('; ');
}
function coverageReasons(
  removed: readonly string[],
  onlyBase: readonly string[],
  tagged: string,
): string[] {
  const absent = removed.filter((id) => onlyBase.includes(id));
  const lost = removed.filter((id) => !onlyBase.includes(id));
  const reasons: string[] = [];
  if (absent.length)
    reasons.push(`${plural(absent.length, 'case')} ${tagged}removed (${idsText(absent)})`);
  if (lost.length) {
    const possessive = lost.length === 1 ? 'its' : 'their';
    reasons.push(
      `${plural(lost.length, 'case')} ${tagged}lost ${possessive} verdict (${idsText(lost)})`,
    );
  }
  return reasons;
}

function lostCheckReasons(checks: readonly string[]): string[] {
  if (checks.length === 0) return [];
  const possessive = checks.length === 1 ? 'its' : 'their';
  return [`${plural(checks.length, 'set check')} lost ${possessive} verdict (${idsText(checks)})`];
}

/** `Base: run 3f2a…, started 2026-10-30 10:00 UTC, the latest completed of 3 runs, stopped early (tokenBudget)` */
function runText(side: string, { runId, time, runs, stoppedBy }: RunRef): string {
  const latest = runs > 1 ? `, the latest completed of ${runs} runs` : '';
  const stopped = stoppedBy === undefined ? '' : `, stopped early (${stoppedBy})`;
  return `${side}: run ${runId}, started ${timeText(time)} UTC${latest}${stopped}`;
}

/** One list item for the config fields that differ, or none: `Config that differs: model: a → b · effort: low → high`. */
function configText(changes: readonly Difference[]): string[] {
  if (changes.length === 0) return [];
  const fields = changes.map(({ name, base, head }) => `${name}: ${base} → ${head}`);
  return [`Config that differs: ${fields.join(' · ')}`];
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

/** The cases that only one run has, the cases whose input changed, and the cases that the rates leave out. */
function casesBlocks({
  onlyBase,
  onlyHead,
  inputChanged,
  uncounted,
}: EvalComparison['cases']): Block[] {
  const sentences = [
    ...(onlyBase.length > 0 ? [`Cases in the base run only: ${idsText(onlyBase)}.`] : []),
    ...(onlyHead.length > 0 ? [`Cases in the head run only: ${idsText(onlyHead)}.`] : []),
    ...(inputChanged.length > 0
      ? [`Cases whose input changed, so they are not compared: ${idsText(inputChanged)}.`]
      : []),
    ...(uncounted.length > 0
      ? [
          `Cases that did not pass or fail in both runs, so the rates leave them out: ${idsText(uncounted)}.`,
        ]
      : []),
  ];
  return sentences.length === 0 ? [] : [{ type: 'paragraph', text: sentences.join(' ') }];
}

/** The first few ids (or hashes) of a list, joined by commas; one more word counts the rest. */
export function idsText(ids: readonly string[]): string {
  const more = ids.length - MAX_LISTED_IDS;
  return more > 0 ? `${ids.slice(0, MAX_LISTED_IDS).join(', ')}, … ${more} more` : ids.join(', ');
}

/**
 * The cases that changed outcome. A `flipped` case does not fail the gate. Its row says `within
 * noise` when the trial pass rate did not fall for sure (`fell`).
 */
function flipBlocks(flips: readonly CaseFlip[], fell: boolean): Block[] {
  if (flips.length === 0) return [{ type: 'paragraph', text: 'No case changed outcome.' }];
  const rows = flips
    .slice(0, MAX_FLIP_ROWS)
    .map(({ caseId, base, head, kind }) => [
      caseId,
      caseText(base),
      caseText(head),
      kind === 'flipped' && !fell ? 'flipped, within noise' : kind,
    ]);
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

/** The set checks that changed outcome, or nothing. */
function checkFlipBlocks(flips: readonly CheckFlip[]): Block[] {
  if (flips.length === 0) return [];
  return [
    {
      type: 'paragraph',
      text: `${plural(flips.length, 'set check')} changed outcome, regressions first:`,
    },
    {
      type: 'table',
      header: ['Set check', 'Base', 'Head', 'Kind'],
      align: ['left', 'left', 'left', 'left'],
      rows: flips.map(({ name, base, head, kind }) => [name, base.outcome, head.outcome, kind]),
    },
  ];
}
function checkSidesBlocks(onlyBase: string[] = [], onlyHead: string[] = []): Block[] {
  return [
    ...(onlyBase.length
      ? [{ type: 'paragraph' as const, text: `Set checks in base only: ${idsText(onlyBase)}.` }]
      : []),
    ...(onlyHead.length
      ? [{ type: 'paragraph' as const, text: `Set checks in head only: ${idsText(onlyHead)}.` }]
      : []),
  ];
}

function rateBlocks({ cases, rates, tags, base, head }: EvalComparison): Block[] {
  const counted = cases.compared - cases.uncounted.length;
  if (counted === 0) {
    return [
      {
        type: 'paragraph',
        text: 'No case passed or failed in both runs, so there are no pass rates to compare.',
      },
    ];
  }
  const warning = earlyStopWarning(base.policy) ?? earlyStopWarning(head.policy);
  const scopes = [
    { scope: 'All cases', rates },
    ...tags.map((tag) => ({ scope: `Tag ${tag.tag}`, rates: tag })),
  ];
  return [
    ...(warning ? [{ type: 'paragraph' as const, text: warning }] : []),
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
 * (only in base: a; only in head: b)`, `edited: no case is in both runs with the same input (input
 * changed: a, b)`, `errors: no case passed or failed in both runs (in both runs: a, b)`. An eval
 * with `by` labels gets its values: `triage · gpt-5.2`.
 */
export function notComparedText({
  name,
  key,
  base,
  head,
  headStoppedBy,
  headPartial,
  cases,
  checksOnlyBase,
  checksOnlyHead,
  cost,
}: NotCompared): string {
  const sides = [
    ['base', base],
    ['head', head],
  ] as const;
  const problems = sides.flatMap(([side, state]) => {
    if (state === 'none') return [`no run in ${side}`];
    return state === 'incomplete' ? [`no run in ${side} completed`] : [];
  });
  if (headStoppedBy !== undefined) problems.push(`head run stopped early (${headStoppedBy})`);
  if (headPartial) problems.push(`${headPartial.ran} of ${headPartial.size} cases ran in head`);
  const checks = [
    ...(checksOnlyBase?.length ? [`set checks only in base: ${idsText(checksOnlyBase)}`] : []),
    ...(checksOnlyHead?.length ? [`set checks only in head: ${idsText(checksOnlyHead)}`] : []),
  ];
  const costText: string[] = [];
  if (cost?.actual === null) {
    const source = cost.runId ? `run ${cost.runId}` : 'no completed run';
    costText.push(`head cost is unknown (${source})`);
  } else if (cost) {
    costText.push(`head cost ${numberText(cost.actual)} USD exceeds ${numberText(cost.limit)} USD`);
  }
  return `${evalText(name, key)}: ${[...problems, ...(cases ? [noCaseText(cases)] : []), ...checks, ...costText].join('; ')}`;
}

function noCaseText({
  uncounted,
  inputChanged,
  onlyBase,
  onlyHead,
}: NonNullable<NotCompared['cases']>): string {
  const ids = [
    ...(uncounted.length > 0 ? [`in both runs: ${idsText(uncounted)}`] : []),
    ...(inputChanged.length > 0 ? [`input changed: ${idsText(inputChanged)}`] : []),
    ...(onlyBase.length > 0 ? [`only in base: ${idsText(onlyBase)}`] : []),
    ...(onlyHead.length > 0 ? [`only in head: ${idsText(onlyHead)}`] : []),
  ];
  const same = inputChanged.length > 0 ? ' with the same input' : '';
  const lead = uncounted.length > 0 ? 'passed or failed in both runs' : `is in both runs${same}`;
  return `no case ${lead}${ids.length > 0 ? ` (${ids.join('; ')})` : ''}`;
}
