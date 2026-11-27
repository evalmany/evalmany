import { percent, plural } from '@trialkit/core/internal';
import { describeValue } from '@trialkit/core/util';
import { caseText, evalText, shortCommit, shortHashes, signedPoints, timeText } from '../format.js';
import { byText } from '../model/config.js';
import { unpairedRegression } from '../model/gate.js';
import type {
  CaseFlip,
  CheckFlip,
  Comparison,
  Coverage,
  Difference,
  EvalComparison,
  GateRule,
  NotCompared,
  PassKComparison,
  PassKValues,
  RunRef,
} from '../model/types.js';
import { numberText } from '../model/usage.js';
import { earlyStopWarning } from '../rates.js';
import { type Block, writeMarkdown, writeText } from './document.js';
import { MAX_FLIP_ROWS } from './limits.js';
import { PAIRWISE_HEADERS, PAIRWISE_NOTE, pairwiseCells } from './pairwise.js';

/** The case ids that a sentence lists; one more word counts the rest. */
const MAX_LISTED_IDS = 5;
/** A flipped case with a p-value at or below this is unlikely to have flipped by chance. */
const FLIP_ALPHA = 0.05;

/** Four relative machine epsilons allow for floating-point rounding at the exact cutoff. */
const FLIP_THRESHOLD = FLIP_ALPHA * (1 + 4 * Number.EPSILON);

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

