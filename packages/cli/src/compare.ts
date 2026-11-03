import { rateDifference } from '@trialkit/core';
import { labelChanges, policyChanges } from './changes.js';
import { byText, configDifferences } from './config.js';
import { JUDGE_FIELDS, JUDGE_NAMES } from './decode.js';
import { plural, policyValueText } from './format.js';
import {
  caseFlipKind,
  changeKind,
  endedInError,
  partialRun,
  regressionOf,
  removedCases,
  resolveGate,
} from './gate.js';
import { estimates } from './rates.js';
import { groupSeries } from './series.js';
import type {
  CaseFlip,
  CaseRecord,
  CheckFlip,
  CompareOptions,
  Comparison,
  Difference,
  DifferenceKind,
  EvalComparison,
  FlipKind,
  GateRule,
  HistoryRun,
  NotCompared,
  PassRates,
  RateChange,
  RateEstimate,
  RunRef,
  ScorerRecord,
  SideState,
  TagRates,
} from './types.js';
import { changes, metricMeans, usageValues } from './usage.js';
import { byStartTime, compareNames, SEPARATOR } from './util.js';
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
}

/** The completed runs of one side of a series that no `by` label tells apart. */
interface AmbiguousRuns {
  side: 'base' | 'head';
  name: string;
  runs: HistoryRun[];
}

const DEFAULT_BY = ['model'];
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
 * label, `config` or `config.<path>`). For each pair of series, it takes the latest completed run
 * of each side and compares the outcome of each case and each set check, the pass rates (overall
 * and per tag, over the cases that passed or failed in both runs), and what differs between the
 * runs: the dataset, the trial policy, the scorers, the judges, the config and the labels. A
 * config that differs is information, not a warning: it is what a comparison of two configs is
 * about.
 *
 * It compares a case only when both runs ran the same input: a case whose `inputHash` differs
 * between the two runs is listed in `cases.inputChanged`, with no flip and no rate. A run or a case
 * without an input hash compares as before.
 *
 * An eval regressed when a case that `gateFlips` covers (default: the cases tagged `regression`)
 * or a set check changed from pass to fail or error; when a case that passed or failed in the base
 * run ended in `error` in the head run, whatever its tags (an error takes the case out of the
 * pass rates, so no rate shows it); when `gateRate` is on (default) and the 95% interval of the
 * change of the trial pass rate is below 0; when a gated case with a verdict is absent in head;
 * or when head stopped early or has fewer case results than its dataset size. The `regression`
 * of each eval names the reasons. Other pass-to-fail flips are `flipped`, not regressions.
 *
 * A series that cannot be compared is listed in `notCompared`: a side has no completed run of it,
 * or no case can be compared (the two runs have no case in common, every case in common has
 * another input, or no case in common passed or failed in both runs and none ended in `error` after
 * it passed or failed), unless removed gated cases or a partial head already fail the gate.
 *
 * Throws an `Error` that names the runs when a side has several completed runs of a series and no
 * run has a value for any `by` name: nothing tells those runs apart, so the latest run would stand
 * for all of them. An empty `by` accepts unlabeled histories. Throws too when both sides choose
 * the same run id: a run compared with itself proves no change.
 */
export function compareRuns(
  base: readonly HistoryRun[],
  head: readonly HistoryRun[],
  options: CompareOptions = {},
): Comparison {
  const { by = DEFAULT_BY } = options;
  const gate = resolveGate(options);
  const pairings = pairRuns(base, head, by);
  rejectAmbiguousRuns(pairings, by);
  const evals: EvalComparison[] = [];
  const notCompared: NotCompared[] = [];
  for (const pairing of pairings) {
    const result = compareSeries(pairing, gate);
    if ('regression' in result) evals.push(result);
    else notCompared.push(result);
  }
  return {
    by: [...by],
    gate,
    evals,
    notCompared,
    regressed: evals.some(({ regression }) => regression !== null),
  };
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
    "Give each run a label that tells it apart, for example labels: { model: '<model>' }, or choose other names with --by, for example config.model. --by= pairs the latest completed run of each eval.",
  ].join('\n');
}

