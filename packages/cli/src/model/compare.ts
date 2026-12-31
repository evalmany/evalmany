import { optionNames, plural, rejectUnknownKeys } from '@evalmany/core/internal';
import { describeValue } from '@evalmany/core/util';
import { evalText, policyValueText } from '../format.js';
import {
  comparePassK,
  countedTrials,
  EARLY_STOP,
  estimates,
  PassKBudget,
  PassKLimitError,
  passKs,
  stopsEarly,
} from '../rates.js';
import { validateCaseEvidence } from '../read/case-evidence.js';
import { validateRecordedSample } from '../read/sample.js';
import {
  type CaseRecord,
  type HistoryRun,
  JUDGE_FIELDS,
  JUDGE_NAMES,
  type ScorerRecord,
} from '../read/types.js';
import { byStartTime, compareNames, SEPARATOR } from '../util.js';
import { labelChanges, policyChanges } from './changes.js';
import {
  byText,
  CONFIG,
  configDifferences,
  configSelectors,
  type RunSelection,
  selectConfigs,
} from './config.js';
import { addCounts, inContext, UnsafeCount } from './counts.js';
import {
  caseForFlip,
  checkForFlip,
  errorEvidence,
  failureCategories,
  totalCategories,
  unpairedCategories,
} from './failures.js';
import {
  caseFlipKind,
  changeKind,
  covers,
  failsCostLimit,
  failureOf,
  inputDiffers,
  lostChecks,
  partialCases,
  resolveGate,
  trialRatesApart,
} from './gate.js';
import { comparePairwise } from './pairwise.js';
import { type CaseScope, sampleScope } from './sampling.js';
import { groupSeries } from './series.js';
import { FisherBudget, FisherLimitError, fallPValue, pairedChange } from './stats.js';
import type {
  CaseFlip,
  CheckFlip,
  CompareOptions,
  Comparison,
  Coverage,
  Difference,
  DifferenceKind,
  EvalComparison,
  FlipKind,
  GateRule,
  NotCompared,
  PassRateChanges,
  RunRef,
  SideState,
  TagRates,
} from './types.js';
import { changes, scopedMetrics, usageValues } from './usage.js';
import { ABSENT, difference, type Value } from './value.js';

/** The runs of one eval that are in one series (see `groupSeries`), on each side. */
interface Pairing {
  name: string;
  key: string[];
  /** True when no run of the series has a value for any `by` name. */
  unlabeled: boolean;
  base: HistoryRun[];
  head: HistoryRun[];
}

/** A run, and the side that it came from. */
interface SideRun {
  side: 'base' | 'head';
  run: HistoryRun;
}

/** The latest completed run of a series on one side, and how many runs the side has of the series. */
interface Latest {
  run: HistoryRun;
  runs: number;
}

/** A case that both runs have. */
interface Pair {
  base: CaseRecord;
  head: CaseRecord;
}

interface TrialEvidence {
  policyReason: string | undefined;
  requested: { base: number; head: number };
  short: Map<string, { base: number | undefined; head: number | undefined }>;
  completeFlips: Set<string>;
}

/**
 * The cases of two runs: the ones that both have with the same input, the ones among them that
 * passed or failed in both runs, the ids of the other ones, the ids of the ones whose input changed,
 * and the ids of the ones that only one run has.
 */
interface CasePairs {
  /** The cases that both runs have and that ran the same input. The flips cover them. */
  pairs: Pair[];
  /** The pairs whose two cases passed or failed. The rates cover them, so both sides count the same cases. */
  counted: Pair[];
  /** The ids of the other pairs, sorted. */
  uncounted: string[];
  inputChanged: string[];
  onlyBase: string[];
  onlyHead: string[];
  removed: string[];
  evidence: TrialEvidence;
}

/** The completed runs of one side of a series that no `by` label tells apart. */
interface AmbiguousRuns {
  side: 'base' | 'head';
  name: string;
  runs: HistoryRun[];
}

const DEFAULT_BY = ['model'];
const OPTIONS = optionNames<CompareOptions>({
  by: true,
  gateFlips: true,
  gateRate: true,
  minCoverage: true,
  allowDatasetChange: true,
  maxCost: true,
  k: true,
  allowRemoved: true,
  baseConfig: true,
  headConfig: true,
});
const FLIP_ORDER: Record<FlipKind, number> = {
  regression: 0,
  errored: 1,
  flipped: 2,
  improvement: 3,
  change: 4,
};
/** The runs that the message of an ambiguous series lists; one more word counts the rest. */
const MAX_LISTED_RUNS = 5;

