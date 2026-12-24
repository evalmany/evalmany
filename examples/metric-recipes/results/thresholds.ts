// The threshold evidence of a wave: the sweep of a decision judge on development reports, and the rule
// that decides on the holdout whether the picked threshold beats the default 0.5 (see
// `results/README.md`, "Wave 4 results"). `summarize.ts` reads the reports and calls these functions;
// nothing here reads a file or calls a model.
//
// The rule, fixed before any holdout was read:
// - The candidate is the threshold that the sweep of the development reports picks (the pooled sweep of
//   all sets of a metric, when it has several). The holdout run was frozen with it.
// - On the first holdout run, a case passes at `t` when the value of the decision judge reaches `t`:
//   both verdicts, at 0.5 and at the candidate, come from the same recorded question values.
// - The statistic is the agreement at the candidate minus the agreement at 0.5, over all holdout cases
//   of the metric. Its interval is a 95% percentile bootstrap over groups (a group is kept or left out
//   whole), 2,000 resamples, from a seeded generator.
// - The default changes only if the lower bound of the interval is above 0.
import { arrayAt, recordOf, stringAt } from '../real/support.ts';
import { judgeValue, pickThreshold, type Question, type Report, type Sweep } from '../threshold.ts';

/** The seed of the bootstrap, and the number of resamples. */
export const SEED = 20261211;
export const RESAMPLES = 2000;
/** The threshold of a decision judge that the rule compares the candidate with. */
export const DEFAULT_THRESHOLD = 0.5;

/** A holdout case with the value that the decision judge gave it, from the recorded questions. */
export interface Rated {
  set: string;
  caseId: string;
  human: boolean;
  group: string;
  value: number;
}

interface Interval {
  low: number;
  high: number;
}

export interface Development {
  cases: number;
  passes: number;
  fails: number;
  sweep: Sweep[];
  picked: number;
  balancedAccuracy: number;
}

interface Agreement {
  n: number;
  /** Cases that the verdict at 0.5 and at the candidate got right. */
  agreedAtDefault: number;
  agreedAtCandidate: number;
  agreementAtDefault: number;
  agreementAtCandidate: number;
  /** The passes of human passes and the fails of human fails, at 0.5 and at the candidate. */
  rates: {
    default: { truePasses: number; trueFails: number };
    candidate: { truePasses: number; trueFails: number };
  };
  humanPasses: number;
  humanFails: number;
}

export interface PairedDifference extends Agreement {
  groups: number;
  difference: number;
  interval: Interval;
}

export interface Stability {
  /** The second run of the same freeze: its agreement at the candidate and at 0.5. */
  agreedAtCandidate: number;
  agreementAtCandidate: number;
  agreedAtDefault: number;
  agreementAtDefault: number;
  /** Cases whose verdict differs from the first run. */
  verdictFlipsAtCandidate: number;
  verdictFlipsAtDefault: number;
  largestValueChange: number;
}

export interface SetEvidence {
  set: string;
  development: Development;
  holdout: PairedDifference;
  stability: Stability;
}

export interface MetricEvidence {
  recipe: string;
  sets: SetEvidence[];
  /** The sweep of the development reports of all sets of the metric, pooled. */
  development: Development;
  candidate: number;
  holdout: PairedDifference;
  /** The outcome of the rule: the default changes only if the lower bound is above 0. */
  changesDefault: boolean;
  stability: Stability;
}

export interface Rule {
  statistic: string;
  default: number;
  interval: string;
  groupsOf: string;
  seed: number;
  resamples: number;
  outcome: string;
}

export interface ThresholdEvidence {
  rule: Rule;
  metrics: MetricEvidence[];
}

export const RULE: Rule = {
  statistic:
    'agreement at the candidate threshold minus agreement at 0.5, on the first holdout run, both verdicts from the same recorded question values',
  default: DEFAULT_THRESHOLD,
  interval: '95% percentile bootstrap',
  groupsOf: 'the group of each case in its fixture',
  seed: SEED,
  resamples: RESAMPLES,
  outcome: 'the default changes only if the lower bound of the interval is above 0',
};

