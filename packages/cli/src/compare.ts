import { rateDifference } from '@trialkit/core';
import { labelChanges, policyChanges } from './changes.js';
import { JUDGE_FIELDS } from './decode.js';
import { policyValueText } from './format.js';
import { caseFlipKind, changeKind, regressionOf, resolveGate } from './gate.js';
import { estimates } from './rates.js';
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
  JudgeField,
  NotCompared,
  PassRates,
  RateChange,
  RateEstimate,
  RunRef,
  ScorerRecord,
  SideState,
  TagRates,
} from './types.js';
import { byStartTime, compareNames, label, MISSING } from './util.js';

/** The runs of one eval that have the same values of the `by` labels, on each side. */
interface Pairing {
  name: string;
  key: string[];
  base: HistoryRun[];
  head: HistoryRun[];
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
 * The cases of two runs: the ones that both have and that can be compared, the ids of the ones whose
 * input changed, and the ids of the ones that only one run has.
 */
interface CasePairs {
  pairs: Pair[];
  inputChanged: string[];
  onlyBase: string[];
  onlyHead: string[];
}

const DEFAULT_BY = ['model'];
const FLIP_ORDER: Record<FlipKind, number> = {
  regression: 0,
  flipped: 1,
  improvement: 2,
  change: 3,
};
const JUDGE_NAMES: Record<JudgeField, string> = {
  template: 'template',
  model: 'model',
  promptHash: 'prompt hash',
};

/**
 * Compares two sets of runs, for example the runs of the base branch and the runs of a pull
 * request. It pairs the runs by the eval and the values of the `by` labels (default: `model`). For
 * each pair of series, it takes the latest completed run of each side and compares the outcome of
 * each case and each set check, the pass rates (overall and per tag, over the cases that passed or
 * failed in both runs), and what differs between the runs: the dataset, the trial policy, the
 * scorers, the judges and the labels.
 *
 * It compares a case only when both runs ran the same input: a case whose `inputHash` differs
 * between the two runs is listed in `cases.inputChanged`, with no flip and no rate. A run or a case
 * without an input hash compares as before.
 *
 * An eval regressed when a case that `gateFlips` covers (default: the cases tagged `regression`)
 * or a set check changed from pass to fail or error, when `gateRate` is on (default) and the 95%
 * interval of the change of the trial pass rate is below 0, or when the head run stopped early. The
 * `regression` of each eval says which of these reasons apply. Any other case that changed from
 * pass to fail or error is `flipped`: it does not make the eval regress. Throws when `gateFlips`
 * or `gateRate` is not valid.
 *
 * A series that cannot be compared is listed in `notCompared`: a side has no completed run of it,
 * or no case can be compared (the two runs have no case in common, or every case in common has
 * another input).
 */
export function compareRuns(
  base: readonly HistoryRun[],
  head: readonly HistoryRun[],
  options: CompareOptions = {},
): Comparison {
  const { by = DEFAULT_BY } = options;
  const gate = resolveGate(options);
  const evals: EvalComparison[] = [];
  const notCompared: NotCompared[] = [];
  for (const pairing of pairRuns(base, head, by)) {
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

/** The runs of both sides, grouped by eval and values of the `by` labels, sorted by eval, then key. */
function pairRuns(
  base: readonly HistoryRun[],
  head: readonly HistoryRun[],
  by: readonly string[],
): Pairing[] {
  const pairings = new Map<string, Pairing>();
  for (const [side, runs] of [
    ['base', base],
    ['head', head],
  ] as const) {
    for (const run of runs) {
      const key = by.map((name) => label(run.labels, name) || MISSING);
      const id = JSON.stringify([run.evalName, key]);
      const pairing = pairings.get(id) ?? { name: run.evalName, key, base: [], head: [] };
      pairing[side].push(run);
      pairings.set(id, pairing);
    }
  }
  return [...pairings.values()].sort(
    (a, b) => compareNames(a.name, b.name) || compareNames(a.key.join(' · '), b.key.join(' · ')),
  );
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
  const cases = pairCases(baseLatest.run, headLatest.run);
  if (cases.pairs.length === 0) {
    const { inputChanged, onlyBase, onlyHead } = cases;
    return {
      name,
      key,
      base: 'completed',
      head: 'completed',
      cases: { inputChanged, onlyBase, onlyHead },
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
  return {
    pairs,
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
  { pairs, inputChanged, onlyBase, onlyHead }: CasePairs,
  gate: GateRule,
): EvalComparison {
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
  const rates = rateChanges(
    counted.map((pair) => pair.base),
    counted.map((pair) => pair.head),
  );
  const flips = caseFlips(pairs, gate);
  const checkFlips = setCheckFlips(base.run, head.run);
  return {
    name,
    key,
    base: runRef(base),
    head: runRef(head),
    differences: differences(base.run, head.run),
    cases: {
      compared: pairs.length,
      uncounted: uncounted.sort(compareNames),
      inputChanged,
      onlyBase,
      onlyHead,
    },
    rates,
    tags: tagRates(counted),
    flips,
    checkFlips,
    regression: regressionOf(flips, checkFlips, rates, head.run, gate),
  };
}

function runRef({ run, runs }: Latest): RunRef {
  const { runId, time, labels, file, stoppedBy } = run;
  return { runId, time, labels, file, runs, ...(stoppedBy !== undefined && { stoppedBy }) };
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
  return [...dataset, ...policy, ...scorerDifferences(base.scorers, head.scorers), ...labels];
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

/** One difference when the two sorted lists of values are not equal, else none. */
function valuesDifference(
  kind: DifferenceKind,
  name: string,
  base: readonly string[] = [],
  head: readonly string[] = [],
): Difference[] {
  const baseText = base.join(', ') || MISSING;
  const headText = head.join(', ') || MISSING;
  return baseText === headText ? [] : [{ kind, name, base: baseText, head: headText }];
}