/**
 * Compares two sets of runs, for example the runs of the base branch and the runs of a pull
 * request. It pairs the runs by the eval and the values of the `by` names (default: `model`; a
 * label, `config` or `config.<path>`). For each pair of series, it takes the latest completed base
 * and the newest head run and compares the outcome of each case and each set check, the pass rates (overall
 * and per tag, over the cases that passed or failed in both runs), and what differs between the
 * runs: the dataset, the trial policy, the scorers, the judges, the config and the labels. A
 * config that differs is information, not a warning: it is what a comparison of two configs is
 * about.
 *
 * It compares a case only when both runs ran the same input: a case whose `inputHash` differs
 * between the two runs is listed in `cases.inputChanged`, with no flip and no rate. A run or case
 * without an input hash compares by case id.
 *
 * A missing head run or a series with no comparable cases is a regression when the base had a
 * verdict. An incomplete newest head is also a regression. A removed eval can be allowed explicitly.
 * Supply complete histories and use `baseConfig` / `headConfig` to select configs within them.
 * Removal eligibility checks head before selection. Runs discarded by the caller are unknowable.
 *
 * Throws an `Error` that names the runs when a side has several completed runs of a series and no
 * run has a value for any `by` name: nothing tells those runs apart, so the latest run would stand
 * for all of them. An empty `by` accepts unlabeled histories. Throws too when both sides choose
 * the same run id: a run compared with itself proves no change.
 * A selected run with a run-level error is unusable as evidence and also throws.
 */
export function compareRuns(
  base: readonly HistoryRun[],
  head: readonly HistoryRun[],
  options: CompareOptions = {},
  ...extra: []
): Comparison {
  if (extra.length > 0) {
    throw new TypeError(
      'compareRuns: pass complete histories as base and head, and select configs with baseConfig/headConfig; a fourth history argument is not supported',
    );
  }
  rejectUnknownKeys('compareRuns', options, OPTIONS);
  for (const runs of [base, head]) {
    for (const { sample, dataset, runId, cases } of runs) {
      validateRecordedSample(sample, dataset.size, runId);
      validateCaseEvidence(runId, cases, sample);
    }
  }
  return compareSelected(
    selectConfigs(base, configSelectors('compareRuns: baseConfig', options.baseConfig)),
    selectConfigs(head, configSelectors('compareRuns: headConfig', options.headConfig)),
    options,
  );
}

function rejectRunErrors(runs: readonly HistoryRun[], side: 'base' | 'head'): void {
  const unusable = runs.find(({ errorClass }) => errorClass !== undefined);
  if (unusable !== undefined)
    throw new Error(
      `${side} run ${JSON.stringify(unusable.runId)} is unusable (${unusable.errorClass}); fix the policy, rerun, and compare paths that leave out the failed run`,
    );
}

/** CLI and public model share pairing over prepared sides; not a package export. */
export function compareSelected(
  base: RunSelection,
  head: RunSelection,
  options: Omit<CompareOptions, 'baseConfig' | 'headConfig'>,
  evidence?: 'regression' | 'cost',
): Comparison {
  rejectRunErrors(base.selected, 'base');
  rejectRunErrors(head.selected, 'head');
  const requested = options.by ?? DEFAULT_BY;
  const by =
    base.selectors.length + head.selectors.length === 0
      ? requested
      : requested.filter((name) => name !== CONFIG);
  const k = options.k === undefined ? undefined : passKs(options.k, 'compareRuns');
  const gate = resolveGate(options);
  const allowedNames = allowedRemovals(options.allowRemoved);
  const headNames = new Set(allowedNames.size ? head.ofEval.map((run) => run.evalName) : []);
  const pairings = pairRuns(base.selected, head.selected, by);
  rejectAmbiguousRuns(pairings, by);
  const evals: EvalComparison[] = [];
  const notCompared: NotCompared[] = [];
  const budget = new PassKBudget();
  const fisher = new WeakSet<CaseFlip>();
  for (const pairing of pairings) {
    try {
      const baseLatest = latestCompleted(pairing.base);
      const result = compareSeries(
        pairing,
        baseLatest,
        gate,
        k,
        budget,
        fisher,
        evidence !== undefined,
      );
      if ('failure' in result) evals.push(result);
      else {
        applyRemovalRule(
          result,
          allowedNames,
          headNames,
          evidence === 'regression' ? baseLatest : undefined,
        );
        result.failureCategories = unpairedCategories(result);
        notCompared.push(result);
      }
    } catch (error) {
      if (
        error instanceof UnsafeCount ||
        error instanceof FisherLimitError ||
        error instanceof PassKLimitError
      )
        error.context ??= evalText(pairing.name, pairing.key);
      throw error;
    }
  }
  fillFisherPValues(evals, fisher);
  const categories = totalCategories([...evals, ...notCompared]);
  return {
    coverage: totalCoverage([...evals, ...notCompared], gate.minCoverage),
    failureCategories: categories,
    by: [...by],
    gate,
    evals,
    notCompared,
    failed: categories.length > 0,
  };
}

function* fisherFlips(
  series: EvalComparison,
  eligible: WeakSet<CaseFlip>,
): IterableIterator<CaseFlip> {
  for (const flip of series.flips) if (eligible.has(flip)) yield flip;
}