/** The sweep of a development report, or of several reports pooled, as the evidence keeps it. */
function developmentOf(report: Report): Development {
  const pick = pickThreshold(report);
  return {
    cases: pick.cases,
    passes: pick.passes,
    fails: pick.fails,
    sweep: pick.sweep,
    picked: pick.picked,
    balancedAccuracy: pick.balanced,
  };
}

/** The recipe report of a parsed report file, complete and with no error. */
function recipeReport(file: unknown, recipe: string, where: string): Record<string, unknown> {
  const root = recordOf(file, where);
  const found = arrayAt(root, 'reports', where)
    .map((item) => recordOf(item, `${where}.reports`))
    .find((report) => report['id'] === recipe);
  if (found === undefined) throw new TypeError(`${where} has no report of ${recipe}`);
  if (found['complete'] !== true || arrayAt(found, 'errors', where).length > 0) {
    throw new Error(`${where}: the report of ${recipe} is not complete or has errors`);
  }
  return found;
}

/** The development sweep of one report file, or the pooled sweep of several files of one recipe. */
export function sweepOf(files: readonly unknown[], recipe: string, where: string): Development {
  const reports = files.map((file, index) => {
    const root = recordOf(file, `${where}[${index}]`);
    if (root['split'] !== 'development' || root['complete'] !== true) {
      throw new Error(`${where}[${index}] is not a complete development report`);
    }
    return recipeReport(file, recipe, `${where}[${index}]`);
  });
  if (reports.some((report) => report['trials'] !== undefined)) {
    throw new Error(`${recipe}: the report has trials; pick the threshold on a single-trial run`);
  }
  const results = reports.flatMap((report) => arrayAt(report, 'results', where));
  const decisionResults = reports.flatMap((report) => arrayAt(report, 'decisionResults', where));
  const ids = new Set(results.map((item) => stringAt(recordOf(item, where), 'caseId', where)));
  if (ids.size !== results.length)
    throw new Error(`${where}: a case is in two development reports`);
  return developmentOf({
    split: 'development',
    complete: true,
    reports: [{ id: recipe, results, decisionResults } as NonNullable<Report['reports']>[number]],
  });
}

/** The holdout cases of one decision run with their values and groups. */
export function ratedCases(
  file: unknown,
  recipe: string,
  set: string,
  groups: ReadonlyMap<string, string>,
  where: string,
): Rated[] {
  const root = recordOf(file, where);
  if (root['split'] !== 'holdout') throw new Error(`${where} is not a holdout report`);
  const report = recipeReport(file, recipe, where);
  const decided = new Map(
    arrayAt(report, 'decisionResults', where).map((item) => {
      const found = recordOf(item, `${where}.decisionResults`);
      return [
        stringAt(found, 'caseId', where),
        arrayAt(found, 'questions', where) as Question[],
      ] as const;
    }),
  );
  return arrayAt(report, 'results', where).map((item) => {
    const found = recordOf(item, `${where}.results`);
    const caseId = stringAt(found, 'caseId', where);
    const questions = decided.get(caseId);
    const group = groups.get(caseId);
    if (questions === undefined) throw new Error(`${where}: no decision result for ${caseId}`);
    if (group === undefined) throw new Error(`${where}: ${caseId} has no group in its fixture`);
    if (typeof found['human'] !== 'boolean') {
      throw new TypeError(`${where}: ${caseId} has no boolean human label`);
    }
    return {
      set,
      caseId,
      human: found['human'],
      group: `${set}|${group}`,
      value: judgeValue(recipe, caseId, questions),
    };
  });
}

const passes = (row: Rated, threshold: number) => row.value >= threshold;

function agreementOf(rows: readonly Rated[], candidate: number): Agreement {
  const at = (threshold: number) => ({
    agreed: rows.filter((row) => passes(row, threshold) === row.human).length,
    truePasses: rows.filter((row) => row.human && passes(row, threshold)).length,
    trueFails: rows.filter((row) => !(row.human || passes(row, threshold))).length,
  });
  const base = at(DEFAULT_THRESHOLD);
  const picked = at(candidate);
  return {
    n: rows.length,
    agreedAtDefault: base.agreed,
    agreedAtCandidate: picked.agreed,
    agreementAtDefault: base.agreed / rows.length,
    agreementAtCandidate: picked.agreed / rows.length,
    rates: {
      default: { truePasses: base.truePasses, trueFails: base.trueFails },
      candidate: { truePasses: picked.truePasses, trueFails: picked.trueFails },
    },
    humanPasses: rows.filter((row) => row.human).length,
    humanFails: rows.filter((row) => !row.human).length,
  };
}

