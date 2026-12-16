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
import { kappaStats } from './support.ts';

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
  frozen?: { at: string; threshold: number; developmentReportSha256: string };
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
  total: number;
  openrouterKeyUsage: number;
  unit: string;
  budgetUsd: number;
}

interface Voice {
  date: string;
  runs: Run[];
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
const hvbAt = (limit: number) => {
  const found = hvbTable.find((row) => Math.abs(row.threshold - limit) < 1e-9);
  if (found === undefined) throw new Error(`no limit ${limit}`);
  return found;
};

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

// --- The status of each scorer ------------------------------------------------------------------

/** The bars of `calibrated`, and the values of a verdict that ignores the case (spec/calibration.md). */
const BARS = { agreement: 0.7, kappa: 0.4 };
const CHANCE = { agreement: 0.5, kappa: 0 };

const holds = ({ low, high }: { low: number; high: number }, value: number) =>
  low <= value && value <= high;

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
  return bars && set !== 'icsi-mrda' ? 'calibrated' : 'indicative';
}

const status = {
  voiceConsistency: statusOf('vcc2020', vccDev, vccHold),
  speechIntelligibility: statusOf('harper-valley', hvbAt(0.2)),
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

  it('picks maxWer of Harper Valley Bank by the same rule, and the default is its first run', () => {
    expect(hvbPick).toEqual({ tied: [0.15, 0.2], pick: 0.15 });
    expect(runOf('harper-valley-development').maxWer).toBe(0.2);
  });

  it('adds up its spend', () => {
    const { costs } = voice;
    const sets = [costs['harper-valley'], costs['icsi-mrda'], costs.vcc2020];
    const total = sets.flatMap((set) => Object.values(set)).reduce((a, b) => a + b, 0);
    expect(total).toBeCloseTo(costs.total, 4);
    expect(costs.total).toBeLessThan(costs.budgetUsd);
    expect(Math.abs(costs.total - costs.openrouterKeyUsage)).toBeLessThan(0.002);
  });
});

// --- The README ---------------------------------------------------------------------------------

describe('the voice results of the README', () => {
  it('has the sections that the other pages link to', () => {
    for (const heading of [
      'Voice results by set',
      'Voice consistency on VCC 2020',
      'Speech intelligibility on Harper Valley Bank',
      'Turn-taking naturalness on ICSI and MRDA',
      'Why no holdout ran for two sets',
      'Voice costs',
      'Voice limits',
      'Voice reproduction',
    ]) {
      expect(part(heading).length, heading).toBeGreaterThan(100);
    }
  });

  it('gives the status of each scorer by the rules of the spec, and runs one holdout', async () => {
    expect(status).toEqual({
      voiceConsistency: 'indicative',
      speechIntelligibility: 'uncalibrated',
      turnTakingNaturalness: 'uncalibrated',
    });
    expect(voice.runs.filter((run) => run.split === 'holdout').map((run) => run.set)).toEqual([
      'vcc2020',
    ]);
    const holdout = (await manifestCases('vcc2020')).filter((item) => item.split === 'holdout');
    expect(vccHold.n).toBe(holdout.length);
    expectQuotes(
      results,
      `The runs of ${voice.date} calibrate none of the three voice scorers. On the ${vccHold.n} holdout pairs of \`vcc2020\`, the pair-cosine step of \`voiceConsistency\` (ECAPA-TDNN at the cosine ${vccPick.pick} that development picked) agrees with listeners on ${agreementCell(vccHold)}, and its status is \`${status.voiceConsistency}\``,
      `and their status is \`${status.speechIntelligibility}\``,
    );
  });

  it('states the rule of the status, and that the threshold of ICSI is no cutoff', () => {
    expectQuotes(
      results,
      `lower bounds of at least ${BARS.agreement} for agreement and ${BARS.kappa} for kappa`,
      `the 95% intervals of its agreement and kappa hold ${CHANCE.agreement} and ${CHANCE.kappa}`,
      `The scorer ran at its default \`threshold\` of ${runOf('icsi-mrda-development-hosted').scorerThreshold}`,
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
        status.speechIntelligibility,
      ],
      [
        '`harper-valley`',
        '`speechIntelligibility`',
        `${maxWer(hvbPick.pick)} (picked here)`,
        hvbAt(hvbPick.pick),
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
      const compare = (hits: [number, number], other: [number, number]) => {
        const found = rateDifference(
          { passes: hits[0], n: hits[1] },
          { passes: other[0], n: other[1] },
        );
        expect(found.low).toBeLessThan(0);
        expect(found.high).toBeGreaterThan(0);
        return `${signed(found.difference)} points (${signed(found.low)} to ${signed(found.high)})`;
      };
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

    it('lists the spend of each set', () => {
      const [hvb, icsiCosts, vcc] = [costs['harper-valley'], costs['icsi-mrda'], costs.vcc2020];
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
          ['All sets', '', '', '', usd(costs.total)],
        ]),
      );
      expectQuotes(
        part('Voice costs'),
        `at the list price of \`openai/whisper-1\` on OpenRouter (USD ${price} per second)`,
        `moved by USD ${costs.openrouterKeyUsage}`,
        `The budget was USD ${costs.budgetUsd}`,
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
      expectQuotes(
        part('Voice reproduction'),
        `ran through \`calibrate\` of \`@trialkit/judge\` with ${hvb.concurrency} calls at a time`,
        `with the scorer at its default \`threshold\` of ${hosted.scorerThreshold}`,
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
        `The cosine ${vccPick.pick} was picked for ECAPA-TDNN at one revision`,
        `The ${await vccTies()} ties are left out`,
        `The development splits have ${calls.length} and ${icsi('hosted').cases.length} cases`,
        `The two splits share one target speaker (\`${shared[0]}\`) through different natural recordings`,
      );
    });
  });
});