/** The comparison of one series, or why it cannot be compared. */
function compareSeries(
  { name, key, base, head }: Pairing,
  gate: GateRule,
): EvalComparison | NotCompared {
  const baseLatest = latestCompleted(base);
  const headLatest = latestCompleted(head);
  if (!(baseLatest && headLatest)) {
    return { name, key, base: sideState(base, baseLatest), head: sideState(head, headLatest) };
  }
  if (baseLatest.run.runId === headLatest.run.runId) {
    throw new Error(
      `cannot compare eval "${name}": base and head chose the same run id ${baseLatest.run.runId}; choose two different runs`,
    );
  }
  const cases = pairCases(baseLatest.run, headLatest.run);
  // Rates need verdicts in both runs. Errors, removed gated cases and partial coverage still
  // fail the gate when there is no rate to compare.
  const lost = cases.pairs.some(({ base: before, head: after }) => endedInError(before, after));
  const removed = removedCases(baseLatest.run, headLatest.run, gate);
  if (
    cases.counted.length === 0 &&
    !lost &&
    removed.length === 0 &&
    partialRun(headLatest.run) === undefined &&
    !(
      gate.maxCost !== undefined &&
      (headLatest.run.cost == null || headLatest.run.cost > gate.maxCost)
    )
  ) {
    const { uncounted, inputChanged, onlyBase, onlyHead } = cases;
    return {
      name,
      key,
      base: 'completed',
      head: 'completed',
      cases: { uncounted, inputChanged, onlyBase, onlyHead },
    };
  }
  return compareEval(name, key, baseLatest, headLatest, cases, gate);
}

function latestCompleted(runs: readonly HistoryRun[]): Latest | undefined {
  const run = runs
    .filter((candidate) => candidate.completed)
    .sort(byStartTime)
    .at(-1);
  return run && { run, runs: runs.length };
}

function sideState(runs: readonly HistoryRun[], latest: Latest | undefined): SideState {
  if (latest) return 'completed';
  return runs.length > 0 ? 'incomplete' : 'none';
}

function pairCases(base: HistoryRun, head: HistoryRun): CasePairs {
  const baseCases = new Map(base.cases.map((record) => [record.caseId, record]));
  const headCases = new Map(head.cases.map((record) => [record.caseId, record]));
  const pairs: Pair[] = [];
  const inputChanged: string[] = [];
  for (const [caseId, record] of baseCases) {
    const other = headCases.get(caseId);
    if (!other) continue;
    if (inputDiffers(record, other)) inputChanged.push(caseId);
    else pairs.push({ base: record, head: other });
  }
  // A case has a verdict when it passed or failed. The rates cover the cases that have one in both
  // runs, so that both sides count the same cases.
  const counted: Pair[] = [];
  const uncounted: string[] = [];
  for (const pair of pairs) {
    const verdicts = [pair.base, pair.head].every(
      ({ outcome }) => outcome === 'pass' || outcome === 'fail',
    );
    if (verdicts) counted.push(pair);
    else uncounted.push(pair.base.caseId);
  }
  return {
    pairs,
    counted,
    uncounted: uncounted.sort(compareNames),
    inputChanged: inputChanged.sort(compareNames),
    onlyBase: idsMissingFrom(baseCases, headCases),
    onlyHead: idsMissingFrom(headCases, baseCases),
  };
}

/**
 * True when both runs recorded the hash of the input of the case and the hashes differ. A run that
 * did not record it (an earlier writer, a case that did not start, a test body that never called
 * `run`) gives no proof of a change, so the case compares as before: a body that failed before its
 * `run` call must still show as a regression.
 */
function inputDiffers(base: CaseRecord, head: CaseRecord): boolean {
  return (
    base.inputHash !== undefined &&
    head.inputHash !== undefined &&
    base.inputHash !== head.inputHash
  );
}

