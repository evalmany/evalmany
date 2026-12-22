// The voice results (`results/voice.json`) follow from their own rows and from the committed
// manifests. The README, the summary, the spec, the scorer READMEs, the guide, the migration page and
// the comparison data quote them, so that these numbers have one source: each quote is recomputed
// from the rows, and a changed count, threshold, interval or status in any page fails here.
// No model, no key, no audio, no network.
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { rateDifference, wilson } from '@trialkit/core';
import { describe, expect, it } from 'vitest';
import { AFTER_MS, BEFORE_MS } from '../real/icsi-mrda.ts';
import { countBy } from '../real/support.ts';
import { generator, groupInterval, RESAMPLES, SEED } from '../results/thresholds.ts';
import { kappaStats, mcnemar } from './support.ts';

const read = (path: string) => readFile(fileURLToPath(new URL(path, import.meta.url)), 'utf8');

type Split = 'development' | 'holdout';
type Row = readonly unknown[];

interface Run {
  id: string;
  set: string;
  split: Split;
  columns: string[];
  cases: Row[];
  maxWer?: number;
  threshold?: number;
  model?: string;
  revision?: string;
  concurrency?: number;
  scorerThreshold?: number;
  timing?: string;
  frozen?: {
    at: string;
    threshold: number;
    developmentReportSha256: string;
    freezeSha256?: string;
  };
}

interface Costs {
  'harper-valley': { pilot: number; development: number };
  'icsi-mrda': {
    pilotWithShippedClient: number;
    pilot: number;
    development: number;
    probe: number;
  };
  vcc2020: { pilot: number; development: number; holdout: number };
  allsstar: { pilot: number; development: number; holdout: number };
  total: number;
  openrouterKeyUsage: number;
  allsstarKeyUsage: number;
  unit: string;
  allsstarUnit: string;
  allsstarKeyUsageNote: string;
  budgetUsd: number;
  allsstarBudgetUsd: number;
}

interface Voice {
  date: string;
  allsstarDate: string;
  runs: Run[];
  unanimous: {
    winner: string;
    comparator: string;
    freezeSha256: string;
    holdoutSha256: string;
    discardedFreezeSha256: string;
    costUsd: number;
    developmentGridSizes: Record<string, number>;
    discardedGridSizes: Record<string, number>;
    originalVotes: readonly (readonly [id: string, same: number, different: number])[];
    export: {
      opset: number;
      dynamo: boolean;
      axis: number;
      torch: string;
      onnx: string;
      onnxruntime: string;
      sha256: string;
      equivalence: readonly (readonly [seconds: number, cosine: number])[];
      minimumCosine: number;
    };
  };
  shippedClient: {
    pilot: { n: number; unmeasured: number };
    probe: { clips: number; clipMs: number; endPastClipMs: number[] };
  };
  costs: Costs;
}

interface ManifestCase {
  id: string;
  split: Split;
  group: string;
  label: boolean;
}

const voice = JSON.parse(await read('../results/voice.json')) as Voice;
const readme = await read('../results/README.md');
const summary = await read('../results/SUMMARY.md');

const runOf = (id: string): Run => {
  const found = voice.runs.find((item) => item.id === id);
  if (found === undefined) throw new Error(`no run ${id}`);
  return found;
};

async function manifestCases(set: string): Promise<ManifestCase[]> {
  const manifest = JSON.parse(await read(`../real/manifests/${set}.json`)) as {
    fixtures: { cases: ManifestCase[] }[];
  };
  return manifest.fixtures[0]?.cases ?? [];
}

async function vccTies(): Promise<number> {
  const manifest = JSON.parse(await read('../real/manifests/vcc2020.json')) as {
    fixtures: { rules: { dropped: { ties: number } } }[];
  };
  return manifest.fixtures[0]?.rules.dropped.ties ?? Number.NaN;
}

/** The seconds of audio of the clips that a set selects, which its manifest counts for each split. */
async function audioSeconds(set: string): Promise<Record<Split, number>> {
  const manifest = JSON.parse(await read(`../real/manifests/${set}.json`)) as {
    fixtures: { rules: { audioSeconds: Record<Split, number> } }[];
  };
  const missing = { development: Number.NaN, holdout: Number.NaN };
  return manifest.fixtures[0]?.rules.audioSeconds ?? missing;
}

// --- Statistics ---------------------------------------------------------------------------------

interface Judged {
  label: boolean;
  judge: boolean;
}

/** The counts of verdicts against labels, with the agreement, kappa and the rates of both classes. */
function tally(cases: readonly Judged[]) {
  const count = (label: boolean, judge: boolean) =>
    cases.filter((item) => item.label === label && item.judge === judge).length;
  const [tp, fn, fp, tn] = [
    count(true, true),
    count(true, false),
    count(false, true),
    count(false, false),
  ];
  const n = cases.length;
  const { kappa, interval } = kappaStats(
    cases.map(({ label, judge }) => ({ label, verdict: judge })),
  );
  const [tpr, tnr] = [tp / (tp + fn), tn / (fp + tn)];
  return {
    n,
    tp,
    fn,
    fp,
    tn,
    agreed: tp + tn,
    agreement: (tp + tn) / n,
    interval: wilson(tp + tn, n),
    kappa,
    kappaInterval: interval,
    tpr,
    tnr,
    balanced: (tpr + tnr) / 2,
  };
}
type Tally = ReturnType<typeof tally>;

const grid = (count: number, size: number) =>
  Array.from({ length: count }, (_, index) => (index * size) / 100);

function sweep<T extends { label: boolean }>(
  cases: readonly T[],
  thresholds: readonly number[],
  passes: (item: T, threshold: number) => boolean,
) {
  return thresholds.map((threshold) => ({
    threshold,
    ...tally(cases.map((item) => ({ label: item.label, judge: passes(item, threshold) }))),
  }));
}

/** The rule of the spec: the best balanced accuracy, the middle of the tied thresholds, the lower of two. */
function pickOf(table: readonly { threshold: number; balanced: number }[]) {
  const best = Math.max(...table.map((row) => row.balanced));
  const tied = table
    .filter((row) => Math.abs(row.balanced - best) < 1e-12)
    .map((row) => row.threshold);
  return { tied, pick: tied[Math.floor((tied.length - 1) / 2)] as number };
}

/** The chance that a case of `high` ranks above a case of `low`, a tie counting half. */
function auc(high: readonly number[], low: readonly number[]): number {
  let wins = 0;
  for (const above of high) {
    for (const below of low) wins += above === below ? 0.5 : Number(above > below);
  }
  return wins / (high.length * low.length);
}

const median = (values: readonly number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = (sorted.length - 1) / 2;
  return ((sorted[Math.floor(middle)] as number) + (sorted[Math.ceil(middle)] as number)) / 2;
};
const mean = (values: readonly number[]) => values.reduce((a, b) => a + b, 0) / values.length;

/** The seed that the run of ALLSSTAR gave the bootstraps of the AUC and of the paired difference. */
const STIMULUS_SEED = 1;

/** The 2.5th and the 97.5th percentile of the draws of a bootstrap. */
function percentiles(draws: number[]) {
  draws.sort((a, b) => a - b);
  return {
    low: draws[Math.floor(0.025 * draws.length)] as number,
    high: draws[Math.ceil(0.975 * draws.length) - 1] as number,
  };
}

/** A percentile bootstrap of the AUC that resamples the passes and the fails apart, one stimulus at a time. */
function aucInterval(passes: readonly number[], fails: readonly number[]) {
  const next = generator(STIMULUS_SEED);
  const draw = (values: readonly number[]) =>
    values.map(() => values[Math.floor(next() * values.length)] as number);
  return percentiles(
    Array.from({ length: RESAMPLES }, () => {
      const [drawnPasses, drawnFails] = [draw(passes), draw(fails)];
      return auc(drawnFails, drawnPasses);
    }),
  );
}

/** A percentile bootstrap of the paired difference in agreement: stimuli resampled with both verdicts. */
function pairedInterval(first: readonly boolean[], second: readonly boolean[]) {
  const next = generator(STIMULUS_SEED);
  const n = first.length;
  return percentiles(
    Array.from({ length: RESAMPLES }, () => {
      let delta = 0;
      for (let draw = 0; draw < n; draw++) {
        const at = Math.floor(next() * n);
        delta += Number(first[at]) - Number(second[at]);
      }
      return delta / n;
    }),
  );
}

// --- The rows of each run -----------------------------------------------------------------------

const calls = runOf('harper-valley-development').cases.map(
  ([id, label, session, words, edits]) => ({
    id: id as string,
    label: label as boolean,
    session: session as string,
    wer: (edits as number) / (words as number),
  }),
);
const hvbTable = sweep(calls, grid(20, 5), (call, limit) => call.wer <= limit);
const hvbPick = pickOf(hvbTable);
/** The row of a sweep at a limit. */
const rowAt = <T extends { threshold: number }>(table: readonly T[], limit: number): T => {
  const found = table.find((row) => Math.abs(row.threshold - limit) < 1e-9);
  if (found === undefined) throw new Error(`no limit ${limit}`);
  return found;
};
const hvbAt = (limit: number) => rowAt(hvbTable, limit);

function icsi(variant: string) {
  const cases = runOf(`icsi-mrda-development-${variant}`).cases.map(
    ([id, label, eligible, codes, ...speech]) => ({
      id: id as string,
      label: label as boolean,
      eligible: eligible as number,
      codes: codes as string[],
      speech: speech as number[],
    }),
  );
  const scored = cases.filter((item) => item.eligible > 0);
  const flagged = (item: { codes: string[] }) => item.codes.includes('caller-interruption');
  return {
    cases,
    noVerdict: cases.filter((item) => item.eligible === 0),
    flagged: cases.filter(flagged).length,
    ...tally(scored.map((item) => ({ label: item.label, judge: !flagged(item) }))),
  };
}

const cosinesOf = (id: string) =>
  runOf(id).cases.map(([name, label, cosine]) => ({
    id: name as string,
    label: label as boolean,
    cosine: cosine as number,
  }));
const [vccDevelopment, vccHoldout] = [
  cosinesOf('vcc2020-development'),
  cosinesOf('vcc2020-holdout'),
];
type Pair = (typeof vccHoldout)[number];
/** `voiceConsistency` clips a cosine to 0 to 1. */
const clip = (cosine: number) => Math.min(1, Math.max(0, cosine));
const vccTable = sweep(
  vccDevelopment,
  grid(101, 1),
  (pair, threshold) => clip(pair.cosine) >= threshold,
);
const vccPick = pickOf(vccTable);
const vccAt = (pairs: readonly Pair[], threshold = vccPick.pick) =>
  tally(pairs.map((pair) => ({ label: pair.label, judge: clip(pair.cosine) >= threshold })));
const vccRow = (threshold: number) => {
  const found = vccTable.find((row) => Math.abs(row.threshold - threshold) < 1e-9);
  if (found === undefined) throw new Error(`no cosine ${threshold}`);
  return found;
};
const [vccDev, vccHold] = [vccAt(vccDevelopment), vccAt(vccHoldout)];
const intact = vccHoldout.filter((pair) => pair.cosine >= 0);
const vccFirst = vccAt(intact);
const taskOf = (pair: Pair, task: string) => pair.id.includes(`_${task}-`);
const byTask = (pairs: readonly Pair[], task: string) =>
  vccAt(pairs.filter((pair) => taskOf(pair, task)));
const cosinesByLabel = (pairs: readonly Pair[], label: boolean) =>
  pairs.filter((pair) => pair.label === label).map((pair) => pair.cosine);

const vccAuc = (pairs: readonly Pair[]) =>
  auc(cosinesByLabel(pairs, true), cosinesByLabel(pairs, false));