function fillFisherPValues(evals: readonly EvalComparison[], eligible: WeakSet<CaseFlip>): void {
  const budget = new FisherBudget();
  for (const series of evals) {
    const context = evalText(series.name, series.key);
    inContext(context, () => {
      for (const flip of fisherFlips(series, eligible))
        budget.reserve(flip.base, flip.head, `${context}: case ${JSON.stringify(flip.caseId)}`);
    });
  }
  for (const series of evals)
    for (const flip of fisherFlips(series, eligible))
      flip.pValue = fallPValue(flip.base, flip.head);
}

function allowedRemovals(value: unknown): Set<string> {
  if (value === undefined) return new Set();
  if (!Array.isArray(value) || value.some((name) => typeof name !== 'string' || name === '')) {
    throw new TypeError(
      `compareRuns: allowRemoved must be a list of non-empty eval names, got ${describeValue(value)}`,
    );
  }
  return new Set(value);
}

function applyRemovalRule(
  series: NotCompared,
  allowed: Set<string>,
  headNames: Set<string>,
  gatedBase: Latest | undefined,
): void {
  if (series.base !== 'completed' || series.head !== 'none' || series.baseStoppedBy !== undefined)
    return;
  if (allowed.has(series.name) && !headNames.has(series.name)) {
    series.allowedRemoval = true;
    series.coverage.accepted = true;
  } else if (series.baseNoVerdicts && gatedBase?.run.missingEvidence === 'cases') {
    rejectMissingEvidence('base', gatedBase.run);
  }
}

/** The runs of both sides, grouped by eval and series (see `groupSeries`), sorted by eval, then key. */
function pairRuns(
  base: readonly HistoryRun[],
  head: readonly HistoryRun[],
  by: readonly string[],
): Pairing[] {
  const evals = new Map<string, SideRun[]>();
  for (const [side, runs] of [
    ['base', base],
    ['head', head],
  ] as const) {
    for (const run of runs) {
      const evalRuns = evals.get(run.evalName) ?? [];
      evalRuns.push({ side, run });
      evals.set(run.evalName, evalRuns);
    }
  }
  return [...evals]
    .flatMap(([name, evalRuns]) =>
      groupSeries(evalRuns, ({ run }) => run, by).map(
        ({ key, unlabeled, items }): Pairing => ({
          name,
          key,
          unlabeled,
          base: items.filter(({ side }) => side === 'base').map(({ run }) => run),
          head: items.filter(({ side }) => side === 'head').map(({ run }) => run),
        }),
      ),
    )
    .sort(
      (a, b) =>
        compareNames(a.name, b.name) || compareNames(a.key.join(SEPARATOR), b.key.join(SEPARATOR)),
    );
}

/**
 * Throws when a side has several completed runs of a series in which no run has a value for any of
 * the `by` labels. Nothing tells those runs apart. They may be one run for each model of a matrix
 * that nobody labeled, and the latest run would stand for all of them. An empty `by` asks for the
 * latest run of each eval, and a series that only one side has is not compared: neither is a problem.
 */
function rejectAmbiguousRuns(pairings: readonly Pairing[], by: readonly string[]): void {
  if (by.length === 0) return;
  const found = pairings.flatMap(({ name, unlabeled, base, head }): AmbiguousRuns[] => {
    const sides = [
      { side: 'base', runs: base.filter(({ completed }) => completed) },
      { side: 'head', runs: head.filter(({ completed }) => completed) },
    ] as const;
    if (!unlabeled || sides.some(({ runs }) => runs.length === 0)) return [];
    return sides
      .filter(({ runs }) => runs.length > 1)
      .map(({ side, runs }) => ({ side, name, runs: [...runs].sort(byStartTime) }));
  });
  if (found.length > 0) throw new Error(ambiguousRunsMessage(found, by));
}

function ambiguousRunsMessage(found: readonly AmbiguousRuns[], by: readonly string[]): string {
  const lines = found.map(({ side, name, runs }) => {
    const listed = runs.slice(0, MAX_LISTED_RUNS).map(({ runId, file }) => `${runId} (${file})`);
    const more = runs.length - listed.length;
    const rest = more > 0 ? `, … ${more} more` : '';
    return `- ${side}, eval "${name}": ${plural(runs.length, 'completed run')}: ${listed.join(', ')}${rest}`;
  });
  return [
    `cannot choose a run: a side has several completed runs of one eval, and no run has a value for ${byText(by)}. The runs may be one run for each model, and the comparison would use only the latest run.`,
    ...lines,
    "Give each run a label that tells it apart, for example labels: { model: '<model>' }, or choose other names with --by, for example config.model. --by= pairs runs by eval alone.",
  ].join('\n');
}

function rejectMissingEvidence(side: 'base' | 'head', run: HistoryRun): void {
  if (run.missingEvidence !== undefined)
    throw new Error(
      `${side}: coverage: RunCompleted.summary.${run.missingEvidence} does not match the retained outcomes in ${run.file} (run ${run.runId}); fix the result file and run compare again`,
    );
}