function compareEval(
  name: string,
  key: string[],
  base: Latest,
  head: Latest,
  { pairs, counted, uncounted, inputChanged, onlyBase, onlyHead }: CasePairs,
  gate: GateRule,
): EvalComparison {
  const rates = rateChanges(
    counted.map((pair) => pair.base),
    counted.map((pair) => pair.head),
  );
  const flips = caseFlips(pairs, gate);
  const checkFlips = setCheckFlips(base.run, head.run);
  const baseMetrics = metricMeans([base.run]);
  const headMetrics = metricMeans([head.run]);
  return {
    name,
    key,
    base: runRef(base),
    head: runRef(head),
    differences: differences(base.run, head.run),
    cases: { compared: pairs.length, uncounted, inputChanged, onlyBase, onlyHead },
    rates,
    ...((base.run.tokens || head.run.tokens || base.run.cost != null || head.run.cost != null) && {
      usage: changes(usageValues(base.run), usageValues(head.run)),
    }),
    ...((Object.keys(baseMetrics).length > 0 || Object.keys(headMetrics).length > 0) && {
      metrics: changes(baseMetrics, headMetrics),
    }),
    tags: tagRates(counted),
    flips,
    checkFlips,
    regression: regressionOf(
      flips,
      checkFlips,
      rates,
      head.run,
      gate,
      removedCases(base.run, head.run, gate),
    ),
  };
}

function runRef({ run, runs }: Latest): RunRef {
  const { runId, time, labels, file, stoppedBy, policy } = run;
  return { runId, time, labels, file, runs, policy, ...(stoppedBy !== undefined && { stoppedBy }) };
}

/** The ids of the cases in `cases` that `other` does not have, sorted. */
function idsMissingFrom(
  cases: ReadonlyMap<string, CaseRecord>,
  other: ReadonlyMap<string, CaseRecord>,
): string[] {
  return [...cases.keys()].filter((caseId) => !other.has(caseId)).sort(compareNames);
}

/** The change of the pass rates, from the cases of the base run to the cases of the head run. */
function rateChanges(base: readonly CaseRecord[], head: readonly CaseRecord[]): PassRates {
  const before = estimates(base);
  const after = estimates(head);
  return {
    cases: rateChange(before.cases, after.cases),
    trials: rateChange(before.trials, after.trials),
  };
}

function rateChange(base: RateEstimate | null, head: RateEstimate | null): RateChange {
  return { base, head, change: base && head ? rateDifference(head, base) : null };
}

/** The pass rates per tag. A run counts a case for a tag when its own record of the case has it. */
function tagRates(pairs: readonly Pair[]): TagRates[] {
  const tags = new Set(pairs.flatMap(({ base, head }) => [...base.tags, ...head.tags]));
  return [...tags].sort(compareNames).map((tag) => ({
    tag,
    ...rateChanges(
      pairs.filter((pair) => pair.base.tags.includes(tag)).map((pair) => pair.base),
      pairs.filter((pair) => pair.head.tags.includes(tag)).map((pair) => pair.head),
    ),
  }));
}

function caseFlips(pairs: readonly Pair[], gate: GateRule): CaseFlip[] {
  return pairs
    .filter(({ base, head }) => base.outcome !== head.outcome)
    .map(({ base, head }) => ({
      caseId: base.caseId,
      kind: caseFlipKind(base, head, gate),
      base,
      head,
    }))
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
      return [{ name, kind: changeKind(before.outcome, after.outcome), base: before, head: after }];
    })
    .sort((a, b) => FLIP_ORDER[a.kind] - FLIP_ORDER[b.kind] || compareNames(a.name, b.name));
}

function differences(base: HistoryRun, head: HistoryRun): Difference[] {
  const dataset: Difference[] =
    base.dataset.hash === head.dataset.hash
      ? []
      : [{ kind: 'dataset', name: 'hash', base: base.dataset.hash, head: head.dataset.hash }];
  const policy = policyChanges(base.policy, head.policy).map(
    ({ field, previous, value }): Difference => ({
      kind: 'policy',
      name: field,
      base: policyValueText(previous),
      head: policyValueText(value),
    }),
  );
  const labelNames = new Set([...Object.keys(base.labels), ...Object.keys(head.labels)]);
  const labels = labelChanges(base.labels, head.labels, [...labelNames].sort(compareNames)).map(
    ({ label, previous, value }): Difference => ({
      kind: 'label',
      name: label,
      base: previous,
      head: value,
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