const [vccDevAuc, vccHoldAuc] = [vccAuc(vccDevelopment), vccAuc(vccHoldout)];
const werOf = (label: boolean) =>
  calls.filter((call) => call.label === label).map((call) => call.wer);
const [rated5, rated3] = [werOf(true), werOf(false)];
const hvbAuc = auc(rated3, rated5);

// The talker of each ALLSSTAR stimulus is the group of its case in the committed manifest.
const talkerOf = new Map((await manifestCases('allsstar')).map(({ id, group }) => [id, group]));

// The stimuli of the two ALLSSTAR runs: the talker, the label of the listeners, the block of noise and the WER.
const stimuliOf = (id: string) =>
  runOf(id).cases.map(([name, label, snrDb, words, edits]) => ({
    id: name as string,
    talker: talkerOf.get(name as string) as string,
    label: label as boolean,
    snrDb: snrDb as number,
    wer: (edits as number) / (words as number),
  }));
const [allDevelopment, allHoldout] = [
  stimuliOf('allsstar-development'),
  stimuliOf('allsstar-holdout'),
];
type Stimulus = (typeof allHoldout)[number];

/** The `maxWer` that the scorer has by default, and that the development run of `allsstar` used. */
const DEFAULT_MAX_WER = 0.2;
const allTable = sweep(allDevelopment, grid(20, 5), (item, limit) => item.wer <= limit);
const allPick = pickOf(allTable);
const allAt = (limit: number) => rowAt(allTable, limit);
const allHoldoutAt = (limit: number) =>
  tally(allHoldout.map((item) => ({ label: item.label, judge: item.wer <= limit })));
const [allDev, allHold] = [allAt(allPick.pick), allHoldoutAt(allPick.pick)];
const [allDevDefault, allHoldDefault] = [allAt(DEFAULT_MAX_WER), allHoldoutAt(DEFAULT_MAX_WER)];

const werOfStimuli = (stimuli: readonly Stimulus[], label: boolean) =>
  stimuli.filter((item) => item.label === label).map((item) => item.wer);
const [allPassDev, allFailDev] = [
  werOfStimuli(allDevelopment, true),
  werOfStimuli(allDevelopment, false),
];
const [allPassHold, allFailHold] = [
  werOfStimuli(allHoldout, true),
  werOfStimuli(allHoldout, false),
];
/** The AUC of a low WER for a stimulus that the listeners passed, with its bootstrap interval. */
const allAuc = {
  development: {
    value: auc(allFailDev, allPassDev),
    interval: aucInterval(allPassDev, allFailDev),
  },
  holdout: {
    value: auc(allFailHold, allPassHold),
    interval: aucInterval(allPassHold, allFailHold),
  },
};

/** The stimuli in the bands of WER that the README shows: 0, above 0 to 0.20, above 0.20 to 0.50, above 0.50. */
const bandsOf = (wers: readonly number[]) => [
  wers.filter((wer) => wer === 0).length,
  wers.filter((wer) => wer > 0 && wer <= 0.2).length,
  wers.filter((wer) => wer > 0.2 && wer <= 0.5).length,
  wers.filter((wer) => wer > 0.5).length,
];

/** Whether the verdict of each holdout stimulus matches its label, at a limit. */
const matchesAt = (limit: number) => allHoldout.map((item) => item.wer <= limit === item.label);
const [matchesFrozen, matchesDefault] = [matchesAt(allPick.pick), matchesAt(DEFAULT_MAX_WER)];
const verdicts = (frozen: boolean, fallback: boolean) =>
  matchesFrozen.filter((ok, index) => ok === frozen && matchesDefault[index] === fallback).length;
/** The holdout verdicts at the frozen limit and at the default, on the same stimuli. */
const allPaired = {
  both: verdicts(true, true),
  onlyFrozen: verdicts(true, false),
  onlyDefault: verdicts(false, true),
  neither: verdicts(false, false),
  difference: (verdicts(true, false) - verdicts(false, true)) / allHoldout.length,
  interval: pairedInterval(matchesFrozen, matchesDefault),
  p: mcnemar(verdicts(true, false), verdicts(false, true)),
};

/** The agreement of some stimuli at a limit, with the interval that resamples whole talkers. */
const byTalker = (stimuli: readonly Stimulus[], limit: number) =>
  groupInterval(
    stimuli.map((item) => ({ group: item.talker, agreed: item.wer <= limit === item.label })),
  );

/** The sentence of the HINT lists that a stimulus has the talker read: `HT1_S039`. */
const sentenceOf = (item: Stimulus) => /_(HT[12]_S\d+)_/.exec(item.id)?.[1] as string;
const talkerHoldout = byTalker(allHoldout, allPick.pick);

// --- What the pages say about the default limit and the pick ------------------------------------

/** The default `maxWer` and the pick of development, as the pages write them. */
const [defaultLimit, pickLimit] = [DEFAULT_MAX_WER.toFixed(2), allPick.pick.toFixed(2)];

/** The start of the paired comparison: the holdout does not show the pick better than the default. */
const notBetter = `The holdout does not show ${pickLimit} better than the default ${defaultLimit}`;

/** The sentence of every page that names the pick: the default stays, and the pick is a starting point. */
const startingPoint = (...names: string[]) => {
  const shown = names.map((name) => `\`${name}\``).join(' / ');
  return `The default ${shown} stays ${defaultLimit}, and ${pickLimit} is a starting point`;
};
const defaultStays = (...names: string[]) =>
  `${startingPoint(...names)}, because the holdout does not show it better`;

// --- The status of each scorer ------------------------------------------------------------------

/** The bars of `calibrated`, and the values of a verdict that ignores the case (spec/calibration.md). */
const BARS = { agreement: 0.7, kappa: 0.4 };
const CHANCE = { agreement: 0.5, kappa: 0 };

const holds = ({ low, high }: { low: number; high: number }, value: number) =>
  low <= value && value <= high;

/** The sets that the spec never puts above `indicative`: ICSI measures tags, ALLSSTAR rebuilds its clips. */
const CAPPED = ['icsi-mrda', 'allsstar'];

/** The status of a scorer on its set by the rule of the spec. `holdout` is its complete holdout run. */
function statusOf(set: string, development: Tally, holdout?: Tally) {
  if (
    holds(development.interval, CHANCE.agreement) &&
    holds(development.kappaInterval, CHANCE.kappa)
  ) {
    return 'uncalibrated';
  }
  const bars =
    holdout !== undefined &&
    holdout.interval.low >= BARS.agreement &&
    holdout.kappaInterval.low >= BARS.kappa;
  return bars && !CAPPED.includes(set) ? 'calibrated' : 'indicative';
}

const status = {
  voiceConsistency: statusOf('vcc2020', vccDev, vccHold),
  speechIntelligibility: statusOf('allsstar', allDev, allHold),
  harperValley: statusOf('harper-valley', hvbAt(0.2)),
  turnTakingNaturalness: statusOf('icsi-mrda', icsi('hosted')),
};

// The limits of the scorer that the README names, from its source.
const scorerSource = await read('../../../packages/scorers/src/turn-taking-naturalness.ts');
const limitOf = (name: string) => {
  const found = new RegExp(`const ${name} = (\\d+);`).exec(scorerSource);
  if (found === null) throw new Error(`no constant ${name}`);
  return Number(found[1]);
};
const [COLLISION, BACKS_OFF, CALLER_LINE, LONG_SILENCE] = [
  limitOf('COLLISION'),
  limitOf('BACKS_OFF'),
  limitOf('CALLER_LINE'),
  limitOf('LONG_SILENCE'),
];

// --- The text of the pages ----------------------------------------------------------------------

const pct = (value: number) => `${(value * 100).toFixed(1)}%`;
const whole = (value: number) => `${(value * 100).toFixed(0)}%`;
const signed = (value: number) => `${value >= 0 ? '+' : ''}${(value * 100).toFixed(1)}`;
const bounds = (low: number, high: number) =>
  `${(low * 100).toFixed(1)} to ${(high * 100).toFixed(1)}`;
/** A holdout rate minus a development rate as two independent samples: the difference and its Newcombe interval. */
const compare = (hits: [number, number], other: [number, number]) => {
  const found = rateDifference({ passes: hits[0], n: hits[1] }, { passes: other[0], n: other[1] });
  expect(found.low).toBeLessThan(0);
  expect(found.high).toBeGreaterThan(0);
  return `${signed(found.difference)} points (${signed(found.low)} to ${signed(found.high)})`;
};
const agreementCell = (found: Tally) =>
  `${pct(found.agreement)} (${bounds(found.interval.low, found.interval.high)})`;
const rateCell = (hits: number, total: number) => `${pct(hits / total)} (${hits}/${total})`;
const tprCell = (found: Tally) => rateCell(found.tp, found.tp + found.fn);
const tnrCell = (found: Tally) => rateCell(found.tn, found.fp + found.tn);
const wholeCell = (found: Tally) =>
  `${whole(found.agreement)} (${(found.interval.low * 100).toFixed(0)} to ${(found.interval.high * 100).toFixed(0)})`;
// The kappa of the development run of `vcc2020` is 0.525, a tie: round to 6 digits first, so that
// the noise of the last bit does not decide the second digit.
const kappaCell = (found: Tally) => Number(found.kappa.toFixed(6)).toFixed(2);
const usd = (value: number) => `$${value.toFixed(4)}`;
/** A limit as the README writes it: `1,500 ms`. */
const inMs = (value: number) => `${value.toLocaleString('en-US')} ms`;

/** The cells of the Markdown table rows of a text, without the header rule. */
const cellsOfRows = (text: string) =>
  text
    .split('\n')
    .filter((line) => line.startsWith('| ') && !line.startsWith('| ---'))
    .map((line) =>
      line
        .split('|')
        .slice(1, -1)
        .map((cell) => cell.trim()),
    );

const results = readme.split('\n## Voice results\n')[1]?.split('\n## ')[0] ?? '';
const part = (heading: string) => results.split(`\n### ${heading}\n`)[1]?.split('\n### ')[0] ?? '';
const voiceSummary = summary.split('\n## Voice scorers\n')[1]?.split('\n## ')[0] ?? '';

/** The text has each quote. A quote holds a number that the rows give, with the words around it. */
function expectQuotes(text: string, ...quotes: string[]) {
  for (const quote of quotes) expect(text.includes(quote), quote).toBe(true);
}

// --- voice.json ---------------------------------------------------------------------------------