/** The comparison of one series, or why it cannot be compared. */
function compareSeries(
  pairing: Pairing,
  baseLatest: Latest | undefined,
  gate: GateRule,
  k: readonly number[] | undefined,
  budget: PassKBudget,
  fisher: WeakSet<CaseFlip>,
  requireCompleteEvidence: boolean,
): EvalComparison | NotCompared {
  const { name, key, head } = pairing;
  const headLatest = latestHead(head);
  if (!(baseLatest && headLatest)) {
    return unpairedSeries(pairing, baseLatest, headLatest, gate, k, requireCompleteEvidence);
  }
  if (baseLatest.run.runId === headLatest.run.runId) {
    throw new Error(
      `cannot compare eval "${name}": base and head chose the same run id ${baseLatest.run.runId}; choose two different runs`,
    );
  }
  if (requireCompleteEvidence) {
    rejectMissingEvidence('base', baseLatest.run);
    rejectMissingEvidence('head', headLatest.run);
  }
  const result = compareEval(name, key, baseLatest, headLatest, gate, k, budget, fisher);
  const { compared, uncounted, inputChanged, onlyBase, onlyHead } = result.cases;
  if (compared === uncounted.length) {
    return {
      name,
      key,
      coverage: result.coverage,
      failureCategories: result.failureCategories,
      errors: result.errors,
      base: 'completed',
      head: 'completed',
      cases: { uncounted, inputChanged, onlyBase, onlyHead },
      ...(result.coverage.baseline > 0 && {
        noComparableCases: true as const,
      }),
      comparison: result,
      ...(result.failure?.cost && { cost: result.failure.cost }),
      ...(result.failure?.partial && { headPartial: result.failure.partial }),
      ...runStops(baseLatest, headLatest),
      ...(result.passK && { passK: result.passK }),
      ...(result.pairwise && { pairwise: result.pairwise }),
      ...(result.checksOnlyBase && { checksOnlyBase: result.checksOnlyBase }),
      ...(result.checksOnlyHead && { checksOnlyHead: result.checksOnlyHead }),
    };
  }
  return result;
}
function runStops(base: Latest | undefined, head: Latest | undefined) {
  return {
    ...(head?.run.stoppedBy !== undefined && { headStoppedBy: head.run.stoppedBy }),
    ...(base?.run.stoppedBy !== undefined && { baseStoppedBy: base.run.stoppedBy }),
  };
}

/** A series that lacks a completed run on one side: nothing is compared, but the head cost and stop still count. */
function unpairedSeries(
  { name, key, base, head }: Pairing,
  baseLatest: Latest | undefined,
  headLatest: Latest | undefined,
  gate: GateRule,
  k: readonly number[] | undefined,
  requireCompleteEvidence: boolean,
): NotCompared {
  const newestHead = newestRun(head);
  const completedHead = headLatest ?? latestCompleted(head);
  checkUnpairedHead(completedHead, headLatest, gate, requireCompleteEvidence);
  const cost = unpairedCost(head, completedHead, gate.maxCost);
  const { headPartial, coverage, errors, sample } = unpairedEvidence(
    baseLatest?.run,
    newestHead,
    evalText(name, key),
    gate,
  );
  const policy = (baseLatest ?? headLatest)?.run.policy;
  const reason =
    policy && stopsEarly(policy) ? EARLY_STOP : 'a completed run is missing on one side';
  return {
    name,
    key,
    coverage,
    ...(sample !== undefined && { sample }),
    failureCategories: [],
    errors,
    base: sideState(base, baseLatest),
    head: sideState(head, headLatest),
    ...(baseLatest &&
      head.length === 0 &&
      coverage.baseline === 0 && {
        baseNoVerdicts: true as const,
      }),
    ...(headLatest === undefined &&
      completedHead !== undefined && {
        headNewestIncomplete: true as const,
      }),
    ...(k !== undefined && { passK: k.map((value) => notComputed(value, reason)) }),
    ...((baseLatest?.run.pairwise || headLatest?.run.pairwise) && {
      pairwise: comparePairwise(
        baseLatest?.run.pairwise ?? [],
        headLatest?.run.pairwise ?? [],
        new Set(),
      ),
    }),
    ...(cost && { cost }),
    ...runStops(baseLatest, headLatest),
    ...(headPartial && { headPartial }),
  };
}

function checkUnpairedHead(
  completed: Latest | undefined,
  newest: Latest | undefined,
  gate: GateRule,
  required: boolean,
): void {
  // Only the cost gate uses an older completion behind an incomplete head.
  if (required && completed && (newest || gate.maxCost !== undefined))
    rejectMissingEvidence('head', completed.run);
}

function unpairedEvidence(
  base: HistoryRun | undefined,
  head: HistoryRun | undefined,
  series: string,
  gate: GateRule,
) {
  const scope = sampleScope(base, head, series);
  const headPartial =
    head?.completed && partialCases(scope.head.size, scope.headSize ?? head.dataset.size);
  const errors = errorEvidence(head && { cases: scope.head.values(), checks: head.checks });
  const coverage = partitionCases(scope, head?.completed === true, gate);
  return { coverage, errors, headPartial, sample: scope.sample };
}

