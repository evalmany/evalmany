import { percent, plural } from '@trialkit/core/internal';
import { describeValue } from '@trialkit/core/util';
import { caseText, evalText, shortCommit, shortHashes, signedPoints, timeText } from '../format.js';
import { byText } from '../model/config.js';
import { totalCategories } from '../model/failures.js';
import { covers } from '../model/gate.js';
import type {
  CaseFlip,
  CheckFlip,
  Comparison,
  Coverage,
  Difference,
  ErrorEvidence,
  EvalComparison,
  FailureCategory,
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
/** Descriptive low-p display cutoff, conditional on exchangeable trials; never a gate. */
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
  const blocks = comparisonBlocks(comparison, format === 'text');
  return format === 'markdown' ? writeMarkdown(blocks) : writeText(blocks);
}

function comparisonBlocks(
  { coverage, by, gate, evals, notCompared }: Comparison,
  pooled: boolean,
): Block[] {
  return [
    { type: 'heading', level: 1, text: 'trialkit compare' },
    { type: 'paragraph', text: `Total coverage: ${coverageText(coverage)}.` },
    {
      type: 'list',
      items: [...evals, ...notCompared].map((row) => {
        const { name, key, coverage: item } = row;
        const sample = row.sample ?? ('comparison' in row ? row.comparison?.sample : undefined);
        const note = sample
          ? ` sample of ${sample.ids.length} of ${sample.total} cases (seed ${JSON.stringify(sample.seed)}); ${item.compared} compared.`
          : '';
        return `${evalText(name, key)}: ${coverageText(item)}.${note}`;
      }),
    },
    { type: 'paragraph', text: summaryText(evals, notCompared, by) },
    ...evals.flatMap((comparison) => evalBlocks(comparison, gate, pooled)),
    ...notComparedBlocks(notCompared, gate),
  ];
}

/** Count gate failures, not just quality regressions, and name their categories. */
function summaryText(
  evals: readonly EvalComparison[],
  notCompared: readonly NotCompared[],
  by: readonly string[],
): string {
  const pairing =
    by.length === 0
      ? 'Runs are paired by eval name.'
      : `Runs are paired by eval name and by ${byText(by)}.`;
  const series = [...evals, ...notCompared];
  const failures = series.filter(({ failureCategories }) => failureCategories.length > 0).length;
  const categories = totalCategories(series);
  const names = notCompared.map(({ name, key }) => evalText(name, key)).join(', ');
  const count =
    notCompared.length > 0 ? ` ${notCompared.length} series not compared (${names}).` : '';
  let verdict = 'gate not evaluated';
  if (
    evals.length > 0 ||
    (notCompared.length > 0 && notCompared.every((item) => item.allowedRemoval))
  )
    verdict = 'gate passed';
  if (failures > 0) verdict = `${failures} series failed the gate: ${categoryText(categories)}`;
  const removed = notCompared.filter(({ allowedRemoval }) => allowedRemoval);
  const removals = removed.length
    ? ` Allowed removals: ${removed.map(({ name, key }) => evalText(name, key)).join(', ')}.`
    : '';
  const empty =
    evals.length === 0
      ? ' Nothing was compared: no eval has a completed run in both base and head with a case that passed or failed in both runs.'
      : '';
  return `${plural(evals.length, 'eval')} compared; ${verdict}.${empty}${count}${removals} ${pairing} A change is head minus base, in percentage points (pp), with its 95% interval.`;
}

function evalBlocks(comparison: EvalComparison, gate: GateRule, pooled: boolean): Block[] {
  const { name, key, base, head, differences, cases, flips, checkFlips } = comparison;
  const labels = differences.filter(({ kind }) => kind === 'label');
  const configs = differences.filter(({ kind }) => kind === 'config');
  const warnings = differences.filter(({ kind }) => kind !== 'label' && kind !== 'config');
  return [
    { type: 'heading', level: 2, text: evalText(name, key) },
    { type: 'paragraph', text: `Coverage: ${coverageText(comparison.coverage)}.` },
    { type: 'paragraph', text: verdictText(comparison, gate) },
    ...rateGateBlocks(comparison),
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
    ...flipBlocks(flips, gate),
    ...checkFlipBlocks(checkFlips),
    ...errorBlocks(comparison.errors),
    ...checkSidesBlocks(comparison.checksOnlyBase, comparison.checksOnlyHead),
    ...rateBlocks(comparison, pooled),
    ...passKBlocks(comparison.passK),
    ...pairwiseBlocks(comparison.pairwise),
    ...valueBlocks('Usage', comparison.usage),
    ...valueBlocks('Trial metric means', comparison.metrics),
    ...unattributedMetricBlocks(comparison.unattributedMetrics),
  ];
}