// --- The other pages ----------------------------------------------------------------------------

describe('the pages that quote the voice results', () => {
  const consistency = status.voiceConsistency;
  const uncalibrated = status.speechIntelligibility;
  // The claim about the holdout of `vcc2020`, as the pages word it, up to the closing parenthesis.
  const holdoutPairs = `agreed with listeners on ${pct(vccHold.agreement)} of ${vccHold.n} VCC 2020 holdout pairs (ECAPA-TDNN at the cosine ${vccPick.pick}`;
  const hvbCalls = `on ${calls.length} development calls of HarperValleyBank`;
  const icsiCases = `on ${icsi('hosted').cases.length} development cases from ICSI meetings`;
  const noBatch = 'does not test the verdict of a batch of three or more clips';
  const noSignal = 'because their development runs showed no signal';
  const notNatural = 'not natural turn-taking';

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
        '`harper-valley`',
        'development, no holdout',
        hvbAt(0.2),
        status.speechIntelligibility,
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
      `the scorer raised no interruption in ${hosted.cases.length} cases`,
      `it agreed on ${whole(window.agreement)} of the ${window.n} cases that it could measure`,
    );
  });

  it('states the results in the audio spec', async () => {
    expectQuotes(
      await read('../../../spec/audio.md'),
      `experimental and ${status.turnTakingNaturalness}: ${icsiCases} its verdicts did not follow the interruptions and backchannels that people tagged`,
      `experimental and ${uncalibrated}: ${hvbCalls}, WER did not separate the calls rated 5 from the calls rated 3`,
      `its status is \`${consistency}\`: the pair-cosine step that it applies to each pair of a batch ${holdoutPairs}), and that run ${noBatch}`,
    );
  });

  it('states the rules of the status in the calibration spec and in the bars of the guide', async () => {
    expectQuotes(
      await read('../../../spec/calibration.md'),
      `the lower bounds of the 95% intervals of the agreement and of kappa are at least ${BARS.agreement} and ${BARS.kappa}`,
      `the 95% intervals of its agreement and of kappa hold ${CHANCE.agreement} and ${CHANCE.kappa}`,
      '`icsi-mrda` is never above `indicative`',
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
    },
    {
      path: '../../../python/scorers/README.md',
      names: ['voice_consistency', 'speech_intelligibility', 'turn_taking_naturalness'],
    },
  ])('states the results in $path', async ({ path, names: [voiceName, speechName, turnName] }) => {
    expectQuotes(
      await read(path),
      `\`${voiceName}\` ran on public recordings and is ${consistency}: the pair-cosine step that it applies to each pair of a batch ${holdoutPairs}, a threshold that belongs to that model), and the run ${noBatch}`,
      `\`${speechName}\` and \`${turnName}\` also ran on public recordings and stay ${uncalibrated}, ${noSignal}`,
      `The numbers of \`${turnName}\` measure agreement with tagged interruptions and backchannels, ${notNatural}`,
    );
  });

  it('states the results in the guide', async () => {
    expectQuotes(
      await read('../../../docs/guide.md'),
      `\`voiceConsistency\` is ${consistency}: the pair-cosine step that it applies to each pair of a batch ${holdoutPairs}, a threshold that belongs to that model), and the run ${noBatch}`,
      `\`speechIntelligibility\` and \`turnTakingNaturalness\` are ${uncalibrated}, ${noSignal}`,
      `measure agreement with tagged interruptions and backchannels, ${notNatural}`,
    );
  });

  it('states the results in the comparison data', async () => {
    expectQuotes(
      await read('../../../docs/comparison.json'),
      `is an experimental, ${uncalibrated} word error rate proxy: ${hvbCalls}, word error rate did not follow the human understandability rating (AUC ${hvbAuc.toFixed(3)})`,
      `Experimental; ${consistency} on public recordings: its pair-cosine step (the cosine of one pair of a batch) ${holdoutPairs}), and that run ${noBatch}`,
      `Experimental and ${status.turnTakingNaturalness}: on ICSI meetings its verdicts did not follow the interruptions and backchannels that people tagged (agreement with tags, ${notNatural})`,
      `one paid development run on public calls (${voice.date}), no holdout`,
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
      `The pair-cosine step of \`voice_consistency\` is ${consistency} on VCC 2020 pairs`,
      `The other two are ${uncalibrated} (no signal on development)`,
      `turn-taking numbers measure agreement with tagged interruptions, ${notNatural}`,
      '(../examples/metric-recipes/results/README.md#voice-results)',
    );
    expect(migrating).not.toContain('Naturalness, intelligibility, consistency, turn-taking');
  });

  it('states the results in the README of the example', async () => {
    expectQuotes(
      await read('../README.md'),
      `The pair-cosine step of \`voice-consistency\` is ${consistency} (${pct(vccHold.agreement)} agreement with listeners on ${vccHold.n} holdout pairs of \`vcc2020\`, ECAPA-TDNN at the cosine ${vccPick.pick}), and the run ${noBatch}`,
      `\`speech-intelligibility\` and \`turn-taking-naturalness\` are ${uncalibrated}, ${noSignal}`,
      `The numbers of \`icsi-mrda\` measure agreement with tagged interruptions and backchannels, ${notNatural}`,
    );
  });
});