/** A pass@k row that has no estimate, with the reason. */
function notComputed(k: number, reason: string) {
  return {
    k,
    included: null,
    excluded: null,
    base: null,
    head: null,
    change: null,
    cases: [],
    status: 'not computed' as const,
    reason,
  };
}

/** An unmatched head still has to satisfy an enabled cost limit. */
function unpairedCost(
  head: readonly HistoryRun[],
  latest: Latest | undefined,
  limit: number | undefined,
): NotCompared['cost'] {
  if (limit === undefined || head.length === 0) return undefined;
  if (latest && !failsCostLimit(latest.run.cost, limit)) return undefined;
  return {
    limit,
    actual: latest?.run.cost ?? null,
    ...(latest && { runId: latest.run.runId }),
  };
}

function latestCompleted(runs: readonly HistoryRun[]): Latest | undefined {
  if (runs.length === 0) return undefined;
  const run = runs
    .filter((candidate) => candidate.completed)
    .sort(byStartTime)
    .at(-1);
  return run && { run, runs: runs.length };
}

/** A newer incomplete head must not be replaced by an older completed run. */
function latestHead(runs: readonly HistoryRun[]): Latest | undefined {
  const latest = newestRun(runs);
  return latest?.completed ? { run: latest, runs: runs.length } : undefined;
}

function newestRun(runs: readonly HistoryRun[]): HistoryRun | undefined {
  let latest: HistoryRun | undefined;
  for (const candidate of runs) {
    if (latest === undefined || byStartTime(candidate, latest) > 0) latest = candidate;
  }
  return latest;
}

function sideState(runs: readonly HistoryRun[], latest: Latest | undefined): SideState {
  if (latest) return 'completed';
  return runs.length > 0 ? 'incomplete' : 'none';
}

/** Classify IDs once; only a paired series needs case lists and sampling evidence. */
function partitionCases(
  { base: before, head: after, baseSize, headSize, sample }: CaseScope,
  completed: boolean,
  gate: GateRule,
  cases?: CasePairs,
): Coverage {
  const coverage: Coverage = {
    baseline: 0,
    compared: 0,
    inputChanged: 0,
    removed: 0,
    added: 0,
    uncounted: 0,
    ratio: null,
    accepted: false,
  };
  for (const [id, record] of before)
    partitionBaseCase(record, after.get(id), coverage, completed, gate.flips, cases);
  for (const id of after.keys()) {
    if (before.has(id)) continue;
    coverage.added++;
    cases?.onlyHead.push(id);
  }
  if (cases) {
    for (const ids of [
      cases.onlyBase,
      cases.onlyHead,
      cases.inputChanged,
      cases.uncounted,
      cases.removed,
    ])
      ids.sort(compareNames);
  }
  if (baseSize !== undefined && sample !== undefined && sample.ids.length < sample.total) {
    coverage.uncounted += baseSize - coverage.baseline;
    coverage.baseline = baseSize;
  }
  coverage.ratio = coverage.baseline ? coverage.compared / coverage.baseline : null;
  coverage.accepted =
    (baseSize === undefined || before.size === baseSize) &&
    (headSize === undefined || after.size === headSize) &&
    acceptsDatasetChange(coverage, gate);
  return coverage;
}

function partitionBaseCase(
  base: CaseRecord,
  head: CaseRecord | undefined,
  coverage: Coverage,
  completed: boolean,
  flips: GateRule['flips'],
  cases: CasePairs | undefined,
): void {
  const id = base.caseId;
  const verdict = base.outcome === 'pass' || base.outcome === 'fail';
  coverage.baseline += Number(verdict);
  if (!head) {
    cases?.onlyBase.push(id);
    coverage.removed += Number(verdict);
    if (verdict) recordGatedRemoval(cases, base, head, flips);
    return;
  }
  if (inputDiffers(base, head)) {
    cases?.inputChanged.push(id);
    coverage.inputChanged += Number(verdict);
    return;
  }
  const baseTrials = verdict && completed ? countedTrials(base) : 0;
  const headTrials = baseTrials > 0 ? verdictTrials(head) : 0;
  if (verdict) coverage[headTrials > 0 ? 'compared' : 'uncounted']++;
  if (!cases) return;
  const pair = { base, head };
  cases.pairs.push(pair);
  if (headTrials > 0) {
    cases.counted.push(pair);
    recordSampling(pair, cases.evidence, baseTrials, headTrials);
    return;
  }
  cases.uncounted.push(id);
  if (verdict) recordGatedRemoval(cases, base, head, flips);
}

function recordGatedRemoval(
  cases: CasePairs | undefined,
  base: CaseRecord,
  head: CaseRecord | undefined,
  flips: GateRule['flips'],
): void {
  const outcome = head?.outcome;
  if (outcome !== undefined && outcome !== 'skip' && outcome !== 'xfail' && outcome !== 'xpass')
    return;
  if (cases && covers(flips, base, head ?? base)) cases.removed.push(base.caseId);
}