function unattributedMetricBlocks(metrics: EvalComparison['unattributedMetrics']): Block[] {
  if (!metrics) return [];
  return (['base', 'head'] as const).flatMap((side) =>
    metrics[side].length === 0
      ? []
      : [
          {
            type: 'paragraph',
            text: `${side} trial metrics without case IDs: ${idsText(metrics[side].map((name) => JSON.stringify(name)))}.`,
          },
        ],
  );
}

function rateGateBlocks({ rateGateDiagnostic }: EvalComparison): Block[] {
  return rateGateDiagnostic ? [{ type: 'paragraph', text: rateGateDiagnostic }] : [];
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
    const flipRate =
      change.orderFlipRate === null ? '' : `: ${signedPoints(change.orderFlipRate)} pp`;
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
        `${signed(change.orderFlips)} / ${signed(change.orderReported)}${flipRate}`,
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

function rateWithCounts(value: number, cases: number | null, trials: number | undefined): string {
  const caseCount = cases === null ? 'unknown cases' : plural(cases, 'case');
  const trialCount = trials === undefined ? 'unknown trials' : plural(trials, 'trial');
  return `${percent(value)} (${caseCount}, ${trialCount})`;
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
        rateWithCounts(base.passAtK, included, base.trials),
        rateWithCounts(head.passAtK, included, head.trials),
        `${signedPoints(change.passAtK)} pp`,
        cases,
      ],
      [
        `pass^${k}`,
        rateWithCounts(base.passHatK, included, base.trials),
        rateWithCounts(head.passHatK, included, head.trials),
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
      : `${percent(value)} (1 case, ${plural(values.trials ?? 0, 'trial')})`;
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
  if (comparison.failureCategories.length > 0)
    return `Gate failed: ${categoryText(comparison.failureCategories)}. ${failureText(comparison, gate)}.`;
  const reason = comparison.rates.paired.reason;
  return [
    'Gate passed.',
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

export function categoryText(categories: readonly FailureCategory[]): string {
  return categories
    .map((category) => {
      if (category === 'quality-regression') return 'quality regression';
      if (category.startsWith('errors-')) return `errors (${category.slice(7)})`;
      return category;
    })
    .join(', ');
}

function errorBlocks(errors: readonly ErrorEvidence[]): Block[] {
  if (errors.length === 0) return [];
  return [
    { type: 'paragraph', text: 'Errors recorded in head:' },
    {
      type: 'table',
      header: ['Case or check', 'Error'],
      align: ['left', 'left'],
      rows: errors.map((error) => [
        `${error.kind} ${error.name}`,
        `${error.errorClass}: ${error.message}`,
      ]),
    },
  ];
}

function coverageText(coverage: Coverage): string {
  return `${coverage.compared} of ${plural(coverage.baseline, 'baseline case')} compared (${coverage.inputChanged} input changed, ${coverage.removed} removed, ${coverage.added} added, ${coverage.uncounted} uncounted)${coverage.accepted ? '; dataset change accepted' : ''}`;
}

/** Descriptive low-p flips outside gate coverage, conditional on exchangeable trials. */
function unlikelyFlipsText(flips: readonly CaseFlip[]): string[] {
  const ids = flips
    .filter(
      ({ kind, pValue }) => kind === 'flipped' && pValue !== undefined && pValue <= FLIP_THRESHOLD,
    )
    .map(({ caseId }) => caseId);
  if (ids.length === 0) return [];
  const verb = ids.length === 1 ? 'has' : 'have';
  return [
    `${plural(ids.length, 'flipped case')} ${verb} low Fisher p (exchangeable trials under the null; p ≤ ${FLIP_ALPHA}; not gated): ${idsText(ids)}.`,
  ];
}

/** Detailed gate reasons, with quality regressions separate from errors and lost coverage. */
export function failureText(
  { failure: regression, rates, head, cases: caseSet, errors }: EvalComparison,
  { flips }: GateRule,
): string {
  if (!regression) return '';
  const { cases, checks, removed = [], partial, missingChecks = [] } = regression;
  const worse = 'changed from pass to fail';
  // A rule that covers some tags names them. `all` covers every case, so it needs no words.
  const tagged = typeof flips === 'string' ? '' : `tagged ${flips.join(' or ')} `;
  const reasons = [
    ...(cases.length > 0
      ? [`${plural(cases.length, 'case')} ${tagged}${worse} (${idsText(cases)})`]
      : []),
    ...errorReasons(regression.errored, errors),
    ...coverageReasons(removed, caseSet.onlyBase, tagged),
    ...(regression.coverage
      ? [
          `baseline coverage ${percent(regression.coverage.ratio)} is below ${percent(regression.coverage.minimum)}`,
        ]
      : []),
    ...(checks.length > 0
      ? [`${plural(checks.length, 'set check')} ${worse} (${idsText(checks)})`]
      : []),
    ...lostCheckReasons(missingChecks),
    ...rateReasons(regression, rates),
    ...(regression.baseStoppedBy !== undefined
      ? [`the base run stopped early (${regression.baseStoppedBy})`]
      : []),
    ...(regression.stoppedEarly
      ? [`the head run stopped early${head.stoppedBy ? ` (${head.stoppedBy})` : ''}`]
      : []),
    ...(partial ? [`${partial.ran} of ${partial.size} cases ran in head`] : []),
    ...(regression.basePartial
      ? [`${regression.basePartial.ran} of ${regression.basePartial.size} cases ran in base`]
      : []),
    ...(regression.cost
      ? [
          regression.cost.actual === null
            ? `head cost is unknown (limit ${numberText(regression.cost.limit)} USD)`
            : exceededCostText(regression.cost.actual, regression.cost.limit),
        ]
      : []),
  ];
  return reasons.join('; ');
}

function rateReasons(
  failure: NonNullable<EvalComparison['failure']>,
  rates: EvalComparison['rates'],
): string[] {
  if (failure.partialTrials !== undefined) return [failure.partialTrials];
  const { change } = rates.paired;
  return failure.trialPassRate && change
    ? [
        `the paired case mean changed by ${signedPoints(change.difference)} pp (95% CI ${signedPoints(change.low)} to ${signedPoints(change.high)})`,
      ]
    : [];
}

function errorReasons(cases: readonly string[], errors: readonly ErrorEvidence[]): string[] {
  const reasons: string[] = [];
  if (cases.length > 0)
    reasons.push(`${plural(cases.length, 'case')} ended in error in head (${idsText(cases)})`);
  const checks = errors.filter(({ kind }) => kind === 'check').length;
  if (checks > 0) reasons.push(`${plural(checks, 'set check')} ended in error in head`);
  return reasons;
}

function coverageReasons(
  removed: readonly string[],
  onlyBase: readonly string[],
  tagged: string,
): string[] {
  if (removed.length === 0) return [];
  const baseIds = new Set(onlyBase);
  const absent: string[] = [];
  const lost: string[] = [];
  for (const id of removed) {
    (baseIds.has(id) ? absent : lost).push(id);
  }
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
 * The cases that changed outcome. The note follows the resolved flip-gate coverage, not the kind.
 * With fixed trials in both runs, pass-to-fail cases show their one-sided Fisher p-values.
 */
function flipBlocks(flips: readonly CaseFlip[], gate: GateRule): Block[] {
  if (flips.length === 0) return [{ type: 'paragraph', text: 'No case changed outcome.' }];
  const rows = flips
    .slice(0, MAX_FLIP_ROWS)
    .map((flip) => [flip.caseId, caseText(flip.base), caseText(flip.head), flipKindText(flip)]);
  const more = flips.length - rows.length;
  const tested = flips.some(({ pValue }) => pValue !== undefined);
  const uncovered = flips.some(
    ({ base, head }) =>
      base.outcome === 'pass' && head.outcome === 'fail' && !covers(gate.flips, base, head),
  );
  return [
    {
      type: 'paragraph',
      text: `${plural(flips.length, 'case')} changed outcome (outcome, passed / counted trials), gate failures first:`,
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
            text: 'p: one-sided Fisher exact p-value, conditional on fixed counts and exchangeable trials under the null. Replayed or dependent trials need not satisfy this assumption. Descriptive only, not a gate; a large p-value does not establish noise.',
          },
        ]
      : []),
    ...(uncovered
      ? [
          {
            type: 'paragraph' as const,
            text: 'A flip that no --gate-flips tag covers does not fail the gate.',
          },
        ]
      : []),
  ];
}

/** The flip kind and descriptive Fisher p-value, without a chance/noise attribution. */
function flipKindText({ kind, pValue }: CaseFlip): string {
  if (pValue === undefined) return kind;
  const p = pValue < 0.001 ? 'p < 0.001' : `p = ${pValue.toFixed(3)}`;
  if (kind !== 'flipped') return `${kind} (${p})`;
  return pValue <= FLIP_THRESHOLD
    ? `flipped, low Fisher p (${p})`
    : `flipped, Fisher p above cutoff (${p})`;
}

/** The set checks that changed outcome, or nothing. */
function checkFlipBlocks(flips: readonly CheckFlip[]): Block[] {
  if (flips.length === 0) return [];
  return [
    {
      type: 'paragraph',
      text: `${plural(flips.length, 'set check')} changed outcome, gate failures first:`,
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

function rateBlocks({ cases, rates, tags, base, head }: EvalComparison, pooled: boolean): Block[] {
  const counted = cases.compared - cases.uncounted.length;
  if (counted === 0)
    return [
      {
        type: 'paragraph',
        text: 'No case passed or failed in both runs, so there are no pass rates to compare.',
      },
    ];
  const warning = earlyStopWarning(base.policy) ?? earlyStopWarning(head.policy);
  const scopes = [{ scope: 'All cases', rates }];
  for (const tag of tags)
    if (tag.paired.cases > 0) scopes.push({ scope: `Tag ${tag.tag}`, rates: tag });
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
          value === null
            ? '–'
            : `${percent(value)} (${plural(paired.cases, 'case')}, ${plural(trials, 'trial')})`;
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
    ...(pooled
      ? [
          {
            type: 'paragraph' as const,
            text: 'Descriptive pooled pass rates (no change interval or rate gate):',
          },
        ]
      : []),
    ...(pooled
      ? (['trials', 'cases'] as const).map(
          (measure): Block => ({
            type: 'table',
            header: ['Scope', 'Base', 'Head'],
            align: ['left', 'right', 'right'],
            rows: scopes.map(({ scope, rates: values }) => {
              const cell = (side: 'base' | 'head') => {
                const rate = values[measure][side];
                return rate
                  ? `${percent(rate.rate)} (${rate.passes}/${rate.n}; ${plural(values.cases[side]?.n ?? 0, 'case')}, ${plural(values.trials[side]?.n ?? 0, 'trial')})`
                  : '–';
              };
              return [`${scope}: ${measure}`, cell('base'), cell('head')];
            }),
          }),
        )
      : []),
  ];
}

function notComparedBlocks(notCompared: readonly NotCompared[], gate: GateRule): Block[] {
  if (notCompared.length === 0) return [];
  return [
    { type: 'heading', level: 2, text: 'Not compared' },
    { type: 'list', items: notCompared.map((series) => notComparedText(series, gate)) },
    ...notCompared.flatMap((series) => notComparedDetails(series, gate)),
  ];
}

function notComparedDetails(series: NotCompared, gate: GateRule): Block[] {
  const comparison = series.comparison;
  if (!comparison) {
    if (!(series.passK || series.pairwise || series.errors.length)) return [];
    return [
      { type: 'paragraph', text: evalText(series.name, series.key) },
      ...errorBlocks(series.errors),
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
    ...rateGateBlocks(comparison),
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
    ...flipBlocks(flips, gate),
    ...checkFlipBlocks(checkFlips),
    ...errorBlocks(series.errors),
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
    failureCategories: categories,
    head,
    headStoppedBy,
    baseStoppedBy,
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
  if (categories.length > 0) problems.unshift(`gate failed: ${categoryText(categories)}`);
  const hasComparison = comparison !== undefined && gate !== undefined;
  if (hasComparison) {
    const reason = failureText(comparison, gate);
    if (reason) problems.push(reason);
  }
  if (!hasComparison)
    problems.push(
      ...(
        [
          ['base', baseStoppedBy],
          ['head', headStoppedBy],
        ] as const
      ).flatMap(([side, cause]) =>
        cause === undefined ? [] : [`${side} run stopped early (${cause})`],
      ),
    );
  if (!hasComparison && headPartial)
    problems.push(`${headPartial.ran} of ${headPartial.size} cases ran in head`);
  const checks = [
    ...(checksOnlyBase?.length ? [`set checks only in base: ${idsText(checksOnlyBase)}`] : []),
    ...(checksOnlyHead?.length ? [`set checks only in head: ${idsText(checksOnlyHead)}`] : []),
  ];
  const costText = hasComparison ? [] : unpairedCostText(cost);
  return `${evalText(name, key)}: ${[...problems, ...(cases ? [noCaseText(cases)] : []), ...checks, ...costText].join('; ')}`;
}

function exceededCostText(actual: number, limit: number): string {
  const value = numberText(actual);
  const ceiling = numberText(limit);
  return value === ceiling
    ? `head cost ${actual} USD exceeds ${limit} USD`
    : `head cost ${value} USD exceeds ${ceiling} USD`;
}

function unpairedCostText(cost: NotCompared['cost']): string[] {
  if (!cost) return [];
  if (cost.actual === null) {
    const source = cost.runId ? `run ${cost.runId}` : 'no completed run';
    return [`head cost is unknown (${source})`];
  }
  return [exceededCostText(cost.actual, cost.limit)];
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