describe('results/voice.json', () => {
  it.each(voice.runs.map((run) => [run.id, run] as const))(
    '%s: holds the cases of its split in the manifest, with their labels',
    async (_id, run) => {
      const wanted = new Map(
        (await manifestCases(run.set))
          .filter((item) => item.split === run.split)
          .map((item) => [item.id, item.label] as const),
      );
      const held = new Map(run.cases.map((row) => [row[0] as string, row[1] as boolean] as const));
      expect(run.cases).toHaveLength(held.size);
      expect([...held]).toHaveLength(wanted.size);
      expect(Object.fromEntries(held)).toEqual(Object.fromEntries(wanted));
      expect(run.columns.slice(0, 2)).toEqual(['id', 'label']);
      for (const row of run.cases) expect(row).toHaveLength(run.columns.length);
    },
  );

  it('gives each call the session of the committed sample', async () => {
    const sample = JSON.parse(
      await read('../real/samples/harper-valley/speech-intelligibility.v1.json'),
    ) as { cases: { evalCase: { id: string; metadata: { session: string } } }[] };
    const sessions = new Map(
      sample.cases.map(({ evalCase }) => [evalCase.id, evalCase.metadata.session] as const),
    );
    expect(calls.map((call) => sessions.get(call.id))).toEqual(calls.map((call) => call.session));
  });

  it('runs the four ICSI variants on the same cases in the same order', () => {
    const ids = (variant: string) => icsi(variant).cases.map((item) => item.id);
    for (const variant of ['window', 'acts', 'energy']) expect(ids(variant)).toEqual(ids('hosted'));
  });

  it('froze the pick of development before the holdout, by the rule of the spec', () => {
    expect(vccPick.tied).toEqual([0.37, 0.41]);
    expect(vccPick.pick).toBe(0.37);
    const [development, holdout] = [runOf('vcc2020-development'), runOf('vcc2020-holdout')];
    expect(holdout.frozen?.threshold).toBe(vccPick.pick);
    expect(holdout.frozen?.at).toBe('2026-12-16T10:32:44.428Z');
    expect(holdout.frozen?.developmentReportSha256).toMatch(/^[0-9a-f]{64}$/);
    expect([holdout.model, holdout.revision]).toEqual([development.model, development.revision]);
    expect(holdout.revision).toMatch(/^0f99f2d[0-9a-f]{33}$/);
  });

  it('froze the maxWer of ALLSSTAR before its holdout, by the rule of the spec', () => {
    expect(allPick).toEqual({ tied: [0.15], pick: 0.15 });
    const [development, holdout] = [runOf('allsstar-development'), runOf('allsstar-holdout')];
    expect(development.maxWer).toBe(DEFAULT_MAX_WER);
    expect(holdout.maxWer).toBe(allPick.pick);
    expect(holdout.frozen?.threshold).toBe(allPick.pick);
    expect(holdout.frozen?.at).toBe('2026-12-21T23:34:08.989Z');
    expect(holdout.frozen?.developmentReportSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(holdout.frozen?.freezeSha256).toMatch(/^[0-9a-f]{64}$/);
    expect([holdout.model, holdout.concurrency]).toEqual([
      development.model,
      development.concurrency,
    ]);
  });

  it('picks maxWer of Harper Valley Bank by the same rule, and the default is its first run', () => {
    expect(hvbPick).toEqual({ tied: [0.15, 0.2], pick: 0.15 });
    expect(runOf('harper-valley-development').maxWer).toBe(0.2);
  });

  it('adds up its spend', () => {
    const { costs } = voice;
    const earlier = [costs['harper-valley'], costs['icsi-mrda'], costs.vcc2020]
      .flatMap((set) => Object.values(set))
      .reduce((a, b) => a + b, 0);
    const allsstar = Object.values(costs.allsstar).reduce((a, b) => a + b, 0);
    expect(earlier + allsstar).toBeCloseTo(costs.total, 4);
    expect(earlier).toBeLessThan(costs.budgetUsd);
    expect(allsstar).toBeLessThan(costs.allsstarBudgetUsd);
    // The counter of the key checks each part on its own. No reading covers both parts.
    expect(Math.abs(earlier - costs.openrouterKeyUsage)).toBeLessThan(0.002);
    expect(Math.abs(allsstar - costs.allsstarKeyUsage)).toBeLessThan(0.0005);
  });
});

// --- The README ---------------------------------------------------------------------------------

describe('the voice results of the README', () => {
  it('has the sections that the other pages link to', () => {
    for (const heading of [
      'Voice results by set',
      'Voice consistency on VCC 2020',
      'Speech intelligibility on Harper Valley Bank',
      'Speech intelligibility on ALLSSTAR',
      'Turn-taking naturalness on ICSI and MRDA',
      'Why no holdout ran for two sets',
      'Voice costs',
      'Voice limits',
      'Voice reproduction',
    ]) {
      expect(part(heading).length, heading).toBeGreaterThan(100);
    }
  });

  it('gives the status of each scorer and separates the scoped unanimous result', async () => {
    expect(status).toEqual({
      voiceConsistency: 'indicative',
      speechIntelligibility: 'indicative',
      harperValley: 'uncalibrated',
      turnTakingNaturalness: 'uncalibrated',
    });
    expect(voice.runs.filter((run) => run.split === 'holdout').map((run) => run.set)).toEqual([
      'vcc2020',
      'allsstar',
      'vcc2020-unanimous',
      'vcc2020-unanimous',
    ]);
    for (const [set, holdout] of [
      ['vcc2020', vccHold],
      ['allsstar', allHold],
    ] as const) {
      const wanted = (await manifestCases(set)).filter((item) => item.split === 'holdout');
      expect(holdout.n, set).toBe(wanted.length);
    }
    expectQuotes(
      results,
      `\`voiceConsistency\` stays \`${status.voiceConsistency}\`. On the ${vccHold.n} holdout pairs of \`vcc2020\`, its pair-cosine step (ECAPA-TDNN at the cosine ${vccPick.pick} that development picked) agrees with listeners on ${agreementCell(vccHold)}`,
      `On the ${allHold.n} holdout stimuli of \`allsstar\`, \`speechIntelligibility\` at the \`maxWer\` ${allPick.pick} that development picked agrees with listeners on ${agreementCell(allHold)}, and its status on that set is \`${status.speechIntelligibility}\` because its clips are rebuilt, not the files that the listeners heard. ${startingPoint('maxWer')}`,
      `On \`harper-valley\`, \`speechIntelligibility\` did not show a signal on development, and neither did \`turnTakingNaturalness\` on \`icsi-mrda\`, so no holdout ran for them, and their status is \`${status.harperValley}\``,
      'Each set measures agreement with the people who rated, tagged or listened to it, not the speech of a voice agent.',
    );
  });

  it('states the rule of the status, and that the threshold of ICSI is no cutoff', () => {
    expectQuotes(
      results,
      `lower bounds of at least ${BARS.agreement} for agreement and ${BARS.kappa} for kappa`,
      `the 95% intervals of its agreement and kappa hold ${CHANCE.agreement} and ${CHANCE.kappa}`,
      '`icsi-mrda` is never above it, and `allsstar` stays there until its stimuli are checked against the files that the listeners heard',
      `The scorer ran at its default \`threshold\` of ${runOf('icsi-mrda-development-hosted').scorerThreshold}`,
      `The \`allsstar\` development run called the scorer at ${DEFAULT_MAX_WER.toFixed(2)} and its holdout at ${allPick.pick}`,
    );
  });

  it('lists each set in a table', () => {
    const cosine = vccPick.pick.toFixed(2);
    const maxWer = (limit: number) => `development, \`maxWer\` ${limit.toFixed(2)}`;
    const rows = [
      [
        '`vcc2020`',
        '`voiceConsistency` (pair-cosine step)',
        `holdout, cosine ${cosine}`,
        vccHold,
        status.voiceConsistency,
      ],
      [
        '`vcc2020`',
        '`voiceConsistency` (pair-cosine step)',
        `development, cosine ${cosine} (picked here)`,
        vccDev,
        status.voiceConsistency,
      ],
      [
        '`harper-valley`',
        '`speechIntelligibility`',
        `${maxWer(runOf('harper-valley-development').maxWer ?? Number.NaN)} (default)`,
        hvbAt(0.2),
        status.harperValley,
      ],
      [
        '`harper-valley`',
        '`speechIntelligibility`',
        `${maxWer(hvbPick.pick)} (picked here)`,
        hvbAt(hvbPick.pick),
        status.harperValley,
      ],
      [
        '`allsstar`',
        '`speechIntelligibility`',
        `holdout, \`maxWer\` ${allPick.pick.toFixed(2)} (frozen)`,
        allHold,
        status.speechIntelligibility,
      ],
      [
        '`allsstar`',
        '`speechIntelligibility`',
        `holdout, \`maxWer\` ${DEFAULT_MAX_WER.toFixed(2)} (default, descriptive)`,
        allHoldDefault,
        status.speechIntelligibility,
      ],
      [
        '`allsstar`',
        '`speechIntelligibility`',
        `${maxWer(allPick.pick)} (picked here)`,
        allDev,
        status.speechIntelligibility,
      ],
      [
        '`allsstar`',
        '`speechIntelligibility`',
        `${maxWer(DEFAULT_MAX_WER)} (default)`,
        allDevDefault,
        status.speechIntelligibility,
      ],
      [
        '`icsi-mrda`',
        '`turnTakingNaturalness`',
        'development, speech times of `whisper-1`, caller-event rule',
        icsi('hosted'),
        status.turnTakingNaturalness,
      ],
    ] as const;
    expect(cellsOfRows(part('Voice results by set'))).toEqual(
      expect.arrayContaining(
        rows.map(([set, scorer, run, found, rowStatus]) => [
          set,
          scorer,
          run,
          String(found.n),
          agreementCell(found),
          kappaCell(found),
          tprCell(found),
          tnrCell(found),
          rowStatus,
        ]),
      ),
    );
    expectQuotes(
      results,
      'The cases of `allsstar` share talkers and sentences, so its intervals can be too narrow: [its section](#speech-intelligibility-on-allsstar) checks the agreement by talker',
    );
  });

  describe('VCC 2020', () => {
    const text = part('Voice consistency on VCC 2020');

    it('says how the ranking and the bars came out', () => {
      const [agreementBar, kappaBar] = [whole(BARS.agreement), BARS.kappa.toFixed(2)];
      expectQuotes(
        results,
        `(AUC ${vccDevAuc.toFixed(3)} on development, ${vccHoldAuc.toFixed(3)} on holdout)`,
        `The cosine ${vccPick.pick} gave ${pct(vccDev.agreement)} on development and ${pct(vccHold.agreement)} on the holdout`,
        `The lower bounds on the holdout are ${pct(vccHold.interval.low)} and ${vccHold.kappaInterval.low.toFixed(2)}, and the bars are ${agreementBar} and ${kappaBar}`,
      );
      expectQuotes(
        text,
        `the lower bound of the holdout agreement, ${pct(vccHold.interval.low)}, misses the bar of ${agreementBar}, and the lower bound of kappa, ${vccHold.kappaInterval.low.toFixed(2)}, misses ${kappaBar}`,
      );
    });

    it('shows the sweep of development around the pick, and the tie that the rule broke', () => {
      const shown = [0.3, 0.35, 0.37, 0.4, 0.45, 0.5, 0.6];
      expect(cellsOfRows(text)).toEqual(
        expect.arrayContaining(
          shown.map((threshold) => {
            const row = vccRow(threshold);
            const name =
              threshold === vccPick.pick ? `${threshold.toFixed(2)} (pick)` : threshold.toFixed(2);
            return [name, pct(row.agreement), pct(row.tpr), pct(row.tnr)];
          }),
        ),
      );
      const [first, last] = [vccTable[0], vccTable.at(-1)];
      expectQuotes(
        text,
        `Development swept the threshold from ${first?.threshold.toFixed(2)} to ${last?.threshold.toFixed(2)} in steps of 0.01`,
        `Two thresholds tie on the best value, ${vccPick.tied.map((t) => t.toFixed(2)).join(' and ')}`,
      );
    });

    it('names the model and its revision, and the freeze of the pick before the holdout', () => {
      const { model, revision, frozen } = runOf('vcc2020-holdout');
      expectQuotes(
        text,
        `(\`${model}\`, revision \`${revision?.slice(0, 7)}\`)`,
        `the hash of the development report at ${frozen?.at.replace(/\.\d+Z$/, 'Z')}`,
        `The holdout ran once at ${frozen?.threshold}, and nothing was swept or picked on it`,
      );
    });

    it('gives the repaired and the first scoring run', () => {
      const dropped = vccHoldout.filter((pair) => pair.cosine < 0);
      expect(dropped).toHaveLength(1);
      expectQuotes(
        text,
        `a cosine of ${dropped[0]?.cosine.toFixed(4)}`,
        `The first run, with ${vccFirst.n} pairs, gave ${agreementCell(vccFirst)} and kappa ${kappaCell(vccFirst)}`,
        `the same embeddings scored all ${vccHoldout.length} pairs`,
      );
    });

    it('compares the holdout with development as two independent samples', () => {
      expect(cellsOfRows(text)).toEqual(
        expect.arrayContaining([
          [
            'Agreement',
            rateCell(vccDev.agreed, vccDev.n),
            rateCell(vccHold.agreed, vccHold.n),
            compare([vccHold.agreed, vccHold.n], [vccDev.agreed, vccDev.n]),
          ],
          [
            'TPR',
            tprCell(vccDev),
            tprCell(vccHold),
            compare([vccHold.tp, vccHold.tp + vccHold.fn], [vccDev.tp, vccDev.tp + vccDev.fn]),
          ],
          [
            'TNR',
            tnrCell(vccDev),
            tnrCell(vccHold),
            compare([vccHold.tn, vccHold.fp + vccHold.tn], [vccDev.tn, vccDev.fp + vccDev.tn]),
          ],
        ]),
      );
    });

    it('gives the agreement by task and the mean cosines', () => {
      const rows = [
        ['intra-lingual', 'intra'],
        ['cross-lingual', 'cross'],
      ] as const;
      expect(cellsOfRows(text)).toEqual(
        expect.arrayContaining(
          rows.map(([name, task]) => {
            const [development, holdout] = [byTask(vccDevelopment, task), byTask(vccHoldout, task)];
            return [
              name,
              rateCell(development.agreed, development.n),
              rateCell(holdout.agreed, holdout.n),
            ];
          }),
        ),
      );
      const [same, different] = [true, false].map((label) =>
        mean(cosinesByLabel(vccHoldout, label)).toFixed(3),
      );
      expectQuotes(
        text,
        `The mean cosine on the holdout is ${same} for one-speaker pairs and ${different} for two-speaker pairs`,
      );
    });
  });

  describe('Harper Valley Bank', () => {
    const text = part('Speech intelligibility on Harper Valley Bank');

    it('shows the sweep of maxWer and the pick', () => {
      const shown: [string, number][] = [
        ['0.00', 0],
        ['0.05', 0.05],
        ['0.10', 0.1],
        ['0.15 (pick)', 0.15],
        ['0.20 (default)', 0.2],
        ['0.25 to 0.35', 0.25],
        ['0.40 to 0.95', 0.4],
      ];
      const cells = (row: ReturnType<typeof hvbAt>) => [
        pct(row.agreement),
        pct(row.tpr),
        pct(row.tnr),
      ];
      expect(cellsOfRows(text)).toEqual(
        expect.arrayContaining(shown.map(([name, limit]) => [name, ...cells(hvbAt(limit))])),
      );
      const same = (from: number, to: number) =>
        hvbTable
          .filter((row) => row.threshold >= from - 1e-9 && row.threshold <= to + 1e-9)
          .every((row) => cells(row).join() === cells(hvbAt(from)).join());
      expect([same(0.25, 0.35), same(0.4, 0.95)]).toEqual([true, true]);
      expectQuotes(
        text,
        `Two limits tie on the best balanced accuracy, ${hvbPick.tied.map((tied) => tied.toFixed(2)).join(' and ')}`,
      );
    });

    it('says that both classes are recognized well, and that no limit on the grid works', () => {
      const best = Math.max(...hvbTable.map((row) => row.balanced));
      const [first, last] = [hvbTable[0], hvbTable.at(-1)];
      const swept = `${first?.threshold.toFixed(2)} to ${last?.threshold.toFixed(2)}`;
      const above = (found: number[]) => found.filter((wer) => wer > 0.2).length;
      expectQuotes(
        results,
        `No \`maxWer\` on the tested grid (${swept}, step 0.05) gives a balanced accuracy above ${pct(best)}`,
        `(median WER ${pct(median(rated5))} and ${pct(median(rated3))})`,
        `The AUC of a low WER for a call rated 5 is ${hvbAuc.toFixed(3)}`,
      );
      expectQuotes(
        text,
        `of the ${calls.length} development calls`,
        `at its default \`maxWer\` ${runOf('harper-valley-development').maxWer?.toFixed(2)}`,
        `Development swept \`maxWer\` over a grid from ${first?.threshold.toFixed(2)} to ${last?.threshold.toFixed(2)} in steps of 0.05`,
        `${calls.filter((call) => call.wer === 0).length} of the ${calls.length} calls have a WER of 0, and ${above(rated5) + above(rated3)} are above 0.20 (${above(rated5)} rated 5 and ${above(rated3)} rated 3)`,
        `The median WER is ${pct(median(rated5))} for the calls rated 5 and ${pct(median(rated3))} for the calls rated 3`,
      );
    });

    it('shows the agreement of each session at the default limit', () => {
      const sessions = ['1', '2', '3'].map((number) => {
        const session = calls.filter((call) => call.session === `Little Harper Valley ${number}`);
        const found = tally(session.map((call) => ({ label: call.label, judge: call.wer <= 0.2 })));
        return { number, found, share: (found.tp + found.fn) / found.n };
      });
      const rows = sessions.map(({ number, found }) => [
        number,
        String(found.n),
        String(found.tp + found.fn),
        String(found.fp + found.tn),
        rateCell(found.agreed, found.n),
        tprCell(found),
        tnrCell(found),
      ]);
      expect(cellsOfRows(text)).toEqual(expect.arrayContaining(rows));
      expect(sessions.reduce((sum, { found }) => sum + found.n, 0)).toBe(calls.length);
      const [one, two, three] = sessions.map(({ share }) => pct(share));
      const defaults = hvbAt(0.2);
      expectQuotes(
        text,
        `At \`maxWer\` 0.20 the scorer passes ${defaults.tp + defaults.fp} of the ${calls.length} calls. The share of calls rated 5 is ${one}, ${two} and ${three} in sessions 1, 2 and 3, and the agreement is lowest in the session with the lowest share`,
      );
      const lowest = (value: (item: (typeof sessions)[number]) => number) =>
        sessions.reduce((low, item) => (value(item) < value(low) ? item : low)).number;
      expect(lowest(({ found }) => found.agreement)).toBe(lowest(({ share }) => share));
    });
  });

  describe('ALLSSTAR', () => {
    const text = part('Speech intelligibility on ALLSSTAR');

    it('shows the sweep of maxWer and the pick', () => {
      const shown = [0, 0.1, 0.15, 0.2, 0.3, 0.4, 0.5, 0.7, 0.95];
      const name = (limit: number) => {
        if (limit === allPick.pick) return `${limit.toFixed(2)} (pick)`;
        return limit === DEFAULT_MAX_WER ? `${limit.toFixed(2)} (default)` : limit.toFixed(2);
      };
      expect(cellsOfRows(text)).toEqual(
        expect.arrayContaining(
          shown.map((limit) => {
            const row = allAt(limit);
            return [name(limit), pct(row.agreement), pct(row.tpr), pct(row.tnr)];
          }),
        ),
      );
      const passes = allDevelopment.filter((item) => item.label).length;
      expect(passes).toBe(allDevelopment.length - passes);
      expect(allPick.tied).toHaveLength(1);
      const [first, last] = [allTable[0], allTable.at(-1)];
      expectQuotes(
        text,
        `Development swept \`maxWer\` over a grid from ${first?.threshold.toFixed(2)} to ${last?.threshold.toFixed(2)} in steps of 0.05. It has as many passes as fails, so agreement is the balanced accuracy that the pick maximizes. One limit has the best value, ${allPick.pick.toFixed(2)}`,
      );
    });

    it('names the freeze of the pick before the holdout', () => {
      const { frozen } = runOf('allsstar-holdout');
      expectQuotes(
        text,
        `the hash of the development report at ${frozen?.at.replace(/\.\d+Z$/, 'Z')} and the hash of the freeze file`,
        `The holdout ran once at ${frozen?.threshold}, and nothing was swept or picked on it. The same transcripts scored at the default ${defaultLimit} are descriptive and cost no call`,
      );
    });

    it('says that the WER follows the listeners, and where the errors sit', () => {
      const bootstrap = ({ low, high }: { low: number; high: number }) =>
        `${low.toFixed(3)} to ${high.toFixed(3)}`;
      expect([median(allPassDev), median(allPassHold)]).toEqual([0, 0]);
      expectQuotes(
        text,
        `The AUC of a low WER for a stimulus that the listeners passed is ${allAuc.holdout.value.toFixed(3)} on the holdout (bootstrap 95% ${bootstrap(allAuc.holdout.interval)}) and ${allAuc.development.value.toFixed(3)} on development (${bootstrap(allAuc.development.interval)}), where 0.5 is chance. On Harper Valley it was ${hvbAuc.toFixed(3)}`,
        `The intervals are percentile bootstraps that resample stimuli (${RESAMPLES.toLocaleString('en-US')} draws, seed ${STIMULUS_SEED})`,
        `The median WER of the passes is ${pct(median(allPassHold))} on both splits, and the median WER of the fails is ${pct(median(allFailHold))} on the holdout and ${pct(median(allFailDev))} on development`,
        `At ${pickLimit} the scorer passes ${allHold.fp} of the ${allHold.fp + allHold.tn} holdout stimuli that the listeners failed, and fails ${allHold.fn} of the ${allHold.tp + allHold.fn} that they passed. At ${defaultLimit} it passes ${allHoldDefault.fp} and fails ${allHoldDefault.fn}. On development it passes ${allDevDefault.fp} of the ${allDevDefault.fp + allDevDefault.tn} stimuli that the listeners failed at ${defaultLimit}, and ${allDev.fp} at ${pickLimit}`,
        'The counts show where the scorer and the labels differ, not which of them recognizes better',
      );
      const names = ['0', 'above 0 to 0.20', 'above 0.20 to 0.50', 'above 0.50'];
      const [passBands, failBands] = [bandsOf(allPassHold), bandsOf(allFailHold)];
      expect(cellsOfRows(text)).toEqual(
        expect.arrayContaining(
          names.map((band, index) => [band, String(passBands[index]), String(failBands[index])]),
        ),
      );
    });

    it('shows the agreement in each block of noise, at both limits', () => {
      const blocks = [-2, 0, 2, 4];
      const own = (block: number) => allHoldout.filter((item) => item.snrDb === block);
      const at = (stimuli: readonly Stimulus[], limit: number) =>
        tally(stimuli.map((item) => ({ label: item.label, judge: item.wer <= limit })));
      const rows = blocks.map((block) => {
        const [frozen, fallback] = [at(own(block), allPick.pick), at(own(block), DEFAULT_MAX_WER)];
        return [
          `${block} dB`,
          rateCell(frozen.agreed, frozen.n),
          tprCell(frozen),
          tnrCell(frozen),
          pct(median(werOfStimuli(own(block), false))),
          rateCell(fallback.agreed, fallback.n),
        ];
      });
      const header = [
        'Signal-to-noise ratio',
        `Agreement at ${pickLimit}`,
        'TPR',
        'TNR',
        'Median WER of the fails',
        `Agreement at ${defaultLimit}`,
      ];
      expect(cellsOfRows(text)).toEqual(expect.arrayContaining([header, ...rows]));
      for (const block of blocks) {
        expect(own(block)).toHaveLength(50);
        expect(werOfStimuli(own(block), true)).toHaveLength(25);
        expect(median(werOfStimuli(own(block), true))).toBe(0);
      }
      const medians = blocks.map((block) => median(werOfStimuli(own(block), false)));
      expect(medians).toEqual([...medians].sort((a, b) => b - a));
      expectQuotes(
        text,
        'The holdout has 25 passes and 25 fails in each block of 50 stimuli',
        `The median WER of the passes is ${pct(0)} in each block, and the median WER of the fails rises with the noise, from ${pct(medians[3] as number)} at 4 dB to ${pct(medians[0] as number)} at -2 dB`,
      );
    });

    it('compares the two limits on the same stimuli', () => {
      const { both, onlyFrozen, onlyDefault, neither, difference, interval, p } = allPaired;
      expect(both + onlyFrozen + onlyDefault + neither).toBe(allHoldout.length);
      expect(interval.low).toBeLessThan(0);
      expect(p).toBeGreaterThan(0.05);
      const between = allHoldout.filter(
        (item) => item.wer > allPick.pick && item.wer <= DEFAULT_MAX_WER,
      );
      expect(between).toHaveLength(onlyFrozen + onlyDefault);
      expect(between.filter((item) => !item.label)).toHaveLength(onlyFrozen);
      expect(between.filter((item) => item.label)).toHaveLength(onlyDefault);
      expect(cellsOfRows(text)).toEqual(
        expect.arrayContaining([
          [
            'Right at both',
            `Right only at ${pickLimit}`,
            `Right only at ${defaultLimit}`,
            'Wrong at both',
          ],
          [String(both), String(onlyFrozen), String(onlyDefault), String(neither)],
        ]),
      );
      const kappa = allHoldDefault.kappaInterval;
      expectQuotes(
        text,
        `At the default ${defaultLimit} the same ${allHoldDefault.n} transcripts agree on ${agreementCell(allHoldDefault)}, with kappa ${kappaCell(allHoldDefault)} (${kappa.low.toFixed(2)} to ${kappa.high.toFixed(2)}), TPR ${pct(allHoldDefault.tpr)} and TNR ${pct(allHoldDefault.tnr)}`,
        `The two limits give a different verdict on ${between.length} stimuli`,
        `The agreement is ${(difference * 100).toFixed(1)} points higher at ${pickLimit} (stimulus-level paired bootstrap 95% ${signed(interval.low)} to ${signed(interval.high)}, ${RESAMPLES.toLocaleString('en-US')} draws, seed ${STIMULUS_SEED}; exact McNemar p = ${p.toFixed(3)}), so the data do not show ${pickLimit} better than ${defaultLimit}`,
        defaultStays('maxWer'),
        `The ${between.length} stimuli have a WER above ${allPick.pick} and at most ${defaultLimit}: ${onlyFrozen} are human fails that only ${allPick.pick} gets right, and ${onlyDefault} are human passes that only ${defaultLimit} gets right`,
      );
    });

    it('compares the holdout with development as two independent samples', () => {
      expect(cellsOfRows(text)).toEqual(
        expect.arrayContaining([
          [`Rate at ${pickLimit}`, 'Development', 'Holdout', 'Holdout minus development (95%)'],
          [
            'Agreement',
            rateCell(allDev.agreed, allDev.n),
            rateCell(allHold.agreed, allHold.n),
            compare([allHold.agreed, allHold.n], [allDev.agreed, allDev.n]),
          ],
          [
            'TPR',
            tprCell(allDev),
            tprCell(allHold),
            compare([allHold.tp, allHold.tp + allHold.fn], [allDev.tp, allDev.tp + allDev.fn]),
          ],
          [
            'TNR',
            tnrCell(allDev),
            tnrCell(allHold),
            compare([allHold.tn, allHold.fp + allHold.tn], [allDev.tn, allDev.fp + allDev.tn]),
          ],
        ]),
      );
    });

    it('says that the stimuli share talkers and sentences, and checks the agreement by talker', () => {
      const perTalker = (stimuli: readonly Stimulus[]) =>
        Object.values(countBy(stimuli, (item) => item.talker));
      const sentences = (stimuli: readonly Stimulus[]) => new Set(stimuli.map(sentenceOf));
      const range = (counts: number[]) => `${Math.min(...counts)} to ${Math.max(...counts)}`;
      const [development, holdout] = [perTalker(allDevelopment), perTalker(allHoldout)];
      const heard = sentences(allHoldout);
      const shared = [...sentences(allDevelopment)].filter((sentence) => heard.has(sentence));
      expectQuotes(
        text,
        `The ${allDevelopment.length} development stimuli come from ${development.length} talkers (${range(development)} each) and the ${allHoldout.length} holdout stimuli from ${holdout.length} (${range(holdout)} each). All talkers read the same 120 sentences, and the two splits share ${shared.length} of them`,
        `The Wilson and Newcombe intervals, the bootstrap intervals and the McNemar test count each stimulus once, so they can be too narrow. An interval that resamples whole talkers (${RESAMPLES.toLocaleString('en-US')} draws, seed ${SEED}) checks the agreement`,
        'The paired difference of the two limits, its interval and its McNemar p have no talker-level version here, so they stay estimates that count stimuli',
      );
      const cells = [
        ['holdout', allHoldout, allHold, allPick.pick],
        ['holdout', allHoldout, allHoldDefault, DEFAULT_MAX_WER],
        ['development', allDevelopment, allDev, allPick.pick],
        ['development', allDevelopment, allDevDefault, DEFAULT_MAX_WER],
      ] as const;
      expect(cellsOfRows(text)).toEqual(
        expect.arrayContaining([
          ['Split', '`maxWer`', 'Agreement', 'Wilson (95%)', 'Resampling talkers (95%)'],
          ...cells.map(([split, stimuli, found, limit]) => {
            const talkers = byTalker(stimuli, limit);
            return [
              split,
              limit.toFixed(2),
              pct(found.agreement),
              bounds(found.interval.low, found.interval.high),
              bounds(talkers.low, talkers.high),
            ];
          }),
        ]),
      );
    });

    it('gives the bars, the status and what the claim covers', async () => {
      const wanted = (await manifestCases('allsstar')).filter((item) => item.split === 'holdout');
      expect(allHold.interval.low).toBeGreaterThanOrEqual(BARS.agreement);
      expect(allHold.kappaInterval.low).toBeGreaterThanOrEqual(BARS.kappa);
      expect(talkerHoldout.low).toBeGreaterThanOrEqual(BARS.agreement);
      expectQuotes(
        text,
        `At ${allPick.pick} the lower bounds of the holdout, ${pct(allHold.interval.low)} for agreement and ${allHold.kappaInterval.low.toFixed(2)} for kappa, clear the bars of ${whole(BARS.agreement)} and ${BARS.kappa.toFixed(2)}, and the holdout is complete: ${allHold.n} of ${wanted.length} stimuli have a verdict. Resampling talkers moves the lower bound of the agreement to ${pct(talkerHoldout.low)}, which still clears the bar. The status is \`${status.speechIntelligibility}\`, not \`calibrated\`, because the clips are rebuilt from the recordings of the talkers and the published noise, not the files that the listeners heard`,
        'The claim is narrow: speech read aloud in speech-shaped noise, judged by the word recognition of native-English listeners. It is no claim about synthetic voices, telephone lines or acoustic quality',
      );
    });

    it('says in the bullet of the results what the holdout found', () => {
      const { difference, interval, p } = allPaired;
      const { kappaInterval } = allHold;
      expectQuotes(
        results,
        `The median WER is ${pct(median(allPassHold))} for the stimuli that the listeners passed and ${pct(median(allFailHold))} for those that they failed (AUC ${allAuc.holdout.value.toFixed(3)})`,
        `At the \`maxWer\` ${allPick.pick} that development picked, the holdout agrees on ${agreementCell(allHold)}, with kappa ${kappaCell(allHold)} (${kappaInterval.low.toFixed(2)} to ${kappaInterval.high.toFixed(2)})`,
        `Both lower bounds clear the bars of \`calibrated\`, and the status is still \`${status.speechIntelligibility}\`, because the clips are rebuilt, not the files that the listeners heard`,
        `${notBetter}: the paired difference is ${signed(difference)} points (${signed(interval.low)} to ${signed(interval.high)}, exact McNemar p = ${p.toFixed(3)}). ${startingPoint('maxWer')}.`,
      );
    });
  });

  describe('ICSI and MRDA', () => {
    const text = part('Turn-taking naturalness on ICSI and MRDA');

    it('lists the four sources of speech times', () => {
      const rows = [
        ['`whisper-1` segments (the run of record)', 'hosted'],
        ['Annotation spans, every act of each speaker', 'window'],
        ['Annotation spans, the two acts of the overlap only', 'acts'],
        ['Signal energy, a stand-in without a model', 'energy'],
      ] as const;
      expect(cellsOfRows(text)).toEqual(
        expect.arrayContaining(
          rows.map(([name, variant]) => {
            const found = icsi(variant);
            return [
              name,
              String(found.n),
              String(found.noVerdict.length),
              agreementCell(found),
              kappaCell(found),
              tprCell(found),
              tnrCell(found),
              String(found.flagged),
            ];
          }),
        ),
      );
    });

    it('says what the caller does in the cases without a verdict, and how often the scorer flags', () => {
      const [hosted, window, acts] = [icsi('hosted'), icsi('window'), icsi('acts')];
      expect(hosted.noVerdict).toHaveLength(0);
      expect(hosted.flagged).toBe(0);
      const energy = runOf('icsi-mrda-development-energy').timing ?? '';
      const seconds = (values: number[], digits: number) =>
        `${(Math.min(...values) / 1000).toFixed(digits)} s to ${(Math.max(...values) / 1000).toFixed(digits)} s`;
      const lateStarts = window.noVerdict.map(
        ({ speech }) => (speech[1] as number) - (speech[0] as number),
      );
      const callerSpeech = window.noVerdict.map(({ speech }) => speech[2] as number);
      expectQuotes(
        text,
        `Four sources of speech times ran on the ${hosted.cases.length} development cases`,
        `In the ${window.noVerdict.length} cases of the first annotation row that have no verdict, the caller starts ${seconds(lateStarts, 1)} after the assistant and has ${seconds(callerSpeech, 2)} of speech, so no part judges the reply. The second annotation row has ${acts.noVerdict.length} such cases. The scorer flags ${window.tn} of the ${window.fp + window.tn} interruptions in the first row`,
        `It also raised an event in only ${icsi('energy').flagged} of ${icsi('energy').cases.length} cases`,
        `It takes ${energy.replace('signal energy: ', '')} as speech`,
        `We chose the ${/within (\d+) dB/.exec(energy)?.[1]} dB after the hosted run`,
        `The scorer ran at its default \`threshold\` of ${runOf('icsi-mrda-development-hosted').scorerThreshold}, which the verdict does not use`,
      );
      expectQuotes(
        results,
        `none of the ${hosted.cases.length} development cases had a \`caller-interruption\` event`,
        `the agreement is the share of passes (${pct(hosted.agreement)})`,
        `it agrees on ${pct(window.agreement)} of the ${window.n} cases that it can measure`,
      );
    });

    it('has no verdict where no part of the scorer judges the reply, by the limits of its source', () => {
      for (const variant of ['window', 'acts']) {
        for (const item of icsi(variant).cases) {
          const [assistantStart, callerStart, callerSpeech] = item.speech as [
            number,
            number,
            number,
          ];
          const judged = callerStart - assistantStart <= COLLISION || callerSpeech >= CALLER_LINE;
          expect(item.eligible > 0, `${variant} ${item.id}`).toBe(judged);
        }
      }
      expectQuotes(
        text,
        `at most ${inMs(COLLISION)} after it unless the caller was silent for more than ${inMs(LONG_SILENCE)} before the reply (\`COLLISION\` and \`LONG_SILENCE\` in \`checkInterruptions\`)`,
        `A start within the ${COLLISION} ms is a collision, which \`agent-interruption\` flags only for an assistant turn of at most ${inMs(BACKS_OFF)} (\`BACKS_OFF\`)`,
        `starts more than ${inMs(COLLISION)} after it and has at least ${inMs(CALLER_LINE)} of speech (\`CALLER_LINE\`)`,
      );
    });

    it('says how much speech the hosted times report on each channel, and that both start together', () => {
      const { cases } = icsi('hosted');
      const column = (index: number) => cases.map((item) => item.speech[index] as number);
      const [assistant, caller, assistantStart, callerStart] = [
        column(0),
        column(1),
        column(2),
        column(3),
      ];
      const span = (BEFORE_MS + AFTER_MS) / 1000;
      const both = cases.filter(
        (item) => (item.speech[0] as number) >= 5000 && (item.speech[1] as number) >= 5000,
      ).length;
      expect([median(assistant), median(caller)]).toEqual([span * 1000, span * 1000]);
      expect([...assistantStart, ...callerStart].every((start) => start === 0)).toBe(true);
      expect(Math.min(...assistant)).toBeGreaterThan(BACKS_OFF);
      expect(cases.every((item) => item.eligible > 0 && item.codes.length === 0)).toBe(true);
      expectQuotes(
        text,
        `the two channels of ${span} s that the setup describes`,
        `reported speech on both channels from 0 ms in all ${cases.length} cases, for a median of ${(median(assistant) / 1000).toFixed(1)} s of the ${span.toFixed(1)} s window, and for at least 5 s on both in ${both} of ${cases.length} cases`,
        `Every start is a collision, and every assistant turn has more than ${inMs(BACKS_OFF)} of speech, so \`agent-interruption\` judges the ${cases.length} cases and flags none, and \`caller-interruption\` never applies`,
      );
    });
  });

  describe('the cost, the limits and the reproduction', () => {
    const { costs, shippedClient } = voice;
    const price = Number(/list price of ([\d.]+) per second/.exec(costs.unit)?.[1]);

    it('projects the holdouts that did not run', async () => {
      const holdoutOf = async (set: string) =>
        (await manifestCases(set)).filter((item) => item.split === 'holdout').length;
      const [hvbHoldout, icsiHoldout] = [
        await holdoutOf('harper-valley'),
        await holdoutOf('icsi-mrda'),
      ];
      const hvbCost = costs['harper-valley'].pilot + costs['harper-valley'].development;
      const icsiCost = costs['icsi-mrda'].pilot + costs['icsi-mrda'].development;
      const [perCall, perCase] = [hvbCost / calls.length, icsiCost / icsi('hosted').cases.length];
      expectQuotes(
        part('Why no holdout ran for two sets'),
        `USD ${(perCall * hvbHoldout).toFixed(2)} for \`harper-valley\` (${hvbHoldout} calls of ${Math.round(perCall / price)} s)`,
        `USD ${(perCase * icsiHoldout).toFixed(2)} for \`icsi-mrda\` (${icsiHoldout} cases of ${Math.round(perCase / price)} s)`,
      );
    });

    it('lists the spend of each set', async () => {
      const [hvb, icsiCosts, vcc, allsstar] = [
        costs['harper-valley'],
        costs['icsi-mrda'],
        costs.vcc2020,
        costs.allsstar,
      ];
      const { holdout: holdoutSeconds } = await audioSeconds('allsstar');
      expect(cellsOfRows(part('Voice costs'))).toEqual(
        expect.arrayContaining([
          [
            '`harper-valley`',
            usd(hvb.pilot),
            usd(hvb.development),
            'none',
            usd(hvb.pilot + hvb.development),
          ],
          [
            '`icsi-mrda`',
            usd(icsiCosts.pilot),
            usd(icsiCosts.development),
            `${usd(icsiCosts.pilotWithShippedClient)} (first pilot with the shipped client), ${usd(icsiCosts.probe)} (probe of 16 clips)`,
            usd(
              icsiCosts.pilotWithShippedClient +
                icsiCosts.pilot +
                icsiCosts.development +
                icsiCosts.probe,
            ),
          ],
          [
            '`vcc2020`',
            usd(vcc.pilot),
            usd(vcc.development),
            `${usd(vcc.holdout)} (holdout)`,
            usd(0),
          ],
          [
            '`allsstar`',
            usd(allsstar.pilot),
            usd(allsstar.development),
            `${usd(allsstar.holdout)} (holdout)`,
            usd(allsstar.pilot + allsstar.development + allsstar.holdout),
          ],
          ['All sets', '', '', '', usd(costs.total)],
        ]),
      );
      expectQuotes(
        part('Voice costs'),
        `The costs of the three sets that ran on ${voice.date} are the seconds of audio at the list price of \`openai/whisper-1\` on OpenRouter (USD ${price} per second)`,
        `The \`allsstar\` costs are the sums of the cost that OpenRouter reported for each request: its ${holdoutSeconds} s of holdout audio would cost USD ${(holdoutSeconds * price).toFixed(4)} at the list price, and the holdout cost USD ${allsstar.holdout}`,
        `OpenRouter's usage counter for the key moved by USD ${costs.openrouterKeyUsage} over the calls of the three earlier sets. The budget was USD ${costs.budgetUsd} for them. The \`allsstar\` charges in the table are what OpenRouter reported for each request. The counter is a separate check on them: it moved by USD ${costs.allsstarKeyUsage} between a reading before the pilot and a reading after the last run, taken once the counter had caught up, and that matches the sum of the reported charges. The counter lags behind the calls, so a reading right after a call is low. The cap for \`allsstar\` was USD ${costs.allsstarBudgetUsd}`,
      );
      expectQuotes(summary, `USD ${costs.total.toFixed(2)} on OpenRouter`);
    });

    it('says what the shipped client did, and that the contract now clamps the segment ends', async () => {
      const over = shippedClient.probe.endPastClipMs;
      expectQuotes(
        part('Voice reproduction'),
        `It used to refuse a reply whose last segment ends after the clip: it rejected ${shippedClient.pilot.unmeasured} of the ${shippedClient.pilot.n} pilot cases`,
        `a probe of ${shippedClient.probe.clips} clips of ${shippedClient.probe.clipMs / 1000} s found ${over.length} whose last segment ends ${(Math.min(...over) / 1000).toFixed(1)} s to ${(Math.max(...over) / 1000).toFixed(1)} s after the clip`,
        '[#345](https://github.com/lzehrung/trialkit/pull/345) fixed that: the client now cuts segment ends to the clip and drops a segment that starts at or after the clip end',
        'The `allsstar` runs used the shipped client after that fix, with a small speller that turns the digits that remain into words',
      );
      const contract = await read('../../../spec/model-clients.md');
      expectQuotes(
        contract.split('### OpenAI-compatible transcription')[1]?.split('\n### ')[0] ?? '',
        'POST multipart `file` (`clip.wav`, `audio/wav`), `model`, `response_format=verbose_json` and `timestamp_granularities[]=segment`',
        'Drop segments that start at or after the clip end, and clamp later ends to the clip end',
      );
    });

    it('says how the scorers ran, with the settings that the rows record', () => {
      const [hvb, hosted] = [
        runOf('harper-valley-development'),
        runOf('icsi-mrda-development-hosted'),
      ];
      expect(hvb.concurrency).toBe(hosted.concurrency);
      for (const id of ['allsstar-development', 'allsstar-holdout']) {
        expect(runOf(id).concurrency, id).toBe(hvb.concurrency);
      }
      expectQuotes(
        part('Voice reproduction'),
        `ran through \`calibrate\` of \`@trialkit/judge\` with ${hvb.concurrency} calls at a time`,
        `with the scorer at its default \`threshold\` of ${hosted.scorerThreshold}`,
        'The two holdouts (`vcc2020` and `allsstar`) ran after the freeze of their picks',
      );
    });

    it('states the sizes and the shared speaker in the limits', async () => {
      const cases = await manifestCases('vcc2020');
      const speakers = (split: Split) =>
        new Set(
          cases
            .filter((item) => item.split === split)
            .map((item) => /^ref-([A-Z0-9]+)_/.exec(item.group)?.[1]),
        );
      const shared = [...speakers('development')].filter((name) => speakers('holdout').has(name));
      expect(shared).toEqual(['TEF1']);
      expectQuotes(
        part('Voice limits'),
        `The original cosine ${vccPick.pick} was picked for ECAPA-TDNN at one revision`,
        `The ${await vccTies()} ties are left out`,
        `The development splits have ${calls.length} and ${icsi('hosted').cases.length} cases`,
        `The two splits share one target speaker (\`${shared[0]}\`) through different natural recordings`,
      );
    });

    it('states the limits of ALLSSTAR', () => {
      const limits = part('Voice limits');
      expectQuotes(
        limits,
        `\`allsstar\` rebuilds each stimulus from the recording of the talker and the published noise, not from the file that the listeners heard. The status stays \`${status.speechIntelligibility}\` until the rebuilt clips are checked against those files`,
        `It says nothing about agent voices, telephone lines or acoustic quality. The scorer also passes some stimuli that the listeners failed: at ${pickLimit}, ${allHold.fp} of the ${allHold.fp + allHold.tn} on the holdout. The two judged different audio by different rules, so this is a difference between the scorer and the labels, not a ranking of the model and the listeners`,
        'Its intervals count each stimulus once, so they can be too narrow. [Its section](#speech-intelligibility-on-allsstar) gives the agreement by talker',
      );
      expect(results).not.toContain('better than the listeners');
    });
  });
});

// --- The other pages ----------------------------------------------------------------------------

describe('the pages that quote the voice results', () => {
  const consistency = status.voiceConsistency;
  const intelligibility = status.speechIntelligibility;
  const uncalibrated = status.turnTakingNaturalness;
  // The claim about the holdout of `vcc2020`, as the pages word it, up to the closing parenthesis.
  const holdoutPairs = `agreed with listeners on ${pct(vccHold.agreement)} of ${vccHold.n} VCC 2020 holdout pairs (ECAPA-TDNN at the cosine ${vccPick.pick}`;
  // The claim about the holdout of `allsstar`, as the pages word it, and why its status stops there.
  const allsstarHoldout = `at \`maxWer\` ${allPick.pick}, the pick of development, it agreed with the word recognition of native-English listeners on ${pct(allHold.agreement)} of ${allHold.n}`;
  const rebuilt = 'and the clips are rebuilt, not the files that the listeners heard';
  const hvbCalls = `on ${calls.length} development calls of HarperValleyBank`;
  const icsiCases = `on ${icsi('hosted').cases.length} development cases from ICSI meetings`;
  const noBatch = 'does not test the verdict of a batch of three or more clips';
  const noSignal = 'because its development run showed no signal';
  const notNatural = 'not natural turn-taking';

  it('words the shared statuses once', () => {
    expect(intelligibility).toBe(consistency);
    expect(status.harperValley).toBe(uncalibrated);
  });

  it('has the rows of the summary', () => {
    const scorers = [
      [
        '`voiceConsistency` (pair-cosine step)',
        '`vcc2020`',
        'holdout',
        vccHold,
        status.voiceConsistency,
      ],
      [
        '`speechIntelligibility`',
        '`allsstar`',
        `holdout, \`maxWer\` ${allPick.pick.toFixed(2)}`,
        allHold,
        status.speechIntelligibility,
      ],
      [
        '`speechIntelligibility`',
        '`harper-valley`',
        'development, no holdout',
        hvbAt(0.2),
        status.harperValley,
      ],
      [
        '`turnTakingNaturalness`',
        '`icsi-mrda`',
        'development, no holdout',
        icsi('hosted'),
        status.turnTakingNaturalness,
      ],
    ] as const;
    expect(cellsOfRows(voiceSummary)).toEqual(
      expect.arrayContaining(
        scorers.map(([scorer, set, run, found, rowStatus]) => [
          scorer,
          set,
          run,
          String(found.n),
          wholeCell(found),
          kappaCell(found),
          rowStatus,
        ]),
      ),
    );
  });

  it('quotes the numbers in the bullets of the summary', () => {
    const [intra, cross] = [byTask(vccHoldout, 'intra'), byTask(vccHoldout, 'cross')];
    const [hosted, window] = [icsi('hosted'), icsi('window')];
    expectQuotes(
      voiceSummary,
      `The pair-cosine step, with ECAPA-TDNN at the cosine ${vccPick.pick} that development picked, gave ${whole(vccHold.agreement)} on ${vccHold.n} holdout pairs`,
      `(lower bounds ${whole(vccHold.interval.low)} and ${vccHold.kappaInterval.low.toFixed(2)})`,
      `(AUC ${vccDevAuc.toFixed(3)} on development, ${vccHoldAuc.toFixed(3)} on holdout)`,
      `Intra-lingual pairs agree on ${whole(intra.agreement)} and cross-lingual pairs on ${whole(cross.agreement)}`,
      `in ${calls.length} development calls: the AUC of a low WER for a call rated 5 is ${hvbAuc.toFixed(3)}`,
      `the median WER is ${pct(median(rated5))} for the calls rated 5 and ${pct(median(rated3))} for the calls rated 3`,
      `At the \`maxWer\` ${allPick.pick} that development picked, the ${allHold.n} holdout stimuli agree on ${whole(allHold.agreement)} (kappa ${kappaCell(allHold)})`,
      `The lower bounds, ${whole(allHold.interval.low)} and ${allHold.kappaInterval.low.toFixed(2)}, clear the bars of \`calibrated\`, and the status is \`${intelligibility}\` because the clips are rebuilt, not the files that the listeners heard`,
      `The AUC of a low WER for a stimulus that the listeners passed is ${allAuc.holdout.value.toFixed(3)}. ${notBetter} (paired ${signed(allPaired.difference)} points, ${signed(allPaired.interval.low)} to ${signed(allPaired.interval.high)}, exact McNemar p = ${allPaired.p.toFixed(3)}). ${startingPoint('maxWer')}. The stimuli share talkers and sentences, so these intervals can be too narrow; an interval that resamples talkers gives ${(talkerHoldout.low * 100).toFixed(0)} to ${(talkerHoldout.high * 100).toFixed(0)} for the holdout agreement`,
      `the scorer raised no interruption in ${hosted.cases.length} cases`,
      `it agreed on ${whole(window.agreement)} of the ${window.n} cases that it could measure`,
    );
  });

  it('states the results in the audio spec', async () => {
    expectQuotes(
      await read('../../../spec/audio.md'),
      `experimental and ${status.turnTakingNaturalness}: ${icsiCases} its verdicts did not follow the interruptions and backchannels that people tagged`,
      `It is experimental. On read speech in noise (ALLSSTAR) it is \`${intelligibility}\`: ${allsstarHoldout} holdout stimuli, ${rebuilt}`,
      defaultStays('maxWer', 'max_wer'),
      `On bank calls it is ${status.harperValley}: ${hvbCalls}, WER did not separate the calls rated 5 from the calls rated 3`,
      `its status is \`${consistency}\`: the pair-cosine step that it applies to each pair of a batch ${holdoutPairs}), and that run ${noBatch}`,
    );
  });

  it('states the rules of the status in the calibration spec and in the bars of the guide', async () => {
    expectQuotes(
      await read('../../../spec/calibration.md'),
      `the lower bounds of the 95% intervals of the agreement and of kappa are at least ${BARS.agreement} and ${BARS.kappa}`,
      `the 95% intervals of its agreement and of kappa hold ${CHANCE.agreement} and ${CHANCE.kappa}`,
      '`icsi-mrda` is never above `indicative`',
      'and `allsstar` is not above it until its stimuli are checked against the files that the listeners heard',
    );
    expectQuotes(
      await read('../../../docs/guide.md'),
      `expect(report.agreementInterval.low).toBeGreaterThanOrEqual(${BARS.agreement});`,
      `expect(report.kappaInterval.low).toBeGreaterThanOrEqual(${BARS.kappa});`,
    );
  });

  it.each([
    {
      path: '../../../packages/scorers/README.md',
      names: ['voiceConsistency', 'speechIntelligibility', 'turnTakingNaturalness'],
      limit: 'maxWer',
    },
    {
      path: '../../../python/scorers/README.md',
      names: ['voice_consistency', 'speech_intelligibility', 'turn_taking_naturalness'],
      limit: 'max_wer',
    },
  ])(
    'states the results in $path',
    async ({ path, limit, names: [voiceName, speechName, turnName] }) => {
      expectQuotes(
        await read(path),
        `except that \`${voiceName}\` and \`${speechName}\` ran on public recordings and are ${consistency}`,
        `\`${voiceName}\`: the pair-cosine step that it applies to each pair of a batch ${holdoutPairs}, a threshold that belongs to that model), and the run ${noBatch}`,
        `\`${speechName}\`: at \`${limit}\` ${allPick.pick}, the pick of development, it agreed with the word recognition of native-English listeners on ${pct(allHold.agreement)} of ${allHold.n} ALLSSTAR holdout stimuli (read speech in noise), ${rebuilt}. ${defaultStays(limit)}. On bank calls it showed no signal`,
        `\`${turnName}\` also ran on public recordings and stays ${uncalibrated}, ${noSignal}`,
        `The numbers of \`${turnName}\` measure agreement with tagged interruptions and backchannels, ${notNatural}`,
      );
    },
  );

  it('states the results in the guide', async () => {
    expectQuotes(
      await read('../../../docs/guide.md'),
      `\`voiceConsistency\` is ${consistency}: the pair-cosine step that it applies to each pair of a batch ${holdoutPairs}, a threshold that belongs to that model), and the run ${noBatch}`,
      `\`speechIntelligibility\` is ${intelligibility} on read speech in noise: ${allsstarHoldout} ALLSSTAR holdout stimuli, ${rebuilt}. ${defaultStays('maxWer')}. On bank calls it showed no signal. \`turnTakingNaturalness\` is ${uncalibrated}, ${noSignal}`,
      `measure agreement with tagged interruptions and backchannels, ${notNatural}`,
    );
  });

  it('states the results in the comparison data', async () => {
    expectQuotes(
      await read('../../../docs/comparison.json'),
      `is an experimental word error rate proxy. It is ${intelligibility} on read speech in noise: ${allsstarHoldout} ALLSSTAR holdout stimuli, ${rebuilt}. ${defaultStays('maxWer')}. It is ${status.harperValley} on bank calls: ${hvbCalls}, word error rate did not follow the human understandability rating (AUC ${hvbAuc.toFixed(3)})`,
      `Experimental; ${consistency} on public recordings: its pair-cosine step (the cosine of one pair of a batch) ${holdoutPairs}), and that run ${noBatch}`,
      `Experimental and ${status.turnTakingNaturalness}: on ICSI meetings its verdicts did not follow the interruptions and backchannels that people tagged (agreement with tags, ${notNatural})`,
      `one paid development run on public calls (${voice.date}), no holdout; one paid holdout run on ALLSSTAR stimuli (${voice.allsstarDate})`,
      `one holdout run of the pair-cosine step on VCC 2020 pairs with a local model (${voice.date})`,
      `one paid development run on ICSI and MRDA tags (${voice.date}), no holdout`,
    );
  });

  it('says in the migration table which voice scorers ship, and their status', async () => {
    const migrating = await read('../../../docs/migrating.md');
    const row = migrating.split('\n').find((line) => line.startsWith('| Voice Consistency')) ?? '';
    for (const name of ['voice_consistency', 'turn_taking_naturalness', 'speech_intelligibility']) {
      expect(row).toContain(`\`${name}\``);
    }
    expectQuotes(
      row,
      `The pair-cosine step of \`voice_consistency\` is ${consistency} on VCC 2020 pairs, \`speech_intelligibility\` on ALLSSTAR; \`turn_taking_naturalness\` is ${uncalibrated} (agreement with tagged interruptions, ${notNatural})`,
      '(../examples/metric-recipes/results/README.md#voice-results)',
    );
    expect(migrating).not.toContain('Naturalness, intelligibility, consistency, turn-taking');
  });

  it('states the results in the README of the example', async () => {
    expectQuotes(
      await read('../README.md'),
      `The pair-cosine step of \`voice-consistency\` is ${consistency} (${pct(vccHold.agreement)} agreement with listeners on ${vccHold.n} holdout pairs of \`vcc2020\`, ECAPA-TDNN at the cosine ${vccPick.pick}), and the run ${noBatch}`,
      `\`speech-intelligibility\` is ${intelligibility} on \`allsstar\` (${pct(allHold.agreement)} agreement with listeners on ${allHold.n} holdout stimuli at \`maxWer\` ${allPick.pick}), because its stimuli are rebuilt from a recording and the published noise, not the files that the listeners heard. ${defaultStays('maxWer')}. On \`harper-valley\` it is ${status.harperValley}, because its development run showed no signal. \`turn-taking-naturalness\` is ${uncalibrated} for the same reason`,
      `The numbers of \`icsi-mrda\` measure agreement with tagged interruptions and backchannels, ${notNatural}`,
    );
  });
});

describe('the unanimous VCC pair follow-up', () => {
  const provenance = voice.unanimous;
  const winner = provenance.winner;
  const comparator = provenance.comparator;
  const holdoutOf = (model: string) => runOf(`vcc2020-unanimous-holdout-${model}`);
  const cosineOf = (model: string) => cosinesOf(holdoutOf(model).id);
  const thresholdOf = (model: string) => holdoutOf(model).frozen?.threshold ?? Number.NaN;
  const resnet = cosineOf(winner);
  const ecapa = cosineOf(comparator);
  const resnetThreshold = thresholdOf(winner);
  const ecapaThreshold = thresholdOf(comparator);
  const resnetAt = (pairs: readonly Pair[]) => vccAt(pairs, resnetThreshold);
  const overall = resnetAt(resnet);
  const ecapaOverall = vccAt(ecapa, ecapaThreshold);
  const same = resnetAt(resnet.filter((row) => taskOf(row, 'intra')));
  const cross = resnetAt(resnet.filter((row) => taskOf(row, 'cross')));
  const targetOf = (row: Pair) => /-(T[A-Z0-9]+)_/.exec(row.id)?.[1] ?? '';
  const targets = [...new Set(resnet.map(targetOf))].sort();
  const descriptiveCluster = groupInterval(
    resnet.map((row) => ({
      group: targetOf(row),
      agreed: row.cosine >= resnetThreshold === row.label,
    })),
  );
  const targetRows = targets.map((target) => {
    const row = resnetAt(resnet.filter((pair) => targetOf(pair) === target));
    return `${target} ${row.agreed}/${row.n}`;
  });
  const picked = `ResNet-TDNN at ${resnetThreshold.toFixed(2)}`;
  const baseline = `ECAPA-TDNN at ${ecapaThreshold.toFixed(2)}`;
  const startingPoints = `ECAPA-TDNN at ${vccPick.pick.toFixed(2)} was picked on ordinary pairs, including split votes. The clear-cut pairs gave ResNet-TDNN ${resnetThreshold.toFixed(2)} and ECAPA-TDNN ${ecapaThreshold.toFixed(2)}. These are model-specific starting points, not defaults. Tune on your own voices; \`threshold\` stays required.`;
  const scoped = `only for unanimous pairs with ${picked}: ${overall.agreed}/${overall.n} (${pct(overall.agreement)}), with ${pct(same.agreement)} same-language and ${pct(cross.agreement)} cross-language agreement`;
  const section = part('Voice consistency on unanimous VCC 2020 pairs');
  const worked = (row: Pair, threshold: number) => row.cosine >= threshold === row.label;
  const ecapaById = new Map(ecapa.map((row) => [row.id, worked(row, ecapaThreshold)]));
  const ol = resnet.filter((row) => worked(row, resnetThreshold) && !ecapaById.get(row.id)).length;
  const or = resnet.filter((row) => !worked(row, resnetThreshold) && ecapaById.get(row.id)).length;
  const p = mcnemar(ol, or).toFixed(3);
  const choices = [provenance.developmentGridSizes, provenance.discardedGridSizes]
    .flatMap(Object.values)
    .reduce((total, n) => total + n, 0);
  const development = resnetAt(cosinesOf(`vcc2020-unanimous-development-${winner}`));
  const newStatus = statusOf('vcc2020-unanimous', development, overall);

  it('freezes the development winner and comparator and scores no other model on holdout', () => {
    const models = [
      ['ecapa', 'ECAPA-TDNN'],
      ['wespeaker', 'WeSpeaker ResNet34-LM'],
      ['resnet', 'ResNet-TDNN'],
    ] as const;
    const ranked = models
      .map(([model, name]) => {
        const id = `vcc2020-unanimous-development-${model}`;
        const rows = cosinesOf(id);
        const thresholds = grid(provenance.developmentGridSizes[model] ?? 0, 1);
        expect(thresholds).toEqual(grid(101, 1));
        expect(provenance.discardedGridSizes[model]).toBe(thresholds.length);
        const pick = pickOf(sweep(rows, thresholds, (row, cutoff) => row.cosine >= cutoff)).pick;
        expect(runOf(id).threshold).toBe(pick);
        return { model, name, pick, balanced: vccAt(rows, pick).balanced };
      })
      .sort((a, b) => b.balanced - a.balanced);
    expect(ranked[0]?.model).toBe(winner);
    const [first, second, third] = ranked.map(({ name, balanced }) => `${name} (${pct(balanced)})`);
    expectQuotes(
      section,
      `Balanced accuracy on the replacement split selected ${first} over ${second} and ${third}. Each model swept cosine thresholds from 0.00 to 1.00 in steps of 0.01.`,
      `Tied thresholds take the middle of the tied values, or the lower of the two middle values. Tied models prefer ${models[0][1]}, then ${models[1][1]}, then ${models[2][1]}.`,
    );
    expect(comparator).toBe('ecapa');
    expect(
      voice.runs
        .filter((run) => run.set === 'vcc2020-unanimous' && run.split === 'holdout')
        .map((run) => run.id),
    ).toEqual([holdoutOf(winner).id, holdoutOf(comparator).id]);
    for (const model of [winner, comparator]) {
      const run = holdoutOf(model);
      expect(run.threshold).toBe(thresholdOf(model));
      expect(run.threshold).toBe(ranked.find((row) => row.model === model)?.pick);
      expect(run.frozen?.freezeSha256).toBe(provenance.freezeSha256);
      const sourceRun = runOf(`vcc2020-unanimous-development-${model}`);
      expect([run.model, run.revision]).toEqual([sourceRun.model, sourceRun.revision]);
    }
    expect(ecapa.map(({ id, label }) => [id, label])).toEqual(
      resnet.map(({ id, label }) => [id, label]),
    );
  });

  it('reports status only for the scoped narrow pass, not the scorer or comparator', () => {
    expect(newStatus).toBe('calibrated');
    expect(wilson(overall.agreed - 1, overall.n).low).toBeLessThan(BARS.agreement);
    expect(cross.kappaInterval.low).toBeLessThan(BARS.kappa);
    expect(descriptiveCluster.low).toBeLessThan(BARS.agreement);
    expectQuotes(
      results,
      `\`voiceConsistency\` stays \`${status.voiceConsistency}\``,
      `On \`vcc2020-unanimous\`, that step is \`${newStatus}\` ${scoped}`,
      'No run tests the verdict of a batch of three or more clips',
    );
    expectQuotes(
      section,
      `${picked} agrees on ${overall.agreed}/${overall.n} (${pct(overall.agreement)}) and clears the ${whole(BARS.agreement)} agreement bar: its lower bound is ${pct(overall.interval.low)}`,
      `One fewer agreement (${overall.agreed - 1}/${overall.n}) would miss the bar before rounding`,
      `overall kappa lower bound is ${overall.kappaInterval.low.toFixed(2)}`,
      `Same-language agreement is ${same.agreed}/${same.n} (${pct(same.agreement)}); cross-language is ${cross.agreed}/${cross.n} (${pct(cross.agreement)}, kappa ${kappaCell(cross)}, lower bound ${cross.kappaInterval.low.toFixed(2)}) and would not clear the bars on its own`,
      `target-clustered agreement interval is ${pct(descriptiveCluster.low)} to ${pct(descriptiveCluster.high)}; its lower bound is below the bar, but the interval is descriptive with only ${targets.length} targets`,
      `ResNet agreement by target (agreed/total): ${targetRows.slice(0, -1).join(', ')} and ${targetRows.at(-1)}`,
    );
    const key = [
      '`voiceConsistency` (pair-cosine step)',
      `holdout, unanimous pairs, ${picked}`,
      String(overall.n),
      agreementCell(overall),
      kappaCell(overall),
    ];
    expect(cellsOfRows(voiceSummary)).toContainEqual([
      key[0],
      '`vcc2020-unanimous`',
      ...key.slice(1),
      newStatus,
    ]);
    expect(cellsOfRows(part('Voice results by set'))).toContainEqual([
      '`vcc2020-unanimous`',
      ...key,
      tprCell(overall),
      tnrCell(overall),
      newStatus,
    ]);
    expect(cellsOfRows(part('Voice results by set'))).toContainEqual([
      '`vcc2020-unanimous`',
      key[0],
      `development, unanimous pairs, ${picked}`,
      String(development.n),
      agreementCell(development),
      kappaCell(development),
      tprCell(development),
      tnrCell(development),
      'selection only',
    ]);
    expectQuotes(
      voiceSummary,
      `\`voiceConsistency\` stays \`${status.voiceConsistency}\``,
      `The pair step is \`${newStatus}\` ${scoped}`,
      `The ${pct(overall.interval.low)} overall lower bound narrowly clears the bar; the descriptive target-clustered lower bound is ${pct(descriptiveCluster.low)}`,
      'Cross-language alone does not clear the bars',
    );
  });

  it('recomputes the per-language tables, false alarms and the paired model comparison', () => {
    const rows = [
      [picked, resnet, resnetThreshold],
      [`${baseline} (descriptive)`, ecapa, ecapaThreshold],
    ] as const;
    for (const [model, scores, threshold] of rows) {
      for (const [label, group] of [
        ['All', scores],
        ['Same-language', scores.filter((row) => taskOf(row, 'intra'))],
        ['Cross-language', scores.filter((row) => taskOf(row, 'cross'))],
      ] as const) {
        const row = vccAt(group, threshold);
        const errors = (label === 'All' ? overall.n : overall.n / 2) - row.n;
        expect(cellsOfRows(section)).toContainEqual([
          model,
          label,
          String(row.n),
          agreementCell(row),
          `${kappaCell(row)} (${row.kappaInterval.low.toFixed(2)} to ${row.kappaInterval.high.toFixed(2)})`,
          pct(row.tpr),
          pct(row.tnr),
          vccAuc(group).toFixed(3),
          String(errors),
        ]);
      }
    }
    expectQuotes(
      section,
      `Listeners called ${overall.fn} of ResNet's ${overall.fn + overall.fp} misses the same voice (TPR ${pct(overall.tpr)}, TNR ${pct(overall.tnr)})`,
      'At this threshold the model flags a change more often when listeners hear the same voice than it misses a change when listeners hear different voices',
      `ResNet agreed on ${overall.agreed}/${overall.n} and ECAPA on ${ecapaOverall.agreed}/${ecapaOverall.n} (exact McNemar p = ${p}). The run does not show either model is better`,
      `${startingPoints} No threshold was picked on the holdout`,
    );
    expectQuotes(
      voiceSummary,
      `ResNet raises more false alarms than it misses voice changes (TPR ${pct(overall.tpr)}, TNR ${pct(overall.tnr)})`,
      `The holdout does not show either model is better: ${overall.agreed}/${overall.n} for ResNet and ${ecapaOverall.agreed}/${ecapaOverall.n} for ECAPA (exact McNemar p = ${p})`,
    );
  });

  it('recomputes each retrospective slice using the original listener counts', () => {
    const votes = new Map(
      provenance.originalVotes.map(([id, sameVotes, different]) => [id, { sameVotes, different }]),
    );
    expect(votes.size).toBe(vccHoldout.length);
    const unanimous: Pair[] = [];
    const split: Pair[] = [];
    for (const row of vccHoldout) {
      const vote = votes.get(row.id);
      if (vote === undefined) throw new Error(`missing original listener votes for ${row.id}`);
      expect(vote.sameVotes > vote.different).toBe(row.label);
      (vote.sameVotes === 0 || vote.different === 0 ? unanimous : split).push(row);
    }
    for (const [label, rows] of [
      ['All', vccHoldout],
      ['Unanimous', unanimous],
      ['Split votes', split],
      ['Same-language, unanimous', unanimous.filter((row) => taskOf(row, 'intra'))],
      ['Cross-language, unanimous', unanimous.filter((row) => taskOf(row, 'cross'))],
    ] as const) {
      const row = vccAt(rows);
      expect(cellsOfRows(part('Voice consistency on VCC 2020'))).toContainEqual([
        label,
        String(row.n),
        rateCell(row.agreed, row.n),
        vccAuc(rows).toFixed(3),
      ]);
    }
    expectQuotes(
      results,
      `These slices were chosen after seeing the holdout. They explain the ${pct(vccHold.agreement)} result and change no status`,
    );
  });

  it('reports both development grids, the selection limits and local runtime evidence', () => {
    const exported = provenance.export;
    const seconds = exported.equivalence.map(([value]) => value);
    const cosines = exported.equivalence.map(([, value]) => value);
    expectQuotes(
      readme,
      'confounded target gender and language with split membership. That split was discarded before any holdout pair was scored',
      'Unanimous pairs are easier than typical pairs, and the cells are balanced by construction. Agreement here does not estimate ordinary traffic',
      `The two development grids together tried ${choices} model/threshold choices`,
    );
    expectQuotes(
      section,
      'Unanimous pairs are easier than typical pairs, and the cells are balanced by construction',
      `tested ${choices} model/threshold choices and spent ${usd(provenance.costUsd)}`,
    );
    expectQuotes(
      part('Voice reproduction'),
      `PyTorch ${exported.torch} exported opset ${exported.opset} with \`dynamo=${exported.dynamo ? 'True' : 'False'}\` and a dynamic frame axis (axis ${exported.axis} of \`feats\`); \`onnx\` ${exported.onnx} and ONNX Runtime ${exported.onnxruntime}`,
      `The export SHA-256 is \`${exported.sha256}\``,
      `(${seconds[0]}, ${seconds[1]} and ${seconds[2]} seconds) were ${cosines[0]}, ${cosines[1]} and ${cosines[2]}, above the predeclared ${exported.minimumCosine} minimum`,
    );
  });

  it.each([
    ['../../../packages/scorers/README.md', true, '`voiceConsistency` stays `indicative`'],
    ['../../../python/scorers/README.md', true, '`voice_consistency` stays `indicative`'],
    ['../../../docs/guide.md', true, '`voiceConsistency` is indicative'],
    ['../../../docs/comparison.json', false, 'Experimental; indicative on public recordings'],
    ['../../../docs/migrating.md', false, '`voice_consistency` is indicative on VCC 2020 pairs'],
    ['../../../spec/audio.md', true, 'its status is `indicative`'],
    ['../README.md', true, 'The pair-cosine step of `voice-consistency` is indicative'],
  ] as const)(
    'keeps the pair-only status and language numbers in %s',
    async (path, ticks, general) => {
      const text = await read(path);
      expectQuotes(
        text,
        general,
        `The pair step is ${ticks ? `\`${newStatus}\`` : newStatus} ${scoped}`,
      );
      expect(text).not.toMatch(
        /\b(?:voiceConsistency|voice_consistency|voice-consistency)`? (?:is|stays) `?calibrated\b/,
      );
      if (path.includes('scorers/README.md') || path.endsWith('/guide.md')) {
        expectQuotes(text, startingPoints);
      }
    },
  );
});