/** A decided pair supplies descriptive rates even when a fixed measurement is short. */
function recordSampling(pair: Pair, evidence: TrialEvidence, before: number, after: number): void {
  if (evidence.policyReason === undefined) {
    const base = before < evidence.requested.base ? before : undefined;
    const head = after < evidence.requested.head ? after : undefined;
    if (base !== undefined || head !== undefined)
      evidence.short.set(pair.base.caseId, { base, head });
    else if (pair.base.outcome === 'pass' && pair.head.outcome === 'fail')
      evidence.completeFlips.add(pair.base.caseId);
  }
}

function sampleReason(pairs: readonly Pair[], evidence: TrialEvidence): string | undefined {
  if (evidence.policyReason !== undefined || evidence.short.size === 0)
    return evidence.policyReason;
  const missing: string[] = [];
  let omitted = 0;
  for (const side of ['base', 'head'] as const) {
    for (const { base } of pairs) {
      const observed = evidence.short.get(base.caseId)?.[side];
      if (observed === undefined) continue;
      if (missing.length < 8)
        missing.push(
          `${side} case ${JSON.stringify(base.caseId)}: ${observed} of ${evidence.requested[side]} counted trials`,
        );
      else omitted++;
    }
  }
  if (omitted > 0) missing.push(`… ${omitted} more`);
  return missing.length ? `incomplete fixed-trial sample: ${missing.join('; ')}` : undefined;
}

function compareEval(
  name: string,
  key: string[],
  base: Latest,
  head: Latest,
  gate: GateRule,
  k: readonly number[] | undefined,
  budget: PassKBudget,
  fisher: WeakSet<CaseFlip>,
): EvalComparison {
  const cases: CasePairs = {
    pairs: [],
    counted: [],
    uncounted: [],
    inputChanged: [],
    onlyBase: [],
    onlyHead: [],
    removed: [],
    evidence: {
      policyReason: trialRatesApart(base.run.policy, head.run.policy),
      requested: { base: base.run.policy.trials, head: head.run.policy.trials },
      short: new Map(),
      completeFlips: new Set(),
    },
  };
  const scope = sampleScope(base.run, head.run, evalText(name, key));
  const coverage = partitionCases(scope, true, gate, cases);
  const { pairs, counted, uncounted, inputChanged, onlyBase, onlyHead, evidence, removed } = cases;
  const reason = sampleReason(counted, evidence);
  const partialTrials = evidence.policyReason === undefined ? reason : undefined;
  const flips = caseFlips(pairs, gate, evidence.completeFlips, fisher);
  const rates = rateChanges(counted, reason, evidence.policyReason === undefined);
  const checkFlips = setCheckFlips(base.run, head.run);
  const metricComparison = comparedMetrics(base.run, head.run, counted);
  const baseChecks = new Set(base.run.checks.map(({ name: checkName }) => checkName));
  const headChecks = new Set(head.run.checks.map(({ name: checkName }) => checkName));
  const checksOnlyBase = [...baseChecks]
    .filter((checkName) => !headChecks.has(checkName))
    .sort(compareNames);
  const checksOnlyHead = [...headChecks]
    .filter((checkName) => !baseChecks.has(checkName))
    .sort(compareNames);
  const errors = errorEvidence({ cases: scope.head.values(), checks: head.run.checks });
  const failure = failureOf(
    flips,
    checkFlips,
    rates,
    base.run,
    head.run,
    gate,
    removed,
    lostChecks(base.run, head.run),
    coverage,
    partialTrials,
    scope,
  );
  return {
    name,
    key,
    coverage,
    ...(scope.sample !== undefined && { sample: scope.sample }),
    failureCategories: failureCategories(failure, errors),
    errors,
    base: runRef(base),
    head: runRef(head),
    differences: differences(base.run, head.run),
    cases: { compared: pairs.length, uncounted, inputChanged, onlyBase, onlyHead },
    rates,
    ...(rates.paired.cases <= 2 && {
      rateGateDiagnostic: tinyRateGateDiagnostic(rates.paired.cases, gate.flips),
    }),
    ...(k !== undefined && {
      passK: k.map((value) => comparePassK(pairs, base.run.policy, head.run.policy, value, budget)),
    }),
    ...((base.run.pairwise || head.run.pairwise) && {
      pairwise: comparePairwise(
        base.run.pairwise ?? [],
        head.run.pairwise ?? [],
        new Set(pairs.map(({ base: record }) => record.caseId)),
      ),
    }),
    ...((base.run.tokens || head.run.tokens || base.run.cost != null || head.run.cost != null) && {
      usage: changes(usageValues(base.run), usageValues(head.run)),
    }),
    ...metricComparison,
    tags: tagRates(counted, evidence, scope, inputChanged),
    flips,
    checkFlips,
    ...(checksOnlyBase.length > 0 && { checksOnlyBase }),
    ...(checksOnlyHead.length > 0 && { checksOnlyHead }),
    failure,
  };
}