function comparisonBlocks({ coverage, by, gate, evals, notCompared }: Comparison): Block[] {
  return [
    { type: 'heading', level: 1, text: 'trialkit compare' },
    { type: 'paragraph', text: `Total coverage: ${coverageText(coverage)}.` },
    {
      type: 'list',
      items: [...evals, ...notCompared].map(
        ({ name, key, coverage: item }) => `${evalText(name, key)}: ${coverageText(item)}.`,
      ),
    },
    { type: 'paragraph', text: summaryText(evals, notCompared, by) },
    ...evals.flatMap((comparison) => evalBlocks(comparison, gate)),
    ...notComparedBlocks(notCompared, gate),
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
  const names = notCompared.map(({ name, key }) => evalText(name, key)).join(', ');
  const count =
    notCompared.length > 0 ? ` ${notCompared.length} series not compared (${names}).` : '';
  const extra = failures > 0 ? ` ${failures} uncompared series failed the gate.` : '';
  const removed = notCompared.filter(({ allowedRemoval }) => allowedRemoval);
  const removals = removed.length
    ? ` Allowed removals: ${removed.map(({ name, key }) => evalText(name, key)).join(', ')}.`
    : '';
  if (evals.length === 0) {
    return `Nothing was compared: no eval has a completed run in both base and head with a case that passed or failed in both runs.${count}${extra}${removals} ${pairing}`;
  }
  const regressed = evals.filter(({ regression }) => regression).length;
  const verdict =
    regressed === 0 ? 'none with a compared regression' : `${regressed} with a regression`;
  const shownVerdict = regressed === 0 && failures === 0 ? 'no regression detected' : verdict;
  return `${plural(evals.length, 'eval')} compared; ${shownVerdict}.${count}${extra}${removals} ${pairing} A change is head minus base, in percentage points (pp), with its 95% interval.`;
}

function evalBlocks(comparison: EvalComparison, gate: GateRule): Block[] {
  const { name, key, base, head, differences, cases, flips, checkFlips } = comparison;
  const labels = differences.filter(({ kind }) => kind === 'label');
  const configs = differences.filter(({ kind }) => kind === 'config');
  const warnings = differences.filter(({ kind }) => kind !== 'label' && kind !== 'config');
  return [
    { type: 'heading', level: 2, text: evalText(name, key) },
    { type: 'paragraph', text: `Coverage: ${coverageText(comparison.coverage)}.` },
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
    ...flipBlocks(flips),
    ...checkFlipBlocks(checkFlips),
    ...checkSidesBlocks(comparison.checksOnlyBase, comparison.checksOnlyHead),
    ...rateBlocks(comparison),
    ...passKBlocks(comparison.passK),
    ...pairwiseBlocks(comparison.pairwise),
    ...valueBlocks('Usage', comparison.usage),
    ...valueBlocks('Trial metric means', comparison.metrics),
  ];
}

function pairwiseBlocks(results: EvalComparison['pairwise']): Block[] {
  if (!results?.length) return [];
  const missing = PAIRWISE_HEADERS.map(() => '–');
  const rows = results.flatMap(({ name, version, base, head, change }) => {
    const scorer = `${name}@${version}`;
    const before = [scorer, 'Base', ...(base ? pairwiseCells(base) : missing)];
    const after = [scorer, 'Head', ...(head ? pairwiseCells(head) : missing)];
    if (!change) return [before, after];
    const signed = (value: number) => `${value > 0 ? '+' : ''}${value}`;
    return [
      before,
      after,
      [
        scorer,
        'Change',
        signed(change.candidate),
        signed(change.baseline),
        signed(change.tie),
        signed(change.candidate + change.baseline + change.tie),
        `${signedPoints(change.candidateShare)} pp`,
        change.notWorseRate === null ? '–' : `${signedPoints(change.notWorseRate)} pp`,
        `${signed(change.orderFlips)} / ${signed(change.orderReported)}`,
      ],
    ];
  });
  return [
    { type: 'paragraph', text: `Pairwise verdicts (informational; no gate). ${PAIRWISE_NOTE}` },
    {
      type: 'table',
      header: ['Scorer', 'Side', ...PAIRWISE_HEADERS],
      align: ['left', 'left', 'right', 'right', 'right', 'right', 'right', 'right', 'right'],
      rows,
    },
    ...results.map(
      ({ name, version, comparedCases, baseExcluded, headExcluded, reason }): Block => ({
        type: 'paragraph',
        text: `${name}@${version}: ${comparedCases} shared scored cases, ${baseExcluded} base and ${headExcluded} head cases left out.${reason ? ` Not compared: ${reason}; each side shows its full run.` : ''}`,
      }),
    ),
  ];
}

function passKBlocks(estimates: EvalComparison['passK']): Block[] {
  if (estimates === undefined) return [];
  const rows = estimates.flatMap(({ k, included, excluded, base, head, change, reason }) => {
    const cases =
      included === null || excluded === null ? '–' : `${included} included; ${excluded} left out`;
    if (
      !(base && head && change) ||
      base.passAtK === null ||
      base.passHatK === null ||
      head.passAtK === null ||
      head.passHatK === null ||
      change.passAtK === null ||
      change.passHatK === null
    ) {
      const message = `not computed: ${reason ?? 'no eligible cases'}`;
      return [
        [`pass@${k}`, message, message, message, cases],
        [`pass^${k}`, message, message, message, cases],
      ];
    }
    return [
      [
        `pass@${k}`,
        `${percent(base.passAtK)} (${included} cases, ${base.trials} trials)`,
        `${percent(head.passAtK)} (${included} cases, ${head.trials} trials)`,
        `${signedPoints(change.passAtK)} pp`,
        cases,
      ],
      [
        `pass^${k}`,
        `${percent(base.passHatK)} (${included} cases, ${base.trials} trials)`,
        `${percent(head.passHatK)} (${included} cases, ${head.trials} trials)`,
        `${signedPoints(change.passHatK)} pp`,
        cases,
      ],
    ];
  });
  return [
    { type: 'paragraph', text: 'pass@k and pass^k (head minus base; no interval or gate):' },
    {
      type: 'table',
      header: ['Estimate', 'Base', 'Head', 'Change', 'Cases'],
      align: ['left', 'right', 'right', 'right', 'left'],
      rows,
    },
    ...estimates.flatMap(casePassKBlocks),
  ];
}

function casePassKBlocks({ k, cases }: PassKComparison): Block[] {
  if (cases.length === 0) return [];
  const cell = (values: PassKValues, measure: 'passAtK' | 'passHatK', change: boolean) => {
    const value = values[measure];
    if (value === null) return `not computed: ${values.reason}`;
    return change
      ? `${signedPoints(value)} pp`
      : `${percent(value)} (1 case, ${values.trials} trials)`;
  };
  return [
    { type: 'paragraph', text: `Per-case estimates for k=${k}:` },
    {
      type: 'table',
      header: ['Case', 'Estimate', 'Base', 'Head', 'Change'],
      align: ['left', 'left', 'right', 'right', 'right'],
      rows: cases.flatMap(({ caseId, base, head, change }) =>
        (['passAtK', 'passHatK'] as const).map((measure) => [
          caseId,
          measure === 'passAtK' ? `pass@${k}` : `pass^${k}`,
          cell(base, measure, false),
          cell(head, measure, false),
          cell(change, measure, true),
        ]),
      ),
    },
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

/** A verdict is evidence about the compared cases, not proof that smaller regressions are absent. */
function verdictText(comparison: EvalComparison, gate: GateRule): string {
  if (comparison.regression) return `Regression: ${regressionText(comparison, gate)}.`;
  const reason = comparison.rates.paired.reason;
  return [
    'No regression detected.',
    ...(gate.rate
      ? [
          reason
            ? `The paired rate rule did not run: ${reason}.`
            : 'The paired case interval can miss smaller regressions.',
        ]
      : []),
    ...unlikelyFlipsText(comparison.flips),
  ].join(' ');
}

function coverageText(coverage: Coverage): string {
  return `${coverage.compared} of ${coverage.baseline} baseline cases compared (${coverage.inputChanged} input changed, ${coverage.removed} removed, ${coverage.added} added, ${coverage.uncounted} uncounted)${coverage.accepted ? '; dataset change accepted' : ''}`;
}

/** The `flipped` cases whose own trials make chance unlikely: a fall of one case that no gate covers. */
function unlikelyFlipsText(flips: readonly CaseFlip[]): string[] {
  const ids = flips
    .filter(
      ({ kind, pValue }) => kind === 'flipped' && pValue !== undefined && pValue <= FLIP_THRESHOLD,
    )
    .map(({ caseId }) => caseId);
  if (ids.length === 0) return [];
  const verb = ids.length === 1 ? 'is' : 'are';
  return [
    `${plural(ids.length, 'flipped case')} ${verb} unlikely to be chance (p ≤ ${FLIP_ALPHA}; not gated): ${idsText(ids)}.`,
  ];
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
  const { change } = rates.paired;
  const { cases, checks, removed = [], partial } = regression;
  const errored = regression.errored.filter((id) => !cases.includes(id));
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
    ...(regression.coverage
      ? [
          `baseline coverage ${percent(regression.coverage.ratio)} is below ${percent(regression.coverage.minimum)}`,
        ]
      : []),
    ...(changedChecks.length > 0
      ? [`${plural(changedChecks.length, 'set check')} ${worse} (${idsText(changedChecks)})`]
      : []),
    ...lostCheckReasons(missingChecks),
    ...(regression.trialPassRate && change
      ? [
          `the paired case mean changed by ${signedPoints(change.difference)} pp (95% CI ${signedPoints(change.low)} to ${signedPoints(change.high)})`,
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
 * The cases that changed outcome. A `flipped` case does not fail the gate. With fixed trials in both
 * runs, a case that fell from pass to fail shows its p-value (`CaseFlip.pValue`): `within noise`
 * above 0.05, `unlikely by chance` at or below.
 */
function flipBlocks(flips: readonly CaseFlip[]): Block[] {
  if (flips.length === 0) return [{ type: 'paragraph', text: 'No case changed outcome.' }];
  const rows = flips
    .slice(0, MAX_FLIP_ROWS)
    .map((flip) => [flip.caseId, caseText(flip.base), caseText(flip.head), flipKindText(flip)]);
  const more = flips.length - rows.length;
  const tested = flips.some(({ pValue }) => pValue !== undefined);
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
    ...(tested
      ? [
          {
            type: 'paragraph' as const,
            text: 'p: the one-sided Fisher exact test of the passed and counted trials of the case, base against head, which needs fixed trials in both runs. It is the chance of a fall at least this large if the case did not change. A flipped case does not fail the gate, whatever its p.',
          },
        ]
      : []),
  ];
}

/** `flipped, within noise (p = 0.200)`: the kind of a flip, with its p-value when it has one. */
function flipKindText({ kind, pValue }: CaseFlip): string {
  if (pValue === undefined) return kind;
  const p = pValue < 0.001 ? 'p < 0.001' : `p = ${pValue.toFixed(3)}`;
  if (kind !== 'flipped') return `${kind} (${p})`;
  return pValue <= FLIP_THRESHOLD
    ? `flipped, unlikely by chance (${p})`
    : `flipped, within noise (${p})`;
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
  if (counted === 0)
    return [
      {
        type: 'paragraph',
        text: 'No case passed or failed in both runs, so there are no pass rates to compare.',
      },
    ];
  const warning = earlyStopWarning(base.policy) ?? earlyStopWarning(head.policy);
  const scopes = [
    { scope: 'All cases', rates },
    ...tags.map((tag) => ({ scope: `Tag ${tag.tag}`, rates: tag })),
  ];
  return [
    ...(warning ? [{ type: 'paragraph' as const, text: warning }] : []),
    ...(rates.paired.reason
      ? [
          {
            type: 'paragraph' as const,
            text: `The paired case interval is not computed: ${rates.paired.reason}. Other gate rules still apply.`,
          },
        ]
      : []),
    {
      type: 'paragraph',
      text: 'Paired mean case trial pass rate (equal case weights; 95% interval for new cases, not trial noise):',
    },
    {
      type: 'table',
      header: ['Scope', 'Base', 'Head', 'Change (95% CI)'],
      align: ['left', 'right', 'right', 'right'],
      rows: scopes.map(({ scope, rates: { paired } }) => {
        const cell = (value: number | null, trials: number) =>
          value === null ? '–' : `${percent(value)} (${paired.cases} cases, ${trials} trials)`;
        const change = paired.change;
        return [
          scope,
          cell(paired.base, paired.baseTrials),
          cell(paired.head, paired.headTrials),
          change
            ? `${signedPoints(change.difference)} pp (${signedPoints(change.low)} to ${signedPoints(change.high)})`
            : '–',
        ];
      }),
    },
    { type: 'paragraph', text: 'Descriptive pooled pass rates (no change interval or rate gate):' },
    ...(['trials', 'cases'] as const).map(
      (measure): Block => ({
        type: 'table',
        header: ['Scope', 'Base', 'Head'],
        align: ['left', 'right', 'right'],
        rows: scopes.map(({ scope, rates: values }) => {
          const cell = (side: 'base' | 'head') => {
            const rate = values[measure][side];
            return rate
              ? `${percent(rate.rate)} (${rate.passes}/${rate.n}; ${values.cases[side]?.n ?? 0} cases, ${values.trials[side]?.n ?? 0} trials)`
              : '–';
          };
          return [`${scope}: ${measure}`, cell('base'), cell('head')];
        }),
      }),
    ),
  ];
}

function notComparedBlocks(notCompared: readonly NotCompared[], gate: GateRule): Block[] {
  if (notCompared.length === 0) return [];
  return [
    { type: 'heading', level: 2, text: 'Not compared' },
    { type: 'list', items: notCompared.map((series) => notComparedText(series, gate)) },
    ...notCompared.flatMap(notComparedDetails),
  ];
}

function notComparedDetails(series: NotCompared): Block[] {
  const comparison = series.comparison;
  if (!comparison) {
    if (!(series.passK || series.pairwise)) return [];
    return [
      { type: 'paragraph', text: evalText(series.name, series.key) },
      ...passKBlocks(series.passK),
      ...pairwiseBlocks(series.pairwise),
    ];
  }
  const { base, head, differences, cases, flips, checkFlips } = comparison;
  const labels = differences.filter(({ kind }) => kind === 'label');
  const configs = differences.filter(({ kind }) => kind === 'config');
  const warnings = differences.filter(({ kind }) => kind !== 'label' && kind !== 'config');
  return [
    { type: 'heading', level: 3, text: evalText(series.name, series.key) },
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
    ...flipBlocks(flips),
    ...checkFlipBlocks(checkFlips),
    ...passKBlocks(series.passK),
    ...pairwiseBlocks(series.pairwise),
    ...valueBlocks('Usage', comparison.usage),
    ...valueBlocks('Trial metric means', comparison.metrics),
  ];
}

/**
 * `triage: no run in base`, `broken: no run in head completed`, `stable: no case is in both runs
 * (only in base: a; only in head: b)`, `edited: no case is in both runs with the same input (input
 * changed: a, b)`, `errors: no case passed or failed in both runs (in both runs: a, b)`. An eval
 * with `by` labels gets its values: `triage · gpt-5.2`.
 */
export function notComparedText(
  {
    name,
    key,
    base,
    head,
    headStoppedBy,
    headPartial,
    headNewestIncomplete,
    allowedRemoval,
    comparison,
    cases,
    checksOnlyBase,
    checksOnlyHead,
    cost,
  }: NotCompared,
  gate?: GateRule,
): string {
  const sides = [
    ['base', base],
    ['head', head],
  ] as const;
  const problems = sides.flatMap(([side, state]) => {
    if (state === 'none') return [`no run in ${side}`];
    if (state !== 'incomplete') return [];
    return [
      side === 'head' && headNewestIncomplete
        ? 'newest run in head did not complete'
        : `no run in ${side} completed`,
    ];
  });
  if (allowedRemoval) problems.push('removal allowed');
  const hasComparison = comparison !== undefined && gate !== undefined;
  if (hasComparison) {
    const reason = regressionText(comparison, gate);
    if (reason) problems.push(reason);
  }
  if (!hasComparison && headStoppedBy !== undefined)
    problems.push(`head run stopped early (${headStoppedBy})`);
  if (!hasComparison && headPartial)
    problems.push(`${headPartial.ran} of ${headPartial.size} cases ran in head`);
  const checks = [
    ...(checksOnlyBase?.length ? [`set checks only in base: ${idsText(checksOnlyBase)}`] : []),
    ...(checksOnlyHead?.length ? [`set checks only in head: ${idsText(checksOnlyHead)}`] : []),
  ];
  const costText = hasComparison ? [] : unpairedCostText(cost);
  return `${evalText(name, key)}: ${[...problems, ...(cases ? [noCaseText(cases)] : []), ...checks, ...costText].join('; ')}`;
}

function unpairedCostText(cost: NotCompared['cost']): string[] {
  if (!cost) return [];
  if (cost.actual === null) {
    const source = cost.runId ? `run ${cost.runId}` : 'no completed run';
    return [`head cost is unknown (${source})`];
  }
  return [`head cost ${numberText(cost.actual)} USD exceeds ${numberText(cost.limit)} USD`];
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