/** mulberry32: a small seeded generator with the same numbers on every machine. */
export function generator(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = state;
    mixed = Math.imul(mixed ^ (mixed >>> 15), mixed | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * The 95% percentile interval of a statistic over groups: `RESAMPLES` seeded resamples, each drawing
 * as many groups as there are, with replacement, so that a group is kept or left out whole.
 * `statistic` reads the groups of one resample. An undefined statistic discards that draw;
 * keep drawing from the same generator until there are `RESAMPLES` usable values.
 */
function groupBootstrap<Group>(
  groups: readonly Group[],
  statistic: (drawn: readonly Group[]) => number | undefined,
): Interval {
  const random = generator(SEED);
  const values: number[] = [];
  for (let draw = 0; values.length < RESAMPLES; draw += 1) {
    if (draw === 10 * RESAMPLES) throw new Error('Too few usable group bootstrap draws');
    const value = statistic(
      groups.map(() => groups[Math.floor(random() * groups.length)] as Group),
    );
    if (value !== undefined) values.push(value);
  }
  values.sort((a, b) => a - b);
  return {
    low: values[Math.floor(0.025 * RESAMPLES)] as number,
    high: values[Math.ceil(0.975 * RESAMPLES) - 1] as number,
  };
}

interface ArmCounts {
  passes: number;
  fails: number;
  passGain: number;
  failGain: number;
}

function balancedChange(groups: readonly ArmCounts[]) {
  let humanPasses = 0;
  let humanFails = 0;
  let passGain = 0;
  let failGain = 0;
  for (const group of groups) {
    humanPasses += group.passes;
    humanFails += group.fails;
    passGain += group.passGain;
    failGain += group.failGain;
  }
  if (humanPasses === 0 || humanFails === 0) return undefined;
  const tpr = passGain / humanPasses;
  const tnr = failGain / humanFails;
  return { tpr, tnr, difference: (tpr + tnr) / 2 };
}

/**
 * Changes in TPR, TNR and balanced accuracy, challenger minus control on the same cases.
 * Keep whole groups together across arms. A draw missing either human class has no balanced
 * accuracy, so redraw it. An original sample missing a class cannot support this comparison.
 */
export function pairedBalancedAccuracy(
  rows: readonly { group: string; human: boolean; control: boolean; challenger: boolean }[],
) {
  const groups = new Map<string, ArmCounts>();
  for (const { group, human, control, challenger } of rows) {
    const counts = groups.get(group) ?? { passes: 0, fails: 0, passGain: 0, failGain: 0 };
    const gain = Number(challenger === human) - Number(control === human);
    if (human) {
      counts.passes++;
      counts.passGain += gain;
    } else {
      counts.fails++;
      counts.failGain += gain;
    }
    groups.set(group, counts);
  }
  const list = [...groups.values()];
  const change = balancedChange(list);
  if (!change) throw new Error('Paired balanced accuracy requires both classes');
  return {
    ...change,
    groups: list.length,
    interval: groupBootstrap(list, (drawn) => balancedChange(drawn)?.difference),
  };
}

/** The paired difference in agreement, candidate minus 0.5, with its bootstrap interval over groups. */
export function pairedDifference(rows: readonly Rated[], candidate: number): PairedDifference {
  const groups = new Map<string, { n: number; base: number; picked: number }>();
  for (const row of rows) {
    const group = groups.get(row.group) ?? { n: 0, base: 0, picked: 0 };
    group.n += 1;
    group.base += passes(row, DEFAULT_THRESHOLD) === row.human ? 1 : 0;
    group.picked += passes(row, candidate) === row.human ? 1 : 0;
    groups.set(row.group, group);
  }
  const list = [...groups.values()];
  const agreement = agreementOf(rows, candidate);
  return {
    ...agreement,
    groups: list.length,
    difference: (agreement.agreedAtCandidate - agreement.agreedAtDefault) / rows.length,
    interval: groupBootstrap(list, (drawn) => {
      let n = 0;
      let base = 0;
      let picked = 0;
      for (const group of drawn) {
        n += group.n;
        base += group.base;
        picked += group.picked;
      }
      return (picked - base) / n;
    }),
  };
}

/**
 * The 95% interval of an agreement that counts groups, not cases, as the unit: the percentile
 * bootstrap of the rule above (whole groups kept or left out, `RESAMPLES` resamples, `SEED`). The
 * SUMMARY shows it next to the Wilson interval for the rows whose cases share a group. Perfect
 * agreement has no width, so it gets no interval.
 */
export function groupInterval(rows: readonly { group: string; agreed: boolean }[]): Interval {
  const groups = new Map<string, { n: number; agreed: number }>();
  for (const row of rows) {
    const group = groups.get(row.group) ?? { n: 0, agreed: 0 };
    group.n += 1;
    group.agreed += row.agreed ? 1 : 0;
    groups.set(row.group, group);
  }
  return groupBootstrap([...groups.values()], (drawn) => {
    let n = 0;
    let agreed = 0;
    for (const group of drawn) {
      n += group.n;
      agreed += group.agreed;
    }
    return agreed / n;
  });
}

/** How the second run of the same freeze differs from the first. */
export function stabilityOf(
  first: readonly Rated[],
  second: readonly Rated[],
  candidate: number,
): Stability {
  const key = (row: Rated) => `${row.set}|${row.caseId}`;
  const byId = new Map(second.map((row) => [key(row), row]));
  let flipsAtCandidate = 0;
  let flipsAtDefault = 0;
  let largest = 0;
  for (const row of first) {
    const other = byId.get(key(row));
    if (other === undefined) throw new Error(`the second run has no ${row.caseId} of ${row.set}`);
    if (passes(other, candidate) !== passes(row, candidate)) flipsAtCandidate += 1;
    if (passes(other, DEFAULT_THRESHOLD) !== passes(row, DEFAULT_THRESHOLD)) flipsAtDefault += 1;
    largest = Math.max(largest, Math.abs(other.value - row.value));
  }
  if (second.length !== first.length) throw new Error('the two runs have different cases');
  const again = agreementOf(second, candidate);
  return {
    agreedAtCandidate: again.agreedAtCandidate,
    agreementAtCandidate: again.agreementAtCandidate,
    agreedAtDefault: again.agreedAtDefault,
    agreementAtDefault: again.agreementAtDefault,
    verdictFlipsAtCandidate: flipsAtCandidate,
    verdictFlipsAtDefault: flipsAtDefault,
    largestValueChange: largest,
  };
}

/** The reports of one set of a metric: the development report and the two holdout runs. */
export interface SetReports {
  set: string;
  development: unknown;
  first: unknown;
  second: unknown;
  /** The `settings.threshold` of the first and second run, from the freeze. */
  thresholds: [number, number];
  groups: ReadonlyMap<string, string>;
}

/** The evidence of one metric: the sweeps, the candidate, the paired difference and the stability. */
export function metricEvidence(
  recipe: string,
  sets: readonly SetReports[],
  where: string,
): MetricEvidence {
  const development = sweepOf(
    sets.map((set) => set.development),
    recipe,
    `${where} development`,
  );
  const candidate = development.picked;
  for (const set of sets) {
    if (set.thresholds.some((found) => found !== candidate)) {
      throw new Error(
        `${where}: the holdout runs of ${set.set} used the threshold ${set.thresholds.join(' and ')}, the sweep of the development reports picks ${candidate}`,
      );
    }
  }
  const rated = (pick: 'first' | 'second') =>
    sets.map((set) =>
      ratedCases(set[pick], recipe, set.set, set.groups, `${where}/${set.set} ${pick} run`),
    );
  const [first, second] = [rated('first'), rated('second')];
  const holdout = pairedDifference(first.flat(), candidate);
  return {
    recipe,
    sets: sets.map((set, index) => ({
      set: set.set,
      development: sweepOf([set.development], recipe, `${where}/${set.set} development`),
      holdout: pairedDifference(first[index] as Rated[], candidate),
      stability: stabilityOf(first[index] as Rated[], second[index] as Rated[], candidate),
    })),
    development,
    candidate,
    holdout,
    changesDefault: holdout.interval.low > 0,
    stability: stabilityOf(first.flat(), second.flat(), candidate),
  };
}