function comparedMetrics(base: HistoryRun, head: HistoryRun, counted: readonly Pair[]) {
  if (counted.length === 0) return;
  if (Object.keys(base.metrics ?? {}).length + Object.keys(head.metrics ?? {}).length === 0) return;
  const ids = new Set(counted.map(({ base: record }) => record.caseId));
  const before = scopedMetrics(base, ids);
  const after = scopedMetrics(head, ids);
  const metrics = changes(before.means, after.means);
  return {
    ...(Object.keys(metrics).length > 0 && { metrics }),
    ...(before.unattributed.length + after.unattributed.length > 0 && {
      unattributedMetrics: { base: before.unattributed, head: after.unattributed },
    }),
  };
}

function tinyRateGateDiagnostic(cases: number, flips: GateRule['flips']): string {
  if (cases === 0)
    return 'The paired rate gate was not evaluated: no comparable cases passed or failed on both sides.';
  const limit =
    'The paired rate gate cannot fail with at most two paired cases, even on a drop from 100% to 0%.';
  if (flips === 'all') return limit;
  if (flips === 'none') return `${limit} Use --gate-flips all to gate every pass-to-fail flip.`;
  if (flips.length === 1 && flips[0] === 'regression')
    return `${limit} Tag must-pass cases regression or use --gate-flips all.`;
  const tags = flips.map((tag) => JSON.stringify(tag)).join(', ');
  return `${limit} Tag must-pass cases with a configured gate tag: ${tags}.`;
}

function runRef({ run, runs }: Latest): RunRef {
  const { runId, time, labels, file, stoppedBy, policy } = run;
  return { runId, time, labels, file, runs, policy, ...(stoppedBy !== undefined && { stoppedBy }) };
}

/** Descriptive rates and the paired case-mean interval over exactly the same cases. */
function rateChanges(
  pairs: readonly Pair[],
  apart: string | undefined,
  trialInterval: boolean,
): PassRateChanges {
  const before = estimates(
    pairs.map((pair) => pair.base),
    trialInterval,
  );
  const after = estimates(
    pairs.map((pair) => pair.head),
    trialInterval,
  );
  return {
    cases: { base: before.cases, head: after.cases, change: null },
    trials: { base: before.trials, head: after.trials, change: null },
    paired: pairedChange(pairs, apart),
  };
}

function tagGroups(
  { base, head }: CaseScope,
  inputChanged: readonly string[],
): Map<string, Pair[]> {
  const excluded = new Set(inputChanged);
  const groups = new Map<string, Pair[]>();
  for (const cases of [base, head])
    for (const record of cases.values()) {
      if (excluded.has(record.caseId)) continue;
      for (const tag of record.tags) if (!groups.has(tag)) groups.set(tag, []);
    }
  return groups;
}

/** A tag compares only cases with that tag on both sides; changed tags cannot change the case set. */
function tagRates(
  pairs: readonly Pair[],
  evidence: TrialEvidence,
  scope: CaseScope,
  inputChanged: readonly string[],
): TagRates[] {
  const groups = tagGroups(scope, inputChanged);
  for (const pair of pairs) {
    const before = new Set(pair.base.tags);
    const after = new Set(pair.head.tags);
    for (const tag of before) {
      if (after.has(tag)) groups.get(tag)?.push(pair);
    }
  }
  return [...groups]
    .sort(([left], [right]) => compareNames(left, right))
    .map(([tag, group]) => ({
      tag,
      ...rateChanges(group, sampleReason(group, evidence), evidence.policyReason === undefined),
    }));
}

/** Case outcome changes. Descriptive Fisher tails are filled after comparison-wide preflight. */
function caseFlips(
  pairs: readonly Pair[],
  gate: GateRule,
  complete: ReadonlySet<string>,
  fisher: WeakSet<CaseFlip>,
): CaseFlip[] {
  return pairs
    .filter(({ base, head }) => base.outcome !== head.outcome)
    .map(({ base, head }): CaseFlip => {
      const flip = {
        caseId: base.caseId,
        kind: caseFlipKind(base, head, gate),
        base: caseForFlip(base),
        head: caseForFlip(head),
      };
      if (complete.has(base.caseId)) fisher.add(flip);
      return flip;
    })
    .sort((a, b) => FLIP_ORDER[a.kind] - FLIP_ORDER[b.kind] || compareNames(a.caseId, b.caseId));
}

/** The set checks that both runs have and whose outcome differs. */
function setCheckFlips(base: HistoryRun, head: HistoryRun): CheckFlip[] {
  const baseChecks = new Map(base.checks.map((record) => [record.name, record]));
  const headChecks = new Map(head.checks.map((record) => [record.name, record]));
  return [...headChecks]
    .flatMap(([name, after]): CheckFlip[] => {
      const before = baseChecks.get(name);
      if (!before || before.outcome === after.outcome) return [];
      return [
        {
          name,
          kind: changeKind(before.outcome, after.outcome),
          base: checkForFlip(before),
          head: checkForFlip(after),
        },
      ];
    })
    .sort((a, b) => FLIP_ORDER[a.kind] - FLIP_ORDER[b.kind] || compareNames(a.name, b.name));
}

function differences(base: HistoryRun, head: HistoryRun): Difference[] {
  const dataset: Difference[] =
    base.dataset.hash === head.dataset.hash
      ? []
      : [{ kind: 'dataset', name: 'hash', base: base.dataset.hash, head: head.dataset.hash }];
  const policy = policyChanges(base.policy, head.policy).map(
    ({ field, previous, latest }): Difference => ({
      kind: 'policy',
      name: field,
      base: policyValueText(previous),
      head: policyValueText(latest),
    }),
  );
  const labelNames = new Set([...Object.keys(base.labels), ...Object.keys(head.labels)]);
  const labels = labelChanges(base.labels, head.labels, [...labelNames].sort(compareNames)).map(
    ({ label, previous, latest }): Difference => ({
      kind: 'label',
      name: label,
      base: previous,
      head: latest,
    }),
  );
  return [
    ...dataset,
    ...policy,
    ...scorerDifferences(base.scorers, head.scorers),
    ...configDifferences(base, head),
    ...labels,
  ];
}

/** The differences between the scorers of two runs: their versions and, for judges, `data.judge`. */
function scorerDifferences(
  base: readonly ScorerRecord[],
  head: readonly ScorerRecord[],
): Difference[] {
  const baseScorers = new Map(base.map((scorer) => [scorer.name, scorer]));
  const headScorers = new Map(head.map((scorer) => [scorer.name, scorer]));
  const names = [...new Set([...baseScorers.keys(), ...headScorers.keys()])].sort(compareNames);
  return names.flatMap((name) => {
    const before = baseScorers.get(name);
    const after = headScorers.get(name);
    const version = valuesDifference(
      'scorer',
      `${name} version`,
      before?.versions,
      after?.versions,
    );
    // A scorer that only one run has is one difference, whatever judge it uses.
    if (!(before && after)) return version;
    const judge = JUDGE_FIELDS.flatMap((field) =>
      valuesDifference(
        'judge',
        `${name} ${JUDGE_NAMES[field]}`,
        before.judge[field],
        after.judge[field],
      ),
    );
    return [...version, ...judge];
  });
}

/**
 * One difference when the two sorted lists of values are not the same, else none. A list shows its
 * values joined with `, `, and `-` when it is empty. When the two texts would be the same, each
 * list shows as JSON: `["a, b"]` and `["a","b"]`.
 */
function valuesDifference(
  kind: DifferenceKind,
  name: string,
  base: readonly string[] = [],
  head: readonly string[] = [],
): Difference[] {
  return difference(kind, name, listValue(base), listValue(head));
}

/** The values that a run recorded for a scorer. An empty list is no value. */
function listValue(items: readonly string[]): Value {
  if (items.length === 0) return ABSENT;
  const json = JSON.stringify(items);
  return { id: json, text: items.join(', '), exact: json };
}

/**
 * Acceptance removes only intentional dataset edits from the denominator. A retained case that lost
 * its verdict (uncounted) is never an intended edit, so its series is never accepted.
 */
function acceptsDatasetChange(coverage: Coverage, gate: GateRule): boolean {
  if (!gate.allowDatasetChange || coverage.compared === 0 || coverage.ratio === null) return false;
  if (coverage.uncounted > 0) return false;
  const retained = coverage.baseline - coverage.inputChanged - coverage.removed;
  return coverage.ratio < gate.minCoverage && coverage.compared / retained >= gate.minCoverage;
}

/**
 * The total is accepted only when some series was accepted and no series stays below the floor
 * without acceptance, so the leading line never says "accepted" while a series fails coverage.
 */
function totalCoverage(series: readonly { coverage: Coverage }[], minCoverage: number): Coverage {
  const total: Coverage = {
    baseline: 0,
    compared: 0,
    inputChanged: 0,
    removed: 0,
    added: 0,
    uncounted: 0,
    ratio: null,
    accepted: false,
  };
  for (const { coverage } of series) {
    for (const field of [
      'baseline',
      'compared',
      'inputChanged',
      'removed',
      'added',
      'uncounted',
    ] as const) {
      total[field] = addCounts(`coverage ${field}`, total[field], coverage[field]);
    }
  }
  total.accepted =
    series.some(({ coverage }) => coverage.accepted) &&
    !series.some(
      ({ coverage }) =>
        coverage.ratio !== null && coverage.ratio < minCoverage && !coverage.accepted,
    );
  total.ratio = total.baseline ? total.compared / total.baseline : null;
  return total;
}

/** A case-rate observation needs a verdict and at least one counted trial. */
function verdictTrials(record: CaseRecord): number {
  return record.outcome === 'pass' || record.outcome === 'fail' ? countedTrials(record) : 0;
}
