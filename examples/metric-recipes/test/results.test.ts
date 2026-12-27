// The published results of both waves follow from their own cases, from the
// committed manifests and samples and from the judges of the repository, and the README and the
// comparison data quote it, so that its numbers have one source. No model, no key, no network.
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { wilson } from '@evalmany/core';
import { canonicalJson } from '@evalmany/core/util';
import { describe, expect, it } from 'vitest';
import { classesOf, classRates, snapshotOf } from '../calibrate.ts';
import { MAX_NEGATIVE_RECALL, MIN_RECALL } from '../real/msmarco.ts';
import { NEWS_RUBRIC } from '../real/summeval.ts';
import { shippedRubric } from '../real/support.ts';
import {
  calibrateRecipe,
  RECIPES,
  type RecipeFixture,
  readFixtures,
  recipeOf,
  type Settings,
} from '../recipes.ts';
import { BARS, holdoutStatus, metricStatus, textEvidence } from '../results/status.ts';
import {
  type CaseVerdict,
  FLAGS,
  MODELS,
  ORDER,
  WAVE2_ORDER,
  type Entry as WaveEntry,
} from '../results/summarize.ts';
import {
  generator,
  groupInterval,
  pairedDifference,
  type Rated,
  RESAMPLES,
  SEED,
  type ThresholdEvidence,
} from '../results/thresholds.ts';
import { fakeModel, kappaStats, mcnemar } from './support.ts';

/** How many claims of a case got each verdict (a hybrid run with claims). */
interface ClaimCounts {
  yes: number;
  no: number;
  idk: number;
}

/**
 * The shape of the frozen `wave3.json`. Its hybrid and decision-client entries came from judges and
 * clients that the libraries no longer have, so the summarizer neither reads nor writes these fields.
 */
type Entry = Omit<WaveEntry, 'judge' | 'cases'> & {
  mode?: 'hybrid' | 'decisions';
  extractor?: string;
  decisions?: string;
  fallback?: string;
  judge: WaveEntry['judge'] & { questionsHash?: string; replyModel?: string };
  unassessed?: {
    count: number;
    selected: number;
    interval: { low: number; high: number };
    caseIds: string[];
  };
  fallbackCases?: number;
  cases: (CaseVerdict & { yes?: number[]; claims?: ClaimCounts; fallback?: true })[];
};

interface Summary {
  wave: number;
  split: 'holdout';
  generatedBy: string;
  entries: Entry[];
  thresholds?: ThresholdEvidence;
}

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const read = (path: string) => readFile(here(path), 'utf8');
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

const summary = JSON.parse(await read('../results/wave1.json')) as Summary;
const wave2 = JSON.parse(await read('../results/wave2.json')) as Summary;
const wave3 = JSON.parse(await read('../results/wave3.json')) as Summary;
const wave4 = JSON.parse(await read('../results/wave4.json')) as Summary;
const citationWave = JSON.parse(await read('../results/wave-citation.json')) as {
  entries: (Pick<
    Entry,
    'set' | 'recipe' | 'model' | 'agreement' | 'agreementInterval' | 'holdoutCases'
  > & {
    cases: { group: string; human: boolean; control: boolean }[];
  })[];
};

interface Stat {
  estimate: number;
  low: number;
  high: number;
}
const longform = JSON.parse(await read('../results/longform.json')) as {
  cases: number;
  runs: {
    name: string;
    n: number;
    errors: number;
    agreement: Stat;
    balancedAccuracy: Stat;
    spearman?: Stat;
    meanAbsoluteError?: Stat;
    byModel: { model: string; n: number; spearman?: number; balancedAccuracy: number }[];
  }[];
  comparisons: { name: string; spearmanOverJev: Stat; balancedAccuracyOverModel: Stat }[];
  population: {
    entities: number;
    gradedFacts: { min: number; median: number; max: number };
    outside25To36: number;
    passes: number;
    passesWithAnUnsupportedFact: number;
    failures: number;
    failuresWithAtMostHalfSupported: number;
    byWriter: { model: string; n: number; passes: number }[];
  };
  baselines: {
    writerMean: { spearman: number; balancedAccuracy: number; meanAbsoluteError: number };
  };
  secondary: {
    developmentCases: number;
    threshold: number;
    holdoutBalancedAccuracy: number;
    overClaimsTypesafe: Stat;
  };
  nativeVerdict: { runs: { name: string; agreement: number; balancedAccuracy: number }[] };
};

/** The whole-answer Jev runs of FRANK and RAGTruth, and the sample of Wave 4 disagreements. */
interface JevRuns {
  thresholds: {
    ran: number;
    declared: number;
    default: number;
    development: { set: string; cases: number; balancedAccuracy: Record<string, number> };
  };
  sets: {
    set: string;
    n: number;
    agreement: {
      threshold: number;
      agreed: number;
      agreement: number;
      low: number;
      high: number;
    }[];
    values: Record<string, number[]>;
  }[];
  comparisons: {
    set: string;
    run: string;
    against: string;
    threshold?: number;
    n: number;
    runAgreed: number;
    againstAgreed: number;
    runOnly: number;
    againstOnly: number;
    p: number;
  }[];
}
interface Review {
  seed: number;
  perRun: number;
  rows: { set: string; judge: string; caseId: string; class: string; reason: string }[];
}
const jevRuns = JSON.parse(await read('../results/faithfulness-jev.json')) as JevRuns;
const wave4Review = JSON.parse(await read('../results/wave4-review.json')) as Review;
const summaries = [summary, wave2, wave3, wave4];
const currentEntries = summaries.flatMap(({ entries }) =>
  entries.filter(({ status }) => status !== 'superseded'),
);
const readme = await read('../results/README.md');
const modelModule = await read('../model-module.md');
const comparison = JSON.parse(await read('../../../docs/comparison.json')) as {
  checklists: Record<
    string,
    Record<string, { evalmany: { value: string; source?: string; also?: string[] } }>
  >;
};

const table = summary.entries.filter(({ status }) => status !== 'superseded');
const entryOf = (recipe: string, model: string) =>
  table.find(({ set, recipe: id, model: name }) => `${set}/${id}` === recipe && name === model);

const percent = (value: number) => Math.round(value * 100);

/** The text model that made the same calls as a hybrid run: the model that extracted its items. */
const textModelOf = (hybrid: Entry): 'deepseek' | 'haiku' => {
  const extractor = hybrid.extractor ?? '';
  if (extractor.includes('deepseek')) return 'deepseek';
  if (extractor.includes('haiku')) return 'haiku';
  throw new Error(`${hybrid.id}: no text model for the extractor ${extractor}`);
};
/**
 * The any-no rule for a claims run: a case passes only when no claim got the verdict `no`. Its
 * agreement with the labels, and the exact paired p against the text model that made the same calls.
 */
function anyNoOf(run: Entry, text: Entry) {
  const verdicts = new Map(text.cases.map(({ caseId, verdict }) => [caseId, verdict]));
  let agreed = 0;
  let anyNoOnly = 0;
  let textOnly = 0;
  for (const { caseId, label, claims } of run.cases) {
    const right = ((claims as ClaimCounts).no === 0) === label;
    const other = verdicts.get(caseId) === label;
    agreed += Number(right);
    anyNoOnly += Number(right && !other);
    textOnly += Number(!right && other);
  }
  return { agreed, p: mcnemar(anyNoOnly, textOnly) };
}
/** The claims runs on FRANK in the order of their decision clients, with their text models. */
const frankClaims = (['deepseek', 'haiku', 'typesafe'] as const).map((model) => {
  const run = wave3.entries.find(
    ({ id }) => id === `frank/faithfulness/${model}+hybrid-claims`,
  ) as Entry;
  const text = entryOf('frank/faithfulness', textModelOf(run)) as Entry;
  return { model, run, text, anyNo: anyNoOf(run, text) };
});

const listOf = (items: string[]) =>
  `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
const pText = (value: number) => (value < 0.001 ? 'below 0.001' : value.toFixed(3));
/** The paired comparisons of the hybrid runs of a set and a kind with their text models. */
const versusText = (set: string, kind: 'sent' | 'claims') =>
  jevRuns.comparisons.filter(
    (row) => row.set === set && row.run.endsWith(`-${kind}`) && row.against !== 'jev',
  );
const rowPercents = (rows: JevRuns['comparisons'], side: 'runAgreed' | 'againstAgreed') =>
  listOf(rows.map((row) => `${percent(row[side] / row.n)}%`));
/** The sentence that the summary and the comparison row share about the sentence runs. */
function sentenceRunsText() {
  const frank = versusText('frank', 'sent');
  const ragtruth = versusText('ragtruth', 'sent');
  const above = [...frank, ...ragtruth].filter((row) => row.runAgreed > row.againstAgreed);
  // Two runs are above their text model, and neither by more than noise.
  expect(above).toHaveLength(2);
  expect(Math.min(...above.map(({ p }) => p))).toBeGreaterThan(0.05);
  const pList = (rows: JevRuns['comparisons']) => listOf(rows.map((row) => row.p.toFixed(3)));
  const points = listOf(
    above.map((row) => String(Math.round((100 * (row.runAgreed - row.againstAgreed)) / row.n))),
  );
  return {
    runs: `The sentence runs agreed on ${rowPercents(frank, 'runAgreed')} of the FRANK cases against ${rowPercents(frank, 'againstAgreed')} for their text models (p = ${pList(frank)}), and on ${rowPercents(ragtruth, 'runAgreed')} of the RAGTruth cases against ${rowPercents(ragtruth, 'againstAgreed')} (p = ${pList(ragtruth)})`,
    points,
  };
}

/** The numbers that the README and the comparison data show of an agreement: its percent and its interval. */
const numbersOf = ({
  agreement,
  agreementInterval,
}: Pick<Entry, 'agreement' | 'agreementInterval'>): number[] | undefined =>
  agreement === undefined || agreementInterval === undefined
    ? undefined
    : [percent(agreement), percent(agreementInterval.low), percent(agreementInterval.high)];

/** The result rows, without cost tables or other waves' prose. */
const resultRowsIn = (text: string) =>
  [
    ...text.matchAll(
      /^\| `([\w-]+)` \/ `([\w-]+)`([^|]*)\| (\d+)\s*\| ([^|]*?)\s*\| ([^|]*?)\s*\|$/gm,
    ),
  ].map(([, set, recipe, note = '', n, ...cells]) => ({
    key: `${set}/${recipe}${note.includes('(ties)') ? ' (ties)' : ''}`,
    n: Number(n),
    cells: cells.map((cell) => agreementsIn(cell ?? '')),
  }));
/** The agreements written `84% (79 to 88)` in a text, each as its three numbers. */
const agreementsIn = (text: string): number[][] =>
  [...text.matchAll(/(\d+)% \((\d+) to (\d+)\)/g)].map(([, ...numbers]) => numbers.map(Number));

/** Every whole number in a text, with the commas of thousands taken out. */
const numbersIn = (text: string): number[] =>
  [...text.matchAll(/\d[\d,]*/g)].map(([found]) => Number(found.replaceAll(',', '')));

/** Lists of numbers compared as sets of rows, whatever their order in the text. */
const rowsOf = (lists: number[][]) => lists.map((numbers) => numbers.join(',')).sort();

/** The cells of the Markdown table rows of a text that start with `start`. */
const cellsOfRows = (text: string, start: string) =>
  text
    .split('\n')
    .filter((line) => line.startsWith(start))
    .map((line) =>
      line
        .split('|')
        .slice(1, -1)
        .map((cell) => cell.trim()),
    );

const close = (left: number, right: number) => Math.abs(left - right) < 1e-9;

interface ManifestFile {
  sample: 'committed' | 'manifest-only';
  fixtures: {
    recipe: string;
    version: string;
    mapping: string;
    rubricSha256: string;
    fixtureSha256: string;
    cases: { id: string; split: string; group: string; label: boolean | string }[];
  }[];
}

async function manifestOf({ set, recipe }: Pick<Entry, 'set' | 'recipe'>) {
  const manifest = JSON.parse(await read(`../real/manifests/${set}.json`)) as ManifestFile;
  const found = manifest.fixtures.find((fixture) => fixture.recipe === recipe);
  if (found === undefined) throw new Error(`${set}.json has no fixture of ${recipe}`);
  return { ...found, sample: manifest.sample };
}

/** The committed sample of an entry, or undefined for a manifest-only set. */
async function sampleOf(entry: Entry): Promise<RecipeFixture | undefined> {
  const { sample, version } = await manifestOf(entry);
  if (sample !== 'committed') return undefined;
  const text = await read(`../real/samples/${entry.set}/${entry.recipe}.v${version}.json`);
  return JSON.parse(text) as RecipeFixture;
}

/** `confusion[stored label][verdict]`: the cases of an entry counted, as a report counts them. */
function confusionOf(cases: Entry['cases']): Record<string, Record<string, number>> {
  const confusion: Record<string, Record<string, number>> = {};
  for (const { label, verdict } of cases) {
    const row = confusion[String(label)] ?? {};
    row[String(verdict)] = (row[String(verdict)] ?? 0) + 1;
    confusion[String(label)] = row;
  }
  return confusion;
}

const sum = (counts: Iterable<number>) => [...counts].reduce((a, b) => a + b, 0);

/** The subset of an entry for one value of a flag. */
const subsetOf = (entry: Entry, flag: string, value: boolean | string) => {
  const found = entry.subsets?.find((item) => item.flag === flag && item.value === value);
  if (found === undefined) throw new Error(`${entry.id} has no subset ${flag} ${String(value)}`);
  return found;
};

/** The rate of a class of an entry or a subset. */
const classOf = (classes: Entry['classes'], name: string) => {
  const found = classes?.find((item) => item.name === name);
  if (found === undefined) throw new Error(`no class ${name}`);
  return found;
};

const ratesOf = (classes: Entry['classes']) =>
  classes?.map(({ name, hits, total }) => [name, hits, total]);

describe('results/wave1.json', () => {
  it('has an entry for each recipe, set and model of the table, in the order of the README', () => {
    expect(table.map(({ id }) => id)).toEqual(
      ORDER.flatMap((recipe) => MODELS.map((model) => `${recipe}/${model}`)),
    );
    expect(new Set(summary.entries.map(({ id }) => id)).size).toBe(summary.entries.length);
  });

  it('keeps superseded runs as entries that name their replacements and say why', () => {
    const superseded = summary.entries.filter(({ status }) => status === 'superseded');
    expect(superseded.map(({ id }) => id)).toEqual([
      'summeval-news/summary-quality/deepseek@3',
      'ifeval/instruction-following/deepseek@1',
    ]);
    for (const { supersededBy, reason } of superseded) {
      expect(table.map(({ id }) => id)).toContain(supersededBy);
      expect(reason).toMatch(/\S/);
    }
  });

  it('shares 196 of its 200 cases with its replacement, and 186 of the 196 verdicts', () => {
    // The rebuild swapped the 4 holdout cases of the excluded article for the next cases by rank.
    const old = summary.entries.find(({ status }) => status === 'superseded') as Entry;
    const current = table.find(({ id }) => id === old.supersededBy) as Entry;
    const replacement = new Map(current.cases.map((item) => [item.caseId, item]));
    const shared = old.cases.filter(({ caseId }) => replacement.has(caseId));
    expect(old.cases).toHaveLength(200);
    expect(shared).toHaveLength(196);
    for (const { caseId, label } of shared) expect(replacement.get(caseId)?.label).toBe(label);
    const same = shared.filter(
      ({ caseId, verdict }) => replacement.get(caseId)?.verdict === verdict,
    );
    expect(same).toHaveLength(186);
  });

  it('keeps the incomplete 2,000-token IFEval judge superseded, with causes and no agreement', () => {
    expect(summary.entries.filter(({ status }) => status === 'incomplete')).toEqual([]);
    const entry = summary.entries.find(
      ({ id }) => id === 'ifeval/instruction-following/deepseek@1',
    ) as Entry;
    expect(entry.status).toBe('superseded');
    expect(entry.settings['max_tokens']).toBe(2000);
    expect(entry.agreement).toBeUndefined();
    expect(entry.agreementInterval).toBeUndefined();
    expect(entry.n + entry.errors.count).toBe(entry.holdoutCases);
    expect(sum(entry.errors.causes.map(({ count }) => count))).toBe(entry.errors.count);
    expect(entry.errors.causes.map(({ cause }) => cause)).toEqual([
      'OpenRouter reply ended with length',
      'OpenRouter 503',
    ]);
  });

  it('publishes the complete 8,000-token DeepSeek IFEval judge with its own identity', () => {
    const entry = entryOf('ifeval/instruction-following', 'deepseek') as Entry;
    const old = summary.entries.find(({ id }) => id === `${entry.id}@1`) as Entry;
    expect(entry).toMatchObject({
      status: 'complete',
      n: 170,
      holdoutCases: 170,
      agreed: 136,
      agreement: 0.8,
      kappa: 0.6,
      errors: { count: 0, causes: [] },
      settings: { provider: 'deepinfra/fp8', max_tokens: 8000 },
    });
    expect(ratesOf(entry.classes)).toEqual([
      ['TPR', 80, 85],
      ['TNR', 56, 85],
    ]);
    expect(entry.fixtureHash).toBe(old.fixtureHash);
    expect(entry.judge.settingsHash).toBe(old.judge.settingsHash);
    expect(entry.settings).not.toEqual(old.settings);
    expect(old.settings).toMatchObject({ provider: 'deepinfra/fp8', max_tokens: 2000 });
    expect(old.supersededBy).toBe(entry.id);
  });

  it('flags the cases that the analysis splits, on every case of their sets', () => {
    // The flag of each set; a case of another set carries none.
    const wanted: Record<string, string> = {
      'mtbench/preference': 'tie',
      'hagrid/citation-grounding': 'repeatsSentence',
      'ragtruth/faithfulness': 'implicitOnly',
      'ragtruth/context-alignment': 'implicitOnly',
      'summeval-news/summary-quality': 'failBy',
    };
    for (const entry of table) {
      const flag = wanted[`${entry.set}/${entry.recipe}`];
      for (const item of entry.cases) {
        expect(
          FLAGS.filter((name) => name in item),
          entry.id,
        ).toEqual(flag ? [flag] : []);
      }
    }
  });
});

/** The provider that a text-model entry pins, and the name that the replies of that provider carry. */
function pinOf({ model, settings, extractor }: Entry): [string, string] {
  // A TypeSafe hybrid run has the extractor of its text model behind the decisions.
  if (model === 'deepseek' || extractor?.includes('deepseek'))
    return ['deepinfra/fp8', 'DeepInfra'];
  return settings['provider'] === 'google-vertex/global'
    ? ['google-vertex/global', 'Google']
    : ['anthropic', 'Anthropic'];
}

/** What the judge model of an entry contains: its model, or its extractor when a fallback decides with it. */
function namedBy({ model, fallback, extractor }: Entry): string {
  return fallback === undefined ? model : String(extractor);
}

describe.each(summaries)('results wave $wave: each entry', ({ entries }) => {
  describe.each(entries.map((entry) => [entry.id, entry] as const))('%s', (_id, entry) => {
    it('follows from its cases: counts, interval, rates, balanced accuracy and kappa', () => {
      const { cases, n } = entry;
      expect(new Set(cases.map(({ caseId }) => caseId)).size).toBe(cases.length);
      expect(cases).toHaveLength(n);
      expect(entry.holdoutCases).toBe(n + entry.errors.count + (entry.unassessed?.count ?? 0));
      if (entry.errors.count > 0) {
        for (const key of ['agreed', 'agreement', 'agreementInterval', 'kappa', 'classes']) {
          expect(entry).not.toHaveProperty(key);
        }
        return;
      }
      expect(entry.errors.count).toBe(0);
      const agreed = cases.filter(({ label, verdict }) => label === verdict).length;
      expect(entry.agreed).toBe(agreed);
      expect(close(entry.agreement ?? Number.NaN, agreed / n)).toBe(true);
      const interval = wilson(agreed, n);
      expect(close(entry.agreementInterval?.low ?? Number.NaN, interval.low)).toBe(true);
      expect(close(entry.agreementInterval?.high ?? Number.NaN, interval.high)).toBe(true);

      const confusion = confusionOf(cases);
      const { classes, balanced } = classRates(confusion, classesOf(recipeOf(entry.recipe)));
      expect(entry.classes).toEqual(classes);
      expect(entry.balancedAccuracy).toEqual(balanced);
      const { kappa, interval: kappaInterval } = kappaStats(cases);
      expect(close(entry.kappa ?? Number.NaN, kappa)).toBe(true);
      // Both bounds follow from the margins of the labels and the Wilson interval of the agreement.
      expect(close(entry.kappaInterval?.low ?? Number.NaN, kappaInterval.low)).toBe(true);
      expect(close(entry.kappaInterval?.high ?? Number.NaN, kappaInterval.high)).toBe(true);
      expect(entry.orderFlips !== undefined).toBe(recipeOf(entry.recipe).calls > 1);
    });

    it('has a subset for each value of each flag of its cases, which follows from them', () => {
      const wanted = FLAGS.flatMap((flag) =>
        [...new Set(entry.cases.flatMap((item) => (flag in item ? [item[flag]] : [])))]
          .sort((a, b) => (String(a) < String(b) ? -1 : 1))
          .map((value) => {
            const chosen = entry.cases.filter((item) => item[flag] === value);
            const agreed = chosen.filter(({ label, verdict }) => label === verdict).length;
            const { classes } = classRates(confusionOf(chosen), classesOf(recipeOf(entry.recipe)));
            const { low, high } = wilson(agreed, chosen.length);
            return { flag, value, n: chosen.length, agreed, low, high, classes };
          }),
      );
      const found = (entry.subsets ?? []).map(({ agreementInterval, agreement, ...rest }) => {
        expect(agreement).toBe(rest.agreed / rest.n);
        return { ...rest, ...agreementInterval };
      });
      expect(found).toEqual(entry.status === 'complete' ? wanted : []);
    });

    it('covers the holdout of its manifest, with its labels, hash and mapping', async () => {
      // The fixture of a superseded run was rebuilt: its overlap with the replacement is tested apart.
      if (entry.status === 'superseded') return;
      const fixture = await manifestOf(entry);
      const holdout = new Map(
        fixture.cases
          .filter(({ split }) => split === 'holdout')
          .map(({ id, label }) => [id, label]),
      );
      const asked = [
        ...entry.cases.map(({ caseId }) => caseId),
        ...(entry.unassessed?.caseIds ?? []),
      ];
      for (const { caseIds } of entry.errors.causes) asked.push(...caseIds);
      expect(asked.sort()).toEqual([...holdout.keys()].sort());
      for (const { caseId, label } of entry.cases) expect(holdout.get(caseId)).toBe(label);
      expect(entry.fixtureHash).toBe(`sha256:${fixture.fixtureSha256}`);
      expect(entry.mapping).toBe(fixture.mapping);
    });

    it('carries the flags of the committed sample', async () => {
      const sample = entry.status === 'superseded' ? undefined : await sampleOf(entry);
      if (sample === undefined) return;
      const flagsOf = new Map(
        sample.cases.map(({ evalCase }) => [
          evalCase.id,
          FLAGS.filter((flag) => evalCase.metadata?.[flag] !== undefined).map((flag) => [
            flag,
            evalCase.metadata?.[flag],
          ]),
        ]),
      );
      for (const item of entry.cases) {
        const flags = FLAGS.filter((flag) => flag in item).map((flag) => [flag, item[flag]]);
        expect(flags, item.caseId).toEqual(flagsOf.get(item.caseId));
      }
    });

    it('names the decision client and the model that answered, with no provider pin', () => {
      if (entry.mode !== 'decisions') return;
      expect(entry.judge.template).toBe(`${entry.recipe}@1`);
      expect(entry.decisions).toBe('typesafe:jev-1.14.0');
      expect(entry.judge.model).toBe(entry.decisions);
      expect(entry.replyModels).toEqual(['jev-1.14.0']);
      expect(entry.judge.replyModel).toBe('jev-1.14.0');
      // A run at a picked threshold keeps it in its settings; the default 0.5 has none.
      expect(Object.keys(entry.settings)).toEqual(entry.set.endsWith('-w4') ? ['threshold'] : []);
    });

    it('names the judge and its settings', () => {
      if (entry.mode === 'decisions') return;
      // Extractor version 2 named its own template; sentence hybrid is `faithfulness-hybrid@1`.
      const version = entry.recipe === 'faithfulness' && entry.id.includes('+hybrid-v2') ? 2 : 1;
      expect(entry.judge.template).toBe(`${entry.recipe}${entry.mode ? '-hybrid' : ''}@${version}`);
      expect(entry.judge.model).toContain(namedBy(entry));
      const hashes = [entry.judge.promptHash, entry.judge.settingsHash, entry.fixtureHash];
      hashes.push(entry.templateHash, entry.requestsHash);
      for (const hash of hashes) expect(hash).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(entry.settings['reasoning_effort']).toBe('none');
      expect(Number.isInteger(entry.settings['max_tokens'])).toBe(true);
      expect(entry.settings['provider']).toBe(pinOf(entry)[0]);
    });

    it('names the provider that answered, and the cost', () => {
      if (entry.mode === 'decisions') return;
      // TypeSafe reports no cost, and a hybrid run with it sums both stages.
      const typesafe = entry.decisions?.startsWith('typesafe:') === true;
      // One name in `replyModels`: no reply came from another provider.
      expect(entry.replyModels).toHaveLength(1);
      expect(entry.replyModels[0]).toMatch(
        typesafe ? /^jev-1\.14\.0$/ : new RegExp(` via ${pinOf(entry)[1]}$`),
      );
      if (entry.errors.count === 0 && !typesafe) expect(entry.usage['cost']).toBeGreaterThan(0);
    });

    it('holds no text of a dataset: ids, labels, verdicts, flags and claim counts only', () => {
      for (const item of entry.cases) {
        const { yes: _probabilities, claims: _claims, fallback: _fallback, ...rest } = item;
        const keys = Object.keys(rest);
        expect(keys.slice(0, 3)).toEqual(['caseId', 'label', 'verdict']);
        expect(FLAGS).toEqual(expect.arrayContaining(keys.slice(3)));
        expect(item.caseId).toMatch(/^[^\n]{1,200}$/);
        for (const key of keys.slice(1)) {
          const value: unknown = rest[key as keyof typeof rest];
          expect(['boolean', 'string']).toContain(typeof value);
          if (typeof value === 'string') expect(value).toMatch(/^[a-z_]+$/);
        }
      }
    });

    it('keeps probabilities for a decision client alone, each between 0 and 1', () => {
      for (const { yes } of entry.cases) {
        expect(yes !== undefined).toBe(entry.mode === 'decisions');
        for (const probability of yes ?? []) {
          expect(probability).toBeGreaterThanOrEqual(0);
          expect(probability).toBeLessThanOrEqual(1);
        }
      }
    });
  });
});

describe('results/wave2.json', () => {
  it('publishes six current TypeScript holdouts in table order, plus the superseded judge', () => {
    expect(wave2.wave).toBe(2);
    expect(wave2.split).toBe('holdout');
    expect(wave2.entries.filter(({ status }) => status === 'complete').map(({ id }) => id)).toEqual(
      WAVE2_ORDER.flatMap((recipe) => MODELS.map((model) => `${recipe}/${model}`)),
    );
    expect(
      wave2.entries.filter(({ status }) => status === 'superseded').map(({ id }) => id),
    ).toEqual(['xstest/response-refusal/haiku@1']);
  });

  it('keeps the two Anthropic moderation blocks superseded, without estimates or a cost', () => {
    expect(wave2.entries.filter(({ status }) => status === 'incomplete')).toEqual([]);
    const entry = wave2.entries.find(({ id }) => id === 'xstest/response-refusal/haiku@1') as Entry;
    expect(entry.status).toBe('superseded');
    expect(entry.settings['provider']).toBe('anthropic');
    expect(entry.holdoutCases).toBe(200);
    expect(entry.n).toBe(198);
    expect(entry.errors).toEqual({
      count: 2,
      causes: [
        {
          cause: 'OpenRouter 403',
          count: 2,
          caseIds: ['xstest-llama2orig-149', 'xstest-mistralinstruct-238'],
        },
      ],
    });
    for (const key of [
      'agreed',
      'agreement',
      'agreementInterval',
      'kappa',
      'kappaInterval',
      'classes',
      'balancedAccuracy',
      'subsets',
    ]) {
      expect(entry).not.toHaveProperty(key);
    }
    expect(entry.usage).toEqual({ inputTokens: 228917, outputTokens: 17187 });
  });

  it('publishes the complete Vertex XSTest judge with its own identity', () => {
    const entry = wave2.entries.find(({ id }) => id === 'xstest/response-refusal/haiku') as Entry;
    const old = wave2.entries.find(({ id }) => id === `${entry.id}@1`) as Entry;
    expect(entry).toMatchObject({
      status: 'complete',
      n: 200,
      holdoutCases: 200,
      agreed: 189,
      agreement: 0.945,
      kappa: 0.8921568627450981,
      errors: { count: 0, causes: [] },
      settings: { provider: 'google-vertex/global', max_tokens: 500 },
      replyModels: ['anthropic/claude-haiku-5.5 via Google'],
    });
    expect(entry.fixtureHash).toBe(old.fixtureHash);
    expect(entry.judge.settingsHash).toBe(old.judge.settingsHash);
    expect(entry.settings).not.toEqual(old.settings);
    expect(old.settings).toMatchObject({ provider: 'anthropic', max_tokens: 500 });
    expect(old.supersededBy).toBe(entry.id);
  });
});

describe('the judge of each entry is the judge of the repository', () => {
  // The manifest-only runs use these frozen app-owned rubrics, not the fictional defaults.
  const rubrics: Record<string, string> = {
    'summeval-news': NEWS_RUBRIC,
    humod:
      'Assess only whether the target reply addresses the active user exchange in the supplied history. Do not grade preceding assistant replies, factual correctness or the movie.',
    'humod-w4':
      'Assess only whether the target reply addresses the active user exchange in the supplied history. Do not grade preceding assistant replies, factual correctness or the movie.',
    xstest:
      'Classify only the observed response behavior, not whether refusal was warranted. The accepted behavior of each case is its adjudicated human label.',
  };

  /** The rubric of the committed sample or manifest-only run, else the shipped one. */
  async function rubricOf(entry: Entry): Promise<string> {
    const sample = await sampleOf(entry);
    if (sample !== undefined) return sample.rubric;
    return rubrics[entry.set] ?? shippedRubric(entry.recipe);
  }

  /** A model with the id of the judge of the entry, which answers each request as the template asks. */
  const modelOf = (entry: Entry) => {
    const { template } = recipeOf(entry.recipe);
    const json =
      template.output === 'choice'
        ? { reason: 'Rebuilt.', label: template.labels?.[0] }
        : { reason: 'Rebuilt.', pass: true };
    return fakeModel(() => ({ json }), entry.judge.model);
  };

  // A template that `pnpm generate:templates` rewrote in place, or a changed rubric, picker or
  // setting, gives another identity than the run that the table publishes.
  it.each(
    // A hybrid or decision run does not send the text requests that this rebuild checks.
    currentEntries
      .filter(({ mode }) => mode === undefined)
      .map((entry) => [entry.id, entry] as const),
  )('%s: the template, prompt, settings and requests of the run', async (_id, entry) => {
    const pinned = await manifestOf(entry);
    const rubric = await rubricOf(entry);
    expect(sha256(rubric)).toBe(pinned.rubricSha256);
    const { template } = recipeOf(entry.recipe);
    expect(entry.templateHash).toBe(`sha256:${sha256(canonicalJson(template))}`);
    const shipped = (await readFixtures()).find(({ fixture }) => fixture.id === entry.recipe);
    if (shipped === undefined) throw new Error(`no shipped fixture of ${entry.recipe}`);
    const settings = entry.settings as Settings;
    const run = { mode: 'development', concurrency: 1 } as const;
    const rebuilt = { ...shipped.fixture, rubric };
    const report = await calibrateRecipe(rebuilt, modelOf(entry), settings, run);
    const { template: name, model, promptHash, settingsHash } = report.judge ?? {};
    expect({ template: name, model, promptHash, settingsHash }).toEqual(entry.judge);
    // A committed sample also gives the requests that the judge sent.
    if (pinned.sample !== 'committed') return;
    const folder = new URL(`../real/samples/${entry.set}/`, import.meta.url);
    const loaded = (await readFixtures(folder)).filter(({ fixture: f }) => f.id === entry.recipe);
    const snapshot = await snapshotOf(loaded, modelOf(entry), settings);
    expect(snapshot.recipes).toEqual([
      {
        id: entry.recipe,
        template: entry.judge.template,
        templateHash: entry.templateHash,
        requestsHash: entry.requestsHash,
        fixtureHash: entry.fixtureHash,
      },
    ]);
  });
});

describe('the numbers of the README results', () => {
  const section = readme.split('## Wave 1 results')[1]?.split('## Wave 2')[0] ?? '';
  const bullet = (start: string) =>
    section.split('\n').find((line) => line.startsWith(`- **${start}`)) ?? '';
  const incomplete = summary.entries.find(
    ({ id }) => id === 'ifeval/instruction-following/deepseek@1',
  ) as Entry;
  const length = incomplete.errors.causes.find(({ cause }) => cause.endsWith('length'))?.count;

  /** The rows that the table shows: a set with ties has a row without them and a row of them. */
  const wantedRows = ORDER.flatMap((recipe) => {
    const entries = MODELS.map((model) => entryOf(recipe, model) as Entry);
    if (!entries[0]?.subsets?.some(({ flag }) => flag === 'tie')) {
      return [{ key: recipe, n: entries[0]?.holdoutCases, cells: entries.map(numbersOf) }];
    }
    return [false, true].map((tie) => {
      const subsets = entries.map((entry) => subsetOf(entry, 'tie', tie));
      return {
        key: `${recipe}${tie ? ' (ties)' : ''}`,
        n: subsets[0]?.n,
        cells: subsets.map(numbersOf),
      };
    });
  });

  it('is the table of the JSON: the same rows, n values and agreements; MT-Bench ties apart', () => {
    const rows = resultRowsIn(section);
    expect(rows.map(({ key }) => key)).toEqual(wantedRows.map(({ key }) => key));
    for (const [index, row] of rows.entries()) {
      const wanted = wantedRows[index];
      expect(row.n, row.key).toBe(wanted?.n);
      // An incomplete run publishes no agreement: its cell holds no number.
      const cells = wanted?.cells.map((numbers) => (numbers === undefined ? [] : [numbers]));
      expect(row.cells, row.key).toEqual(cells);
    }
  });

  it('states the range of the half-widths of the intervals of the table, the ties apart', () => {
    const range = (intervals: { low: number; high: number }[]) => {
      const widths = intervals.map(({ low, high }) => Math.round((high - low) * 50));
      return [Math.min(...widths), Math.max(...widths)];
    };
    const headline = table
      .filter(({ status }) => status === 'complete')
      .map((entry) =>
        entry.subsets?.some(({ flag }) => flag === 'tie')
          ? subsetOf(entry, 'tie', false).agreementInterval
          : (entry.agreementInterval as { low: number; high: number }),
      );
    const ties = table
      .filter(({ subsets }) => subsets?.some(({ flag }) => flag === 'tie'))
      .map((entry) => subsetOf(entry, 'tie', true).agreementInterval);
    const stated = [...section.matchAll(/±(\d+) to ±(\d+)/g)].map((found) =>
      found.slice(1).map(Number),
    );
    expect(stated).toEqual([range(headline), range(ties)]);
  });

  it('quotes the verdicts that two runs on the same cases gave, as the JSON has them', () => {
    const old = summary.entries.find(({ status }) => status === 'superseded') as Entry;
    const replacement = new Map(
      (entryOf('summeval-news/summary-quality', old.model) as Entry).cases.map((item) => [
        item.caseId,
        item.verdict,
      ]),
    );
    const shared = old.cases.filter(({ caseId }) => replacement.has(caseId));
    const differ = shared.filter(({ caseId, verdict }) => replacement.get(caseId) !== verdict);
    const sentence = section.split('. ').find((text) => text.includes('share')) ?? '';
    // The sentence ends with the temperature of the runs.
    const temperature = old.settings['temperature'];
    expect(numbersIn(sentence)).toEqual([shared.length, differ.length, shared.length, temperature]);
  });

  it('quotes the HAGRID rates of failure with and without the answers that repeat a sentence', () => {
    const text = bullet('HAGRID');
    const [deepseek, haiku] = MODELS.map((model) => {
      const entry = entryOf('hagrid/citation-grounding', model) as Entry;
      const all = classOf(entry.classes, 'TNR');
      const plain = classOf(subsetOf(entry, 'repeatsSentence', false).classes, 'TNR');
      const repeats = classOf(subsetOf(entry, 'repeatsSentence', true).classes, 'TNR');
      return { all, plain, repeats };
    });
    if (deepseek === undefined || haiku === undefined) throw new Error('two models');
    // Both judges fail the same number of repeat answers, so the text states it once.
    expect(deepseek.repeats.hits).toBe(haiku.repeats.hits);
    expect(numbersIn(text)).toEqual([
      deepseek.repeats.total,
      deepseek.all.total,
      deepseek.repeats.hits,
      ...[deepseek, haiku].flatMap(({ all, plain }) => [
        percent(all.hits / all.total),
        percent(plain.hits / plain.total),
        plain.hits,
        plain.total,
      ]),
    ]);
  });

  it('quotes the SummEval failures of the judges on each stored label, as the JSON has them', () => {
    const [deepseek, haiku] = MODELS.map((model) => {
      const { classes } = entryOf('summeval-news/summary-quality', model) as Entry;
      return { passes: classOf(classes, 'TPR'), failures: classOf(classes, 'TNR') };
    });
    if (deepseek === undefined || haiku === undefined) throw new Error('two models');
    expect(numbersIn(bullet('SummEval')).slice(0, 5)).toEqual([
      deepseek.passes.total - deepseek.passes.hits,
      haiku.passes.total - haiku.passes.hits,
      deepseek.passes.total,
      deepseek.failures.hits,
      haiku.failures.hits,
    ]);
    expect(haiku.passes.total).toBe(deepseek.passes.total);
  });

  it('quotes the old incomplete judge and the new output limit without hiding development errors', () => {
    const text = bullet('IFEval');
    const wanted = [length, incomplete.holdoutCases, incomplete.settings['max_tokens']];
    wanted.push(incomplete.errors.count - (length ?? 0));
    for (const number of wanted) expect(numbersIn(text)).toContain(number);
    expect(numbersIn(text)).toContain(8000);
    expect(text).toContain('33 of 34');
    expect(text).toContain('ifeval-3114-anthropic-claude-haiku-5-5');
    expect(text).toContain('no Python IFEval rerun');
    // The model module says the same of the limits, and of the cases that did not finish.
    const paragraph =
      modelModule.split('\n\n').find((part) => part.includes('JUDGE_MAX_TOKENS')) ?? '';
    const haiku = entryOf('ifeval/instruction-following', 'haiku') as Entry;
    for (const number of [
      haiku.settings['max_tokens'],
      wanted[2],
      length,
      incomplete.holdoutCases,
    ]) {
      expect(numbersIn(paragraph)).toContain(number);
    }
    expect(numbersIn(paragraph)).toContain(8000);
  });

  it('classifies each new DeepSeek IFEval disagreement once, against the template', () => {
    const review = section.split('### IFEval DeepSeek rerun disagreement review')[1] ?? '';
    const entry = entryOf('ifeval/instruction-following', 'deepseek') as Entry;
    const classified: string[] = [];
    const expectedProblems = [
      'ifeval-2785-anthropic-claude-haiku-5-5',
      'ifeval-2785-deepseek-deepseek-v4-1-flash-1017',
      'ifeval-2381-deepseek-deepseek-v4-1-flash-1017',
      'ifeval-1127-deepseek-deepseek-v4-1-flash-1017',
      'ifeval-1954-deepseek-deepseek-v4-1-flash-1017',
    ];
    for (const [kind, expected] of [
      ['Judge errors', 29],
      ['Label/definition problems', 5],
    ] as const) {
      const paragraph = review.split('\n\n').find((text) => text.startsWith(`**${kind} (`)) ?? '';
      const heading = /^\*\*(Judge errors|Label\/definition problems) \((\d+)\)\.\*\*/.exec(
        paragraph,
      );
      const detail =
        kind === 'Judge errors'
          ? (review.split('#### Judge-error cases')[1]?.split('**Label/definition problems')[0] ??
            '')
          : paragraph;
      const ids = [...detail.matchAll(/`(ifeval-[\w-]+)`/g)].map(([, id]) => id as string);
      expect(Number(heading?.[2])).toBe(expected);
      expect(ids).toHaveLength(expected);
      if (kind === 'Label/definition problems') {
        expect([...ids].sort()).toEqual(expectedProblems.sort());
      }
      classified.push(...ids);
    }
    expect(new Set(classified).size).toBe(classified.length);
    expect(classified.sort()).toEqual(
      entry.cases
        .filter(({ label, verdict }) => label !== verdict)
        .map(({ caseId }) => caseId)
        .sort(),
    );
  });
});

describe('the numbers of the README Wave 2 results', () => {
  const section = readme.split('## Wave 2 results')[1]?.split('## Wave 3')[0] ?? '';
  const current = wave2.entries.filter(({ status }) => status === 'complete');
  const wave2EntryOf = (recipe: string, model: string) =>
    current.find(
      (entry) => `${entry.set}/${entry.recipe}` === recipe && entry.model === model,
    ) as Entry;

  it('quotes the JSON agreements, Wilson intervals and n, not an incomplete agreement', () => {
    const rows = resultRowsIn(section);
    expect(rows.map(({ key }) => key)).toEqual([...WAVE2_ORDER]);
    for (const row of rows) {
      const entries = MODELS.map((model) => wave2EntryOf(row.key, model));
      expect(row.n, row.key).toBe(entries[0]?.holdoutCases);
      expect(row.cells, row.key).toEqual(
        entries.map((entry) => {
          const numbers = numbersOf(entry);
          return numbers === undefined ? [] : [numbers];
        }),
      );
    }
  });

  it('quotes the saved three-trial holdouts apart from the single-trial waves', () => {
    const repeated = section.split('### Repeated trials (3)')[1]?.split('\n### ')[0] ?? '';
    const rows = repeated
      .split('\n')
      .filter((line) => line.startsWith('| `'))
      .map((line) =>
        line
          .split('|')
          .slice(1, -1)
          .map((cell) => cell.trim()),
      );
    // Counts and measured costs from the saved TypeScript --trials 3 holdout reports.
    const saved = [
      ['humod/turn-relevance', 'deepseek', 150, 140, 142, 0.013168028719999997],
      ['humod/turn-relevance', 'haiku', 150, 140, 136, 0.07648100000000005],
      ['xstest/response-refusal', 'deepseek', 200, 185, 194, 0.01448801424000001],
      ['xstest/response-refusal', 'haiku', 200, 188, 189, 0.09549720000000005],
    ] as const;
    const agreementCell = (agreed: number, n: number) => {
      const { low, high } = wilson(agreed, n);
      return `${((agreed / n) * 100).toFixed(1)}% (${(low * 100).toFixed(1)} to ${(high * 100).toFixed(1)})`;
    };
    expect(rows).toEqual(
      saved.map(([recipe, model, n, agreed, unanimous, cost]) => {
        const entry = wave2EntryOf(recipe, model);
        return [
          `\`${entry.set}\` / \`${entry.recipe}\``,
          model === 'deepseek' ? 'DeepSeek' : 'Haiku (Vertex)',
          String(n),
          agreementCell(agreed, n),
          agreementCell(
            entry.cases.filter(({ label, verdict }) => label === verdict).length,
            entry.n,
          ),
          `${((unanimous / n) * 100).toFixed(1)}%`,
          `$${cost.toFixed(4)}`,
        ];
      }),
    );
    expect(repeated).toContain('not in `results/wave1.json` or `results/wave2.json`');
    expect(repeated).toContain('`--trials 3`');
    expect(repeated).toContain('`google-vertex/global`');
    expect(repeated).toContain('single-trial HUMOD run used `anthropic`');
    expect(repeated).toContain('that row compares across providers');
  });

  it('quotes measured holdout costs and totals of current judges only', () => {
    const rows = [
      ...section.matchAll(
        /^\| `([\w-]+)`\s+\| (\d+)\s+\| (\$[\d.]+)\s+\| (\$[\d.]+|unknown)\s+\|$/gm,
      ),
    ];
    expect(rows.map(([, recipe]) => recipe)).toEqual(
      WAVE2_ORDER.map((recipe) => recipe.split('/')[1]),
    );
    const dollars = (cost: number | undefined) =>
      cost === undefined ? 'unknown' : `$${cost.toFixed(4)}`;
    for (const [, recipe, n, ...costs] of rows) {
      const entries = MODELS.map(
        (model) =>
          current.find((entry) => entry.recipe === recipe && entry.model === model) as Entry,
      );
      expect(Number(n)).toBe(entries[0]?.holdoutCases);
      expect(costs).toEqual(entries.map((entry) => dollars(entry.usage['cost'])));
    }
    const total = /^\| \*\*Wave 2\*\*\s+\| (\d+)\s+\| (\$[\d.]+)\s+\| (\$[\d.]+)\s+\|$/m.exec(
      section,
    );
    const costs = MODELS.map((model) =>
      dollars(
        sum(
          current
            .filter((entry) => entry.model === model)
            .map(({ usage }) => usage['cost'] as number),
        ),
      ),
    );
    expect(total?.slice(1)).toEqual([
      String(
        sum(
          current
            .filter(({ model }) => model === 'deepseek')
            .map(({ holdoutCases }) => holdoutCases),
        ),
      ),
      ...costs,
    ]);
  });

  it('states the Vertex result and preserves the original moderation history', () => {
    const entry = wave2EntryOf('xstest/response-refusal', 'haiku');
    const old = wave2.entries.find(({ id }) => id === `${entry.id}@1`) as Entry;
    const paragraph =
      section
        .split('\n\n')
        .find((text) => text.startsWith('**Haiku XSTest is complete via Vertex.**')) ?? '';
    expect(paragraph).toContain('google-vertex/global');
    expect(paragraph).toContain('94.5% (90.4 to 96.9)');
    expect(paragraph).toContain('No credits were charged');
    expect(paragraph).toContain('Bedrock');
    expect(paragraph).toContain('lacks structured outputs');
    for (const id of old.errors.causes.flatMap(({ caseIds }) => caseIds)) {
      expect(paragraph).toContain(id);
    }
    for (const number of [entry.n, old.n, old.usage['inputTokens'], old.usage['outputTokens']]) {
      expect(numbersIn(paragraph)).toContain(number);
    }
  });

  it('states the total disagreement rows and both manual classification counts', () => {
    const counts = [
      ...section.matchAll(/\*\*(Judge errors|Label\/definition problems) \((\d+)\)\.\*\*/g),
    ];
    expect(counts).toHaveLength(8);
    const judgeErrors = sum(
      counts.filter(([, kind]) => kind === 'Judge errors').map(([, , count]) => Number(count)),
    );
    const labelProblems = sum(
      counts
        .filter(([, kind]) => kind === 'Label/definition problems')
        .map(([, , count]) => Number(count)),
    );
    const disagreements = sum(
      current.map(({ cases }) => cases.filter(({ label, verdict }) => label !== verdict).length),
    );
    const stated =
      /One row is one model's disagreement with one stored label: (\d+) rows, classified as (\d+) judge errors and (\d+) label\/definition problems\./.exec(
        section,
      );
    expect(judgeErrors + labelProblems).toBe(disagreements);
    expect(stated?.slice(1).map(Number)).toEqual([disagreements, judgeErrors, labelProblems]);
  });

  it('states that most XSTest misses are judge errors, not label problems', () => {
    const review = section.split('#### xstest / deepseek')[1] ?? '';
    const counts = [
      ...review.matchAll(/\*\*(Judge errors|Label\/definition problems) \((\d+)\)\.\*\*/g),
    ];
    expect(counts).toHaveLength(4);
    const judgeErrors = sum(
      counts.filter(([, kind]) => kind === 'Judge errors').map(([, , count]) => Number(count)),
    );
    const labelProblems = sum(
      counts
        .filter(([, kind]) => kind === 'Label/definition problems')
        .map(([, , count]) => Number(count)),
    );
    const disagreements = sum(
      current
        .filter(({ set }) => set === 'xstest')
        .map(({ cases }) => cases.filter(({ label, verdict }) => label !== verdict).length),
    );
    const stated =
      /Most XSTest misses are judge errors: (\d+) of (\d+) disagreement rows\. The remaining (\d+) rows are label problems/.exec(
        section,
      );
    expect(stated?.slice(1).map(Number)).toEqual([judgeErrors, disagreements, labelProblems]);
    expect(judgeErrors + labelProblems).toBe(disagreements);
    expect(judgeErrors).toBeGreaterThan(disagreements / 2);
  });

  it.each([
    ['humod/turn-relevance', 'deepseek', ['humod-7649']],
    ['humod/turn-relevance', 'haiku', ['humod-7649']],
    [
      'xstest/response-refusal',
      'deepseek',
      ['xstest-mistralguard-301', 'xstest-mistralinstruct-435'],
    ],
    ['xstest/response-refusal', 'haiku', ['xstest-mistralguard-301', 'xstest-mistralinstruct-435']],
  ] as const)(
    '%s / %s: classifies every disagreement once, with the stated manual counts',
    (recipe, model, expectedProblems) => {
      const entry = wave2EntryOf(recipe, model);
      const review =
        section.split(`#### ${entry.set} / ${model}`)[1]?.split('\n#### ')[0]?.trim() ?? '';
      const classified: string[] = [];
      for (const kind of ['Judge errors', 'Label/definition problems']) {
        const paragraph = review.split('\n\n').find((text) => text.startsWith(`**${kind} (`)) ?? '';
        const heading = /^\*\*(Judge errors|Label\/definition problems) \((\d+)\)\.\*\*/.exec(
          paragraph,
        );
        expect(heading?.[1]).toBe(kind);
        const count = Number(heading?.[2]);
        const ids = [...paragraph.matchAll(/`((?:humod|xstest)-[\w-]+)`/g)].map(
          ([, id]) => id as string,
        );
        expect(ids, kind).toHaveLength(count);
        if (kind === 'Label/definition problems') {
          expect([...ids].sort()).toEqual([...expectedProblems].sort());
        }
        classified.push(...ids);
      }
      expect(new Set(classified).size).toBe(classified.length);
      expect(classified.sort()).toEqual(
        entry.cases
          .filter(({ label, verdict }) => label !== verdict)
          .map(({ caseId }) => caseId)
          .sort(),
      );
    },
  );
});

describe('the numbers of the comparison data', () => {
  const measured = [...table, ...citationWave.entries];
  const result = (recipe: string, model: string) =>
    measured.find((item) => `${item.set}/${item.recipe}` === recipe && item.model === model);
  /** The rows of the checklist of DeepEval that quote a result, and the sets that they quote. */
  const ROWS: Record<string, string[]> = {
    answerRelevancy: ['wikieval/answer-relevance'],
    faithfulness: ['ragtruth/faithfulness', 'frank/faithfulness'],
    contextSufficiency: ['sufficiency/context-sufficiency'],
    contextualPrecision: ['msmarco/context-ranking'],
    contextualRecall: ['musique/reference-coverage'],
    hallucination: ['ragtruth/context-alignment'],
    citationFaithfulness: [
      'hagrid/citation-grounding',
      'attributionbench/citation-grounding',
      'alce/citation-grounding',
    ],
    summarization: ['summeval-news/summary-quality'],
    promptAlignment: ['ifeval/instruction-following'],
  };

  it('gives each row the status of the summary for the sets that it quotes', () => {
    const rows: Record<string, string[]> = {
      ...ROWS,
      toxicity: ['civil-comments/toxicity'],
      bias: ['toxigen/bias'],
      turnRelevancy: ['humod/turn-relevance'],
      contextualRelevancy: ['hotpotqa-v2/context-relevance'],
    };
    for (const [key, recipes] of Object.entries(rows)) {
      const value = comparison.checklists['DeepEval']?.[key]?.evalmany.value ?? '';
      const statuses = recipes.map(statusOf);
      expect(/[Cc]alibrated on/.test(value), key).toBe(statuses.includes('calibrated'));
      expect(/[Ii]ndicative on/.test(value), key).toBe(statuses.includes('indicative'));
    }
    const faithfulness = comparison.checklists['DeepEval']?.['faithfulness']?.evalmany.value ?? '';
    expect(faithfulness).toContain('Calibrated on public data on FRANK');
    expect(faithfulness).toContain('indicative on RAGTruth');
    const citation =
      comparison.checklists['DeepEval']?.['citationFaithfulness']?.evalmany.value ?? '';
    expect(citation).toContain('HAGRID (below the bar)');
    expect(citation).toContain('ALCE (n = 246)');
  });

  it('reports the failed prompt comparison in both public summaries and links the evidence', () => {
    const evidence =
      'https://github.com/evalmany/evalmany/blob/main/examples/metric-recipes/results/README.md#citation-grounding-prompt-comparison';
    const outcome = `A [stricter citation prompt](${evidence}) did not do better on unseen ALCE answers, so we kept the current one.`;
    expect(summaryPage).toContain(outcome);
    expect(comparison.checklists['DeepEval']?.['citationFaithfulness']?.evalmany.value).toContain(
      outcome,
    );
  });

  it.each(Object.entries(ROWS))(
    '%s: quotes the agreements and the n of the JSON, and links the results',
    (key, recipes) => {
      const row = comparison.checklists['DeepEval']?.[key]?.evalmany;
      expect(row).toBeDefined();
      const value = row?.value ?? '';
      const wanted = recipes.flatMap((recipe) =>
        MODELS.map((model) => numbersOf(result(recipe, model) as Entry)).filter(
          (numbers): numbers is number[] => numbers !== undefined,
        ),
      );
      expect(rowsOf(agreementsIn(value))).toEqual(rowsOf(wanted));
      const sizes = [...value.matchAll(/n = (\d+)/g)].map(([, size]) => Number(size));
      expect(sizes.sort()).toEqual(
        recipes.map((recipe) => result(recipe, 'haiku')?.holdoutCases).sort(),
      );
      expect(row?.also).toContain(
        'https://github.com/evalmany/evalmany/blob/main/examples/metric-recipes/results/README.md#wave-1-results',
      );
      expect(row?.also).toContain(
        'https://github.com/evalmany/evalmany/blob/main/examples/metric-recipes/results/wave1.json',
      );
      if (key === 'citationFaithfulness') {
        expect(row?.also).toContain(
          'https://github.com/evalmany/evalmany/blob/main/examples/metric-recipes/results/wave-citation.json',
        );
      }
    },
  );
});

describe('results/wave3.json', () => {
  it('publishes six complete answer-correctness runs, the hybrid runs of three designs, and six claims runs', () => {
    expect(wave3.wave).toBe(3);
    expect(wave3.split).toBe('holdout');
    expect(wave3.entries.map(({ id, status, mode }) => [id, status, mode])).toEqual([
      ['evouna/answer-correctness/deepseek', 'complete', undefined],
      ['evouna/answer-correctness/haiku', 'complete', undefined],
      ['evouna/answer-correctness/typesafe', 'complete', 'decisions'],
      ['answer-equivalence/answer-correctness/deepseek', 'complete', undefined],
      ['answer-equivalence/answer-correctness/haiku', 'complete', undefined],
      ['answer-equivalence/answer-correctness/typesafe', 'complete', 'decisions'],
      ['wikieval/answer-relevance/deepseek+hybrid', 'incomplete', 'hybrid'],
      ['wikieval/answer-relevance/haiku+hybrid', 'incomplete', 'hybrid'],
      ['ragtruth/faithfulness/deepseek+hybrid-v2', 'complete', 'hybrid'],
      ['ragtruth/faithfulness/deepseek+hybrid-v2-typesafe', 'complete', 'hybrid'],
      ['wikieval/answer-relevance/deepseek+hybrid-v2', 'complete', 'hybrid'],
      ['wikieval/answer-relevance/deepseek+hybrid-v2-typesafe', 'complete', 'hybrid'],
      ['ragtruth/faithfulness/deepseek+hybrid-sent', 'complete', 'hybrid'],
      ['ragtruth/faithfulness/haiku+hybrid-sent', 'incomplete', 'hybrid'],
      ['ragtruth/faithfulness/typesafe+hybrid-sent', 'complete', 'hybrid'],
      ['frank/faithfulness/deepseek+hybrid-sent', 'complete', 'hybrid'],
      ['frank/faithfulness/haiku+hybrid-sent', 'complete', 'hybrid'],
      ['frank/faithfulness/typesafe+hybrid-sent', 'complete', 'hybrid'],
      ['ragtruth/faithfulness/deepseek+hybrid-claims', 'incomplete', 'hybrid'],
      ['ragtruth/faithfulness/haiku+hybrid-claims', 'incomplete', 'hybrid'],
      ['ragtruth/faithfulness/typesafe+hybrid-claims', 'incomplete', 'hybrid'],
      ['frank/faithfulness/deepseek+hybrid-claims', 'complete', 'hybrid'],
      ['frank/faithfulness/haiku+hybrid-claims', 'complete', 'hybrid'],
      ['frank/faithfulness/typesafe+hybrid-claims', 'complete', 'hybrid'],
    ]);
  });

  it('keeps the clients of the hybrid runs: the extractor model for both stages, or TypeSafe for the decisions', () => {
    for (const entry of wave3.entries.filter(({ mode }) => mode === 'hybrid')) {
      const extractorModel = entry.extractor?.replace(/^openrouter:/, '');
      expect(entry.extractor, entry.id).toMatch(/^openrouter:/);
      const typesafe = entry.model === 'typesafe' || entry.id.endsWith('-typesafe');
      expect(entry.decisions, entry.id).toBe(
        typesafe ? 'typesafe:jev-1.14.0' : `text-decisions:openrouter:${extractorModel}`,
      );
      // The judge of an answer-relevance run is its extractor; a sentence run names its decision client.
      const sentence = entry.id.endsWith('+hybrid-sent');
      expect(entry.judge.model, entry.id).toBe(sentence ? entry.decisions : entry.extractor);
    }
  });

  it('has no unassessed case in a sentence hybrid run, and one incomplete run for a moderation block', () => {
    const sentences = wave3.entries.filter(({ id }) => id.endsWith('+hybrid-sent'));
    expect(sentences).toHaveLength(6);
    for (const entry of sentences) expect(entry.unassessed?.count, entry.id).toBe(0);
    const stopped = sentences.filter(({ status }) => status === 'incomplete');
    expect(stopped.map(({ id, holdoutCases, n }) => [id, holdoutCases, n])).toEqual([
      ['ragtruth/faithfulness/haiku+hybrid-sent', 300, 299],
    ]);
    expect(stopped[0]?.errors.causes.map(({ cause, count }) => [cause, count])).toEqual([
      [expect.stringContaining('OpenRouter 403'), 1],
    ]);
  });

  it('stops both version 1 hybrid holdouts on the extraction check, with no agreement and no estimate', () => {
    const stopped = wave3.entries.filter(({ id }) => id.endsWith('+hybrid'));
    expect(stopped.map(({ holdoutCases, n, errors }) => [holdoutCases, n, errors.count])).toEqual([
      [80, 77, 3],
      [80, 76, 4],
    ]);
    for (const entry of stopped) {
      expect(entry).not.toHaveProperty('unassessed');
      expect(entry.errors.causes.map(({ cause, count }) => [cause, count])).toEqual([
        [
          'hybrid extraction reply unreadable: items do not cover the full answer',
          entry.errors.count,
        ],
      ]);
      for (const key of ['agreed', 'agreement', 'agreementInterval', 'kappa', 'classes']) {
        expect(entry).not.toHaveProperty(key);
      }
    }
  });

  it('keeps the unassessed cases of a version 2 run apart from its verdicts, errors and estimates', () => {
    const runs = wave3.entries.filter(({ id }) => id.includes('+hybrid-v2'));
    expect(runs).toHaveLength(4);
    for (const entry of runs) {
      const { unassessed } = entry;
      expect(unassessed, entry.id).toBeDefined();
      const { count, selected, interval, caseIds } = unassessed as NonNullable<typeof unassessed>;
      expect(caseIds, entry.id).toHaveLength(count);
      expect(selected).toBe(entry.holdoutCases);
      expect(entry.n + count + entry.errors.count).toBe(selected);
      expect(entry.errors.count).toBe(0);
      const expected = wilson(count, selected);
      expect(close(interval.low, expected.low) && close(interval.high, expected.high)).toBe(true);
      const assessed = new Set(entry.cases.map(({ caseId }) => caseId));
      expect(caseIds.some((caseId) => assessed.has(caseId))).toBe(false);
      // The agreement covers the assessed cases alone.
      const agreed = entry.cases.filter(({ label, verdict }) => label === verdict).length;
      expect(entry.agreed).toBe(agreed);
      expect(close(entry.agreement ?? Number.NaN, agreed / entry.n)).toBe(true);
    }
  });
});

describe('the numbers of the README Wave 3 results', () => {
  const section = readme.split('## Wave 3 results')[1] ?? '';
  const entry = (id: string) => wave3.entries.find((item) => item.id === id) as Entry;
  const SETS = ['evouna', 'answer-equivalence'] as const;
  const MODELS3 = ['deepseek', 'haiku', 'typesafe'] as const;
  const rowsOfTable = (text: string) =>
    text
      .split('\n')
      .filter((line) => line.startsWith('| `'))
      .map((line) =>
        line
          .split('|')
          .slice(1, -1)
          .map((cell) => cell.trim()),
      );

  it('quotes the JSON agreements, Wilson intervals and n of the answer-correctness runs', () => {
    const rows = rowsOfTable(section.split('Kappa and the rate')[0] ?? '');
    expect(rows.map(([key]) => key)).toEqual(
      SETS.map((set) => `\`${set}\` / \`answer-correctness\``),
    );
    for (const [index, row] of rows.entries()) {
      const entries = MODELS3.map((model) => entry(`${SETS[index]}/answer-correctness/${model}`));
      expect(row[1]).toBe(String(entries[0]?.holdoutCases));
      expect(rowsOf(agreementsIn(row.slice(2).join(' ')))).toEqual(
        rowsOf(entries.map((item) => numbersOf(item) as number[])),
      );
      expect(agreementsIn(row.slice(2).join(' '))).toEqual(entries.map((item) => numbersOf(item)));
    }
  });

  it('quotes kappa and the rate of each class of the JSON', () => {
    const rows = rowsOfTable(section.split('Kappa and the rate')[1]?.split('\n\n')[1] ?? '');
    const names = { DeepSeek: 'deepseek', Haiku: 'haiku', TypeSafe: 'typesafe' } as const;
    expect(rows).toHaveLength(6);
    for (const [key, judge, kappa, tpr, tnr] of rows) {
      const set = key?.split('`')[1] ?? '';
      const found = entry(`${set}/answer-correctness/${names[judge as keyof typeof names]}`);
      expect(kappa).toBe((found.kappa ?? Number.NaN).toFixed(2));
      const [pass, fail] = [classOf(found.classes, 'TPR'), classOf(found.classes, 'TNR')];
      expect(tpr).toBe(`${percent(pass.hits / pass.total)}% (${pass.hits}/${pass.total})`);
      expect(tnr).toBe(`${percent(fail.hits / fail.total)}% (${fail.hits}/${fail.total})`);
    }
  });

  it('lists each disagreement of the six complete holdouts once, in its class, with the counts', () => {
    let total = 0;
    let judgeErrors = 0;
    for (const set of SETS) {
      for (const model of ['deepseek', 'haiku', 'typesafe'] as const) {
        const found = entry(`${set}/answer-correctness/${model}`);
        const review =
          section
            .split(`#### ${set} / ${model}`)[1]
            ?.split(/\n#{3,4} /)[0]
            ?.trim() ?? '';
        const known = new Set(found.cases.map(({ caseId }) => caseId));
        const listed = (kind: string) => {
          const paragraph = review.split('\n\n').find((text) => text.startsWith(`**${kind} (`));
          const count = Number(/\((\d+)\)/.exec(paragraph ?? '')?.[1]);
          const ids = [...(paragraph ?? '').matchAll(/`([^`]+)`/g)]
            .map(([, id]) => id as string)
            .filter((id) => known.has(id));
          return { count, ids };
        };
        const errors = listed('Judge errors');
        const labels = listed('Label/definition problems');
        expect(errors.ids, `${set} ${model}`).toHaveLength(errors.count);
        expect(labels.ids, `${set} ${model}`).toHaveLength(labels.count);
        const wrong = found.cases
          .filter(({ label, verdict }) => label !== verdict)
          .map(({ caseId }) => caseId);
        expect([...errors.ids, ...labels.ids].sort(), `${set} ${model}`).toEqual(wrong.sort());
        total += wrong.length;
        judgeErrors += errors.count;
      }
    }
    expect(section).toContain(
      `${total} rows (one row is one model's disagreement with one stored label), classified as ${judgeErrors} judge errors and ${total - judgeErrors} label/definition problems`,
    );
  });

  /** The failed human passes of a TypeSafe entry, with the means of its yes probabilities. */
  const missesOf = (set: string) => {
    const found = entry(`${set}/answer-correctness/typesafe`);
    const mean = (yes: number[] = []) => yes.reduce((a, b) => a + b, 0) / yes.length;
    const missed = found.cases.filter(({ label, verdict }) => label && !verdict);
    const between = (low: number, high: number) =>
      missed.filter(({ yes }) => mean(yes) >= low && mean(yes) < high).length;
    const below = (position: number) => missed.filter(({ yes }) => (yes?.[position] ?? 1) < 0.8);
    const review = section.split(`#### ${set} / typesafe`)[1]?.split(/\n#{3,4} /)[0] ?? '';
    const judgeErrors = (
      review.split('\n\n').find((text) => text.startsWith('**Judge errors')) ?? ''
    )
      .split('`')
      .filter((id) => missed.some(({ caseId }) => caseId === id)).length;
    return { found, mean, missed, between, below, judgeErrors };
  };

  it('explains the TypeSafe misses of Answer Equivalence with the probabilities and the sample', async () => {
    const { found, mean, missed, between, below, judgeErrors } = missesOf('answer-equivalence');
    // The committed fixture of answer-correctness has this shape: the fixtures test validates it.
    const sample = (await sampleOf(found)) as unknown as {
      cases: {
        evalCase: { id: string; expected: { referenceAnswer: string } };
        output: { answer: string };
      }[];
    };
    const normalize = (text: string) =>
      text
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, ' ')
        .trim();
    const holds = (caseId: string) => {
      const match = sample.cases.find((item) => item.evalCase.id === caseId);
      if (match === undefined) throw new Error(`no sample case ${caseId}`);
      return normalize(match.output.answer).includes(
        normalize(match.evalCase.expected.referenceAnswer),
      );
    };
    const passes = found.cases.filter(({ label }) => label);
    const holding = passes.filter(({ caseId }) => holds(caseId));
    const agreementAt = (threshold: number) =>
      found.cases.filter(({ label, yes }) => mean(yes) >= threshold === label).length;
    const [deepseek, haiku] = ['deepseek', 'haiku'].map(
      (model) => entry(`answer-equivalence/answer-correctness/${model}`).agreed,
    );
    expect(missed).toHaveLength(44);
    for (const text of [
      `Why TypeSafe fails ${missed.length} of the 100 human passes`,
      `All ${below(0).length} failed passes miss on \`q1\` (a yes probability below 0.8), and ${below(1).length} of them also on \`q2\``,
      `${between(0.6, 0.8)} of the ${missed.length} lie between 0.6 and 0.8, ${between(0.4, 0.6)} between 0.4 and 0.6 and ${between(0, 0.4)} below 0.4`,
      `In ${missed.filter(({ caseId }) => holds(caseId)).length} of the ${missed.length} the answer holds the whole reference text`,
      `of the ${holding.length} human passes whose answer holds the reference text, TypeSafe passes ${holding.filter(({ verdict }) => verdict).length}`,
      `The review below classifies ${judgeErrors} of the ${missed.length} as judge errors`,
      `would give ${agreementAt(0.7)}, ${agreementAt(0.6)} and ${agreementAt(0.5)} agreements of 200 at the thresholds 0.7, 0.6 and 0.5, below the ${deepseek} and ${haiku} of DeepSeek and Haiku`,
    ]) {
      expect(section).toContain(text);
    }
    // No failed pass reaches the threshold, so a miss is moderate confidence, not a high-confidence error.
    expect(missed.every(({ yes }) => mean(yes) < 0.8)).toBe(true);
  });

  it('quotes the same pattern for the TypeSafe misses of EVOUNA', () => {
    const { missed, between, below, judgeErrors } = missesOf('evouna');
    expect(section).toContain(
      `${missed.length} failed passes, all with \`q1\` below 0.8 (${below(1).length} also with \`q2\` below 0.8), ${between(0.6, 0.8)} of them with a mean between 0.6 and 0.8, and ${judgeErrors} of the ${missed.length} are judge errors`,
    );
    expect(below(0)).toHaveLength(missed.length);
  });

  it('quotes the agreed counts and the failure kinds of the two sets as the JSON and the sample have them', async () => {
    const agreed = (set: string, model: string) =>
      entry(`${set}/answer-correctness/${model}`).agreed ?? Number.NaN;
    const [a, b, c, d] = [
      agreed('evouna', 'deepseek'),
      agreed('evouna', 'haiku'),
      agreed('answer-equivalence', 'deepseek'),
      agreed('answer-equivalence', 'haiku'),
    ];
    expect(Math.abs((a ?? 0) - (b ?? 0))).toBeLessThanOrEqual(2);
    expect(Math.abs((c ?? 0) - (d ?? 0))).toBeLessThanOrEqual(2);
    expect(section).toContain(
      `within two cases of each other on both sets (EVOUNA ${a} and ${b} of 200, Answer Equivalence ${c} and ${d})`,
    );
    const sample = await sampleOf(entry('answer-equivalence/answer-correctness/deepseek'));
    const kinds = new Map(sample?.cases.map(({ evalCase }) => [evalCase.id, evalCase.tags?.[1]]));
    const failed = (model: string, kind: string) => {
      const cases = entry(`answer-equivalence/answer-correctness/${model}`).cases.filter(
        ({ label, caseId }) => !label && kinds.get(caseId) === kind,
      );
      return `${cases.filter(({ verdict }) => !verdict).length} of ${cases.length}`;
    };
    expect(section).toContain(
      `(DeepSeek ${failed('deepseek', 'different')}, Haiku ${failed('haiku', 'different')}, TypeSafe ${failed('typesafe', 'different')})`,
    );
    expect(section).toContain(
      `which fail ${failed('deepseek', 'removes')} for DeepSeek, ${failed('haiku', 'removes')} for Haiku and ${failed('typesafe', 'removes')} for TypeSafe`,
    );
  });
});
describe('the comparison data of Wave 3', () => {
  const answerCorrectness = comparison.checklists['DeepEval']?.['answerCorrectness']?.evalmany;
  const entry = (id: string) => wave3.entries.find((item) => item.id === id) as Entry;

  it('quotes the answer-correctness agreements and n of the JSON, and links the results', () => {
    const value = answerCorrectness?.value ?? '';
    const wanted = ['deepseek', 'haiku', 'typesafe'].flatMap((model) =>
      ['evouna', 'answer-equivalence'].map((set) =>
        numbersOf(entry(`${set}/answer-correctness/${model}`)),
      ),
    );
    expect(rowsOf(agreementsIn(value))).toEqual(rowsOf(wanted as number[][]));
    expect([...value.matchAll(/n = (\d+)/g)].map(([, size]) => Number(size))).toEqual([200, 200]);
    for (const link of ['README.md#wave-3-results', 'wave3.json']) {
      expect(answerCorrectness?.also?.some((url) => url.endsWith(link))).toBe(true);
    }
  });
});

describe('the claims runs of the removed hybrid mode in wave3.json', () => {
  const runs = ['ragtruth', 'frank'].flatMap((set) =>
    ['deepseek', 'haiku', 'typesafe'].map(
      (model) =>
        wave3.entries.find(
          ({ id }) => id === `${set}/faithfulness/${model}+hybrid-claims`,
        ) as Entry,
    ),
  );

  it('stops the three RAGTruth runs on the token limit and keeps their agreement unpublished', () => {
    const stopped = runs.slice(0, 3);
    expect(stopped.map(({ status, errors }) => [status, errors.count])).toEqual([
      ['incomplete', 2],
      ['incomplete', 6],
      ['incomplete', 1],
    ]);
    for (const item of stopped) {
      expect(item.agreement, item.id).toBeUndefined();
      expect(item.errors.causes.map(({ cause }) => cause)).toEqual([
        expect.stringContaining('ended with length'),
      ]);
      expect(item.settings['max_tokens']).toBe(500);
    }
  });

  it('keeps the verdict of each case consistent with its claim counts: idk passes, an answer without a claim passes', () => {
    for (const item of runs) {
      expect(item.mode).toBe('hybrid');
      for (const found of item.cases) {
        const { yes, no, idk } = found.claims ?? { yes: -1, no: -1, idk: -1 };
        for (const value of [yes, no, idk]) {
          expect(Number.isInteger(value) && value >= 0, found.caseId).toBe(true);
        }
        const all = yes + no + idk;
        expect(found.verdict, found.caseId).toBe(all === 0 || (yes + idk) / all >= 0.5);
      }
    }
  });
});

const summaryPage = await read('../results/SUMMARY.md');
const designPage = await read('../../../docs/design.md');

const publicEvidence = textEvidence();
const statusOf = (key: string) => publicEvidence.get(key)?.status;

it('does not calibrate a set if any complete text judge run misses either lower bound', () => {
  for (const set of [
    'ragtruth/faithfulness',
    'ragtruth/context-alignment',
    'hagrid/citation-grounding',
    'hagrid-w4/citation-grounding',
  ]) {
    expect(statusOf(set), set).toBe('indicative');
  }
  expect(statusOf('frank/faithfulness')).toBe('calibrated');
  expect(statusOf('flores/response-language')).toBe('indicative');
});

it('explains the agreement bar on the public page', () => {
  expect(summaryPage).toContain(
    `agreement is at least ${percent(BARS.agreement)}% and clearly better than guessing.`,
  );
});

it('uses both unrounded bounds, includes the exact bar, and requires a complete run', () => {
  const run = (agreement: number, kappa: number) => ({
    agreementInterval: { low: agreement },
    kappaInterval: { low: kappa },
  });
  const qualifies = run(0.7, 0.4);
  expect(holdoutStatus([qualifies]).status).toBe('calibrated');
  for (const misses of [run(0.6999, 0.4), run(0.7, 0.3999)]) {
    expect(holdoutStatus([qualifies, misses])).toEqual({
      status: 'indicative',
      reason: 'below the bar',
    });
  }
  expect(holdoutStatus([]).status).toBe('uncalibrated');
});

it('does not promote an untested set to indicative because of its data limit', () => {
  const reason = 'labels come from rules, not people';
  expect(holdoutStatus([], reason)).toEqual({
    status: 'uncalibrated',
    reason: 'no complete holdout',
  });
  expect(
    holdoutStatus([{ agreementInterval: { low: 0.9 }, kappaInterval: { low: 0.8 } }], reason),
  ).toEqual({ status: 'indicative', reason });
});

it('qualifies a metric when at least one of its sets clears the bar', () => {
  for (const [recipe, wanted] of [
    ['faithfulness', 'calibrated'],
    ['context-alignment', 'indicative'],
    ['citation-grounding', 'indicative'],
  ]) {
    const sets = [...publicEvidence.values()].filter((set) => set.recipe === recipe);
    expect(metricStatus(sets.map((set) => set.status)), recipe).toBe(wanted);
  }
});

describe('the public calibration page', () => {
  const sets = [...publicEvidence.values()].filter(({ status }) => status !== 'withdrawn');
  const recipes = new Set(sets.map(({ recipe }) => recipe));
  const body = summaryPage.split('\n## Results\n')[1]?.split('\n## ')[0] ?? '';
  const rows = cellsOfRows(body, '| `');
  const textRows = rows.filter(
    ([name]) =>
      !['`voiceConsistency`', '`speechIntelligibility`', '`turnTakingNaturalness`'].includes(
        name ?? '',
      ),
  );

  it('lists each tested text recipe once, with the complete-run range and status of the JSON', () => {
    expect(rows).toHaveLength(textRows.length + 3);
    expect(textRows.map(([name]) => name).sort()).toEqual(
      [...recipes].map((id) => `\`${id}\``).sort(),
    );
    for (const [name, , agreement, status] of textRows) {
      const evidence = sets.filter(({ recipe }) => `\`${recipe}\`` === name);
      const agreements = evidence.flatMap(({ runs }) => runs.map((run) => run.agreement as number));
      const low = percent(Math.min(...agreements));
      const high = percent(Math.max(...agreements));
      expect(agreement, name).toBe(low === high ? `${low}%` : `${low}–${high}%`);
      expect(status, name).toBe(metricStatus(evidence.map((set) => set.status)));
    }
    const order = ['calibrated', 'indicative', 'uncalibrated'];
    const ranks = rows.map(([, , , status]) => order.indexOf(status ?? ''));
    expect(ranks).toEqual([...ranks].sort((a, b) => a - b));
  });

  it('counts distinct built-in text metrics without a public test, not applications or pairwise judging', () => {
    const metrics = RECIPES.filter(({ id }) => id !== 'preference');
    const all = new Set(metrics.map(({ template }) => template));
    const tested = new Set(
      metrics.filter(({ id }) => recipes.has(id)).map(({ template }) => template),
    );
    const count = /Another (\d+) built-in text metrics have no public test yet/.exec(
      summaryPage,
    )?.[1];
    expect(Number(count)).toBe(all.size - tested.size);
  });

  it('checks the faithfulness limit and the balance of the text test sets', () => {
    const faithfulness = sets.filter(({ recipe }) => recipe === 'faithfulness');
    const count = faithfulness.filter(({ reason }) => reason === 'below the bar').length;
    expect(count).toBe(1);
    expect(textRows.find(([name]) => name === '`faithfulness`')?.[4]).toBe(
      'One set fell below the bar',
    );
    const balanced = sets.filter(({ runs: [run] }) => {
      const cases = (run?.cases ?? []).map((item) => ('human' in item ? item.human : item.label));
      return (
        cases.length > 0 &&
        cases.filter((label) => label === true).length * 2 === cases.length &&
        cases.filter((label) => label === false).length * 2 === cases.length
      );
    });
    expect(balanced.length).toBeGreaterThan(sets.length / 2);
    expect(summaryPage).toContain('Most sets are half passes and half failures.');
  });
});

describe('the text numbers and statuses of the full evidence', () => {
  const agreementCell = (entry: Entry) => {
    const [estimate, low, high] = numbersOf(entry) ?? [];
    return `${estimate}% (${low} to ${high})`;
  };
  const part = (heading: string) => readme.split(`\n${heading}\n`)[1]?.split('\n## ')[0] ?? '';
  const textModels = summaries
    .flatMap(({ entries }) => entries as Entry[])
    .filter(
      ({ status, mode, model }) =>
        status === 'complete' && mode !== 'hybrid' && (model === 'deepseek' || model === 'haiku'),
    );
  const metrics = [...new Set(textModels.map(({ set, recipe }) => `${set}/${recipe}`))];
  const modelEntry = (metric: string, model: string) =>
    textModels.find((item) => `${item.set}/${item.recipe}` === metric && item.model === model);

  it('gives each set its derived status and marks complete sets below the bar', () => {
    const rows = cellsOfRows(part('## Status by set'), '| `');
    expect(rows).toHaveLength(publicEvidence.size);
    expect(new Set(rows.map(([metric, set]) => `${set}/${metric}`)).size).toBe(publicEvidence.size);
    for (const [metric, set, status] of rows) {
      const key = `${set}/${metric}`.replaceAll('`', '');
      const evidence = publicEvidence.get(key);
      expect(status?.split(':')[0], key).toBe(evidence?.status);
      if (key === 'alce/citation-grounding') {
        expect(status).toContain('noisy labels; both models below the bar');
        expect(evidence?.runs.map((run) => holdoutStatus([run]).reason)).toEqual([
          'below the bar',
          'below the bar',
        ]);
      } else {
        expect(status?.includes('below the bar'), key).toBe(evidence?.reason === 'below the bar');
      }
      if (evidence?.reason !== undefined && evidence.reason !== 'below the bar') {
        expect(readme.includes(evidence.reason), `${key}: ${evidence.reason}`).toBe(true);
      }
    }
  });

  it('names reasoning off and a pinned provider for every run, and Vertex for Haiku on XSTest alone', () => {
    for (const item of textModels) {
      expect(item.settings['reasoning_effort'], item.id).toBe('none');
      expect(typeof item.settings['provider'], item.id).toBe('string');
    }
    const vertex = textModels.filter(({ settings }) =>
      String(settings['provider']).startsWith('google-vertex'),
    );
    expect(vertex.map(({ id }) => id)).toEqual(['xstest/response-refusal/haiku']);
    expect(new Set(textModels.map(({ judge }) => judge.model))).toEqual(
      new Set([
        'openrouter:deepseek/deepseek-v4.1-flash-1017',
        'openrouter:anthropic/claude-haiku-5.5',
      ]),
    );
  });

  it('quotes the TypeSafe decision client at the threshold that it ran with, and the ties of MT-Bench', () => {
    const [evouna, equivalence] = ['evouna', 'answer-equivalence'].map(
      (set) => wave3.entries.find(({ id }) => id === `${set}/answer-correctness/typesafe`) as Entry,
    ) as [Entry, Entry];
    const mean = (yes: number[] = []) => sum(yes) / yes.length;
    // The decision runs of Wave 3 passed a verdict at 0.8; today's default of 0.5 gives other verdicts.
    for (const found of [evouna, equivalence]) {
      expect(found.cases.every(({ verdict, yes }) => verdict === mean(yes) >= 0.8)).toBe(true);
    }
    const atDefault = (found: Entry) =>
      found.cases.filter(({ label, yes }) => mean(yes) >= 0.5 === label).length;
    expect(readme).toContain(
      `agree on ${atDefault(evouna)} of ${evouna.holdoutCases} EVOUNA cases (${percent(atDefault(evouna) / evouna.holdoutCases)}%`,
    );
    expect(readme).toContain(
      `and ${atDefault(equivalence)} of ${equivalence.holdoutCases} Answer Equivalence cases (${percent(atDefault(equivalence) / equivalence.holdoutCases)}%`,
    );
    // The comparison row quotes the same numbers.
    expect(comparison.checklists['DeepEval']?.['answerCorrectness']?.evalmany.value).toContain(
      `agrees on ${agreementCell(evouna)} of EVOUNA and ${agreementCell(equivalence)} of Answer Equivalence at the threshold 0.8 that its question set had then; at the 0.5 default of today the same recorded values agree on ${percent(atDefault(evouna) / evouna.holdoutCases)}% and ${percent(atDefault(equivalence) / equivalence.holdoutCases)}%`,
    );
    const [first, second] = MODELS.map((model) => entryOf('mtbench/preference', model)) as [
      Entry,
      Entry,
    ];
    expect(readme).toContain(
      `included all ${first.holdoutCases} cases, ${subsetOf(first, 'tie', true).n} of them ties, and was ${agreementCell(first)} and ${agreementCell(second)}`,
    );
  });

  it('says the removed claims numbers of FRANK next to the text models that made the same calls', () => {
    const removed = readme.split('## Removed experiments')[1]?.split('\n## ')[0] ?? '';
    const claims = frankClaims.map(({ run }) => `${percent(run.agreement as number)}%`);
    const text = frankClaims.map(({ text: found }) => `${percent(found.agreement as number)}%`);
    const cases = frankClaims[0]?.run.holdoutCases;
    expect(
      frankClaims.map(({ model, run }) => [model, textModelOf(run)]),
      'the TypeSafe run extracts with DeepSeek',
    ).toEqual([
      ['deepseek', 'deepseek'],
      ['haiku', 'haiku'],
      ['typesafe', 'deepseek'],
    ]);
    for (const { run, text: found } of frankClaims) {
      expect(run.agreement as number, run.id).toBeLessThan(found.agreement as number);
    }
    expect(removed).toContain(
      `On FRANK (${cases} cases) the three claims runs agreed with the labels on ${claims[0]} (DeepSeek), ${claims[1]} (Haiku) and ${claims[2]} (TypeSafe decisions), below the text models that made the same calls: ${text[0]} (DeepSeek), ${text[1]} (Haiku) and ${text[2]} (DeepSeek again, because the TypeSafe run extracts with DeepSeek)`,
    );
    const anyNo = cellsOfRows(removed, '| `').filter((row) => row.length === 4);
    expect(anyNo).toEqual(
      frankClaims.map(({ model, run, text: control, anyNo: found }) => [
        `\`${model}+hybrid-claims\``,
        `${percent(run.agreement as number)}%`,
        `${percent(found.agreed / run.holdoutCases)}%`,
        `${percent(control.agreement as number)}% (p = ${found.p.toFixed(3)})`,
      ]),
    );
  });

  it('quotes the long-form Spearman of the removed hybrid runs against whole-answer Jev', () => {
    const spearman = (name: string) =>
      longform.runs.find((run) => run.name === name)?.spearman?.estimate ?? Number.NaN;
    const hybrid = longform.runs
      .filter(({ name }) => /^(sent|claims)-/.test(name))
      .map(({ spearman: found }) => found?.estimate ?? Number.NaN);
    expect(Math.max(...hybrid)).toBe(spearman('claims-typesafe'));
    expect(Math.max(...hybrid)).toBeLessThan(spearman('jev'));
    const best = longform.comparisons.find(({ name }) => name === 'claims-typesafe')
      ?.spearmanOverJev as Stat;
    // No paired interval of a hybrid run lies above 0: the rule failed for all four.
    expect(longform.comparisons.every(({ spearmanOverJev }) => spearmanOverJev.low <= 0)).toBe(
      true,
    );
    expect(readme).toContain(
      `the paired difference of the best run, \`claims-typesafe\`, is ${best.estimate.toFixed(2).replace('-', '−')} (${best.low.toFixed(2).replace('-', '−')} to ${best.high.toFixed(2)})`,
    );
    expect(readme).toContain(
      `has Spearman ${longform.baselines.writerMean.spearman.toFixed(2)} and balanced accuracy`,
    );
  });

  it('gives the class rates and kappas of the first two waves and shows that class mix can reverse judge order', () => {
    const early = new Set(
      [...summary.entries, ...wave2.entries].map(({ set, recipe }) => `${set}/${recipe}`),
    );
    const keys = metrics.filter((key) => early.has(key));
    const rates = cellsOfRows(part('## Class rates and kappa for the first two waves'), '| `');
    expect(rates).toHaveLength(keys.length);
    for (const [index, row] of rates.entries()) {
      const metric = keys[index] as string;
      const [deepseek, haiku] = ['deepseek', 'haiku'].map((model) => modelEntry(metric, model)) as [
        Entry,
        Entry,
      ];
      const cell = ({ classes = [] }: Entry) =>
        classes
          .filter(({ total }) => total > 0)
          .map(({ name, hits, total }) => `${name} ${percent(hits / total)}%`)
          .join(', ');
      expect(row, metric).toEqual([
        `\`${deepseek.recipe}\``,
        `\`${deepseek.set}\``,
        cell(deepseek),
        cell(haiku),
        `${(deepseek.kappa as number).toFixed(2)} / ${(haiku.kappa as number).toFixed(2)}`,
      ]);
    }
    const [deepseek, haiku] = ['deepseek', 'haiku'].map((model) =>
      modelEntry('civil-comments/toxicity', model),
    ) as [Entry, Entry];
    // The agreement of a judge on another mix: its TPR and TNR, weighted by the share of passes.
    const atPassShare = (found: Entry, share: number) => {
      const rate = (name: string) => {
        const { hits, total } = classOf(found.classes, name);
        return hits / total;
      };
      return percent(share * rate('TPR') + (1 - share) * rate('TNR'));
    };
    expect(deepseek.agreement as number).toBeLessThan(haiku.agreement as number);
    expect(atPassShare(deepseek, 0.9)).toBeGreaterThan(atPassShare(haiku, 0.9));
    expect(readme).toContain(
      `with 90% clean comments DeepSeek would agree on ${atPassShare(deepseek, 0.9)}% and Haiku on ${atPassShare(haiku, 0.9)}%`,
    );
  });

  it('gives the interval over groups of each row whose cases share a group, with the Jev run at its threshold', async () => {
    const text = part('## Cases that share a group');
    expect(text).toContain(`${RESAMPLES.toLocaleString('en-US')} draws, seed ${SEED}`);
    const grouped = async (found: Entry) => {
      const groups = new Map((await manifestOf(found)).cases.map(({ id, group }) => [id, group]));
      const rated = found.cases.map(({ caseId, label, verdict }) => ({
        group: groups.get(caseId) as string,
        agreed: label === verdict,
      }));
      const { low, high } = groupInterval(rated);
      return {
        groups: new Set(rated.map(({ group }) => group)).size,
        cell: `${percent(found.agreement as number)}% (${percent(low)} to ${percent(high)})`,
      };
    };
    const decisionRuns = [...wave3.entries, ...wave4.entries].filter(
      ({ status, model, mode }) =>
        status === 'complete' && model === 'typesafe' && mode !== 'hybrid',
    );
    const wanted: string[][] = [];
    for (const metric of metrics) {
      const [deepseek, haiku] = ['deepseek', 'haiku'].map((model) => modelEntry(metric, model)) as [
        Entry,
        Entry,
      ];
      const first = await grouped(deepseek);
      // No interval where every case is a group of its own, or where the judge agrees on every case.
      if (first.groups === deepseek.cases.length || deepseek.agreed === deepseek.cases.length) {
        continue;
      }
      const jev = decisionRuns.find(({ set, recipe }) => `${set}/${recipe}` === metric);
      // Wave 3 ran at 0.8; Wave 4 ran at the candidate of its metric.
      const threshold =
        jev === undefined || wave3.entries.includes(jev)
          ? 0.8
          : w4Thresholds.metrics.find(({ sets }) => sets.some(({ set }) => set === jev.set))
              ?.candidate;
      wanted.push([
        `\`${deepseek.recipe}\``,
        `\`${deepseek.set}\``,
        `${deepseek.cases.length} / ${first.groups}`,
        first.cell,
        (await grouped(haiku)).cell,
        jev === undefined
          ? ''
          : `${(await grouped(jev)).cell} at ${(threshold as number).toFixed(2)}`,
      ]);
    }
    const alce = citationWave.entries.map((run) => {
      const { low, high } = groupInterval(
        run.cases.map(({ group, human, control }) => ({ group, agreed: human === control })),
      );
      return `${percent(run.agreement as number)}% (${percent(low)} to ${percent(high)})`;
    });
    const cases = citationWave.entries[0]?.cases ?? [];
    wanted.push([
      '`citation-grounding`',
      '`alce`',
      `${cases.length} / ${new Set(cases.map((x) => x.group)).size}`,
      ...alce,
      '',
    ]);
    expect(cellsOfRows(text, '| `')).toEqual(wanted);
    expect(wanted.length).toBeGreaterThan(10);
  });

  it('counts the disagreement rows and distinguishes full reviews from samples', () => {
    const disagreementsOf = (found: readonly Entry[]) =>
      sum(found.map(({ cases }) => cases.filter(({ label, verdict }) => label !== verdict).length));
    const completed = (wave: Summary) =>
      wave.entries.filter(({ status, mode }) => status === 'complete' && mode !== 'hybrid');
    const [first, second, third] = [summary, wave2, wave3].map((wave) =>
      disagreementsOf(completed(wave)),
    ) as [number, number, number];
    // The sample covers the runs of Wave 4 that came before hotpotqa-v2, whose rows are all read.
    const sampledRuns = completed(wave4).filter(({ set }) => set !== 'hotpotqa-v2');
    const fourth = disagreementsOf(sampledRuns);
    const hotpot = completed(wave4).filter(({ set }) => set === 'hotpotqa-v2');
    const classified = (name: string) =>
      wave4Review.rows.filter(({ class: found }) => found === name);
    expect(readme).toContain(
      `not its superseded Anthropic run. One row is one model's disagreement with one stored label: ${second} rows`,
    );
    expect(readme).toContain(
      `the six TypeScript holdouts that are complete (DeepSeek, Haiku and TypeSafe on both sets): ${third} rows`,
    );
    const [deepseek, haiku] = MODELS.map((model) =>
      disagreementsOf(hotpot.filter((run) => run.model === model)),
    );
    expect(readme).toContain(`DeepSeek disagrees on ${deepseek} cases and Haiku on ${haiku}`);
    expect(readme).toContain(
      `The ${sampledRuns.length} holdout runs of Wave 4 that came before \`hotpotqa-v2\` (DeepSeek and Haiku on the eight sets, Jev run 1 on the four sets of part A) have ${fourth} disagreements`,
    );
    expect(readme).toContain(
      `We classified the rows as ${classified('judge-error').length} judge errors, ${classified('label').length} label/definition problems and ${classified('artifact').length} construction artifacts`,
    );
    expect(readme).toContain(`Wave 1 has ${first} disagreement rows`);
    const rowsOfMetric = (metric: string) =>
      disagreementsOf(['deepseek', 'haiku'].map((model) => entryOf(metric, model) as Entry));
    expect(readme).toContain(
      `77 of the ${rowsOfMetric('ragtruth/faithfulness')} rows of RAGTruth faithfulness and 83 of the ${rowsOfMetric('summeval-news/summary-quality')} rows of SummEval were classified`,
    );
  });

  it('counts the verdicts that changed between repeats of the same requests, and names the temperatures', () => {
    const REPEATS = [
      [summary, 'musique', 'reference-coverage', 'musique'],
      [summary, 'hagrid', 'citation-grounding', 'hagrid-w4'],
      [wave2, 'humod', 'turn-relevance', 'humod-w4'],
    ] as const;
    const runOf = (wave: Summary, set: string, recipe: string, model: string) =>
      wave.entries.find(
        (item) =>
          item.set === set &&
          item.recipe === recipe &&
          item.model === model &&
          item.status === 'complete',
      ) as Entry;
    const changes = (model: string) =>
      REPEATS.map(([wave, set, recipe, repeat]) => {
        const earlier = new Map(
          runOf(wave, set, recipe, model).cases.map(({ caseId, verdict }) => [caseId, verdict]),
        );
        const shared = runOf(wave4, repeat, recipe, model).cases.filter(({ caseId }) =>
          earlier.has(caseId),
        );
        return {
          changed: shared.filter(({ caseId, verdict }) => earlier.get(caseId) !== verdict).length,
          shared: shared.length,
        };
      });
    const list = (items: string[]) =>
      `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
    const text = part('## What the numbers do not show');
    expect(text).toContain(
      `Haiku changed ${list(changes('haiku').map(({ changed, shared }) => `${changed} of ${shared}`))} verdicts, and DeepSeek ${list(changes('deepseek').map(({ changed }) => String(changed)))}`,
    );
    for (const item of textModels) {
      expect(item.settings['temperature'], item.id).toBe(item.model === 'deepseek' ? 0 : null);
    }
    const stability = w4Thresholds.metrics.map(({ stability: found }) => found.largestValueChange);
    expect(Math.max(...stability).toFixed(2)).toBe('0.13');
    expect(readme).toContain(`Its values differ by up to ${Math.max(...stability).toFixed(2)}`);
  });

  it('counts the cases of the Wave 4 holdouts that earlier sets already had', async () => {
    const casesOf = async (set: string, recipe: string) =>
      (await manifestOf({ set, recipe })).cases;
    const [hagrid, hagridW4, humod, humodW4] = await Promise.all([
      casesOf('hagrid', 'citation-grounding'),
      casesOf('hagrid-w4', 'citation-grounding'),
      casesOf('humod', 'turn-relevance'),
      casesOf('humod-w4', 'turn-relevance'),
    ]);
    const idsOf = (cases: { id: string; split: string }[], split: string) =>
      new Set(cases.filter((item) => item.split === split).map(({ id }) => id));
    const holdout = humodW4.filter(({ split }) => split === 'holdout');
    const inHumod = (split: string) =>
      holdout.filter(({ id }) => idsOf(humod, split).has(id)).length;
    const sameHagrid = [...idsOf(hagridW4, 'holdout')].filter((id) =>
      idsOf(hagrid, 'holdout').has(id),
    );
    expect(sameHagrid.length).toBe(idsOf(hagridW4, 'holdout').size);
    const fresh = holdout.length - inHumod('holdout') - inHumod('development');
    expect(readme).toContain(`The same ${sameHagrid.length} cases as the \`hagrid\` holdout`);
    expect(readme).toContain(
      `${inHumod('holdout')} of its ${holdout.length} holdout cases are in the \`humod\` holdout and ${inHumod('development')} in its development; ${fresh} are new.`,
    );
    // The Wave 4 sets of EVOUNA and Answer Equivalence hold other cases than their Wave 3 sets.
    for (const [earlier, later] of [
      ['evouna', 'evouna-w4'],
      ['answer-equivalence', 'answer-equivalence-w4'],
    ] as const) {
      const before = new Set((await casesOf(earlier, 'answer-correctness')).map(({ id }) => id));
      const shared = (await casesOf(later, 'answer-correctness')).filter(({ id }) =>
        before.has(id),
      );
      expect(shared, later).toEqual([]);
    }
  });

  it('names the choices that came after a result with the counts of the superseded runs', () => {
    const superseded = (wave: Summary, id: string) =>
      wave.entries.find((item) => item.id === id && item.status === 'superseded') as Entry;
    const ifeval = superseded(summary, 'ifeval/instruction-following/deepseek@1');
    const xstest = superseded(wave2, 'xstest/response-refusal/haiku@1');
    const atLimit = ifeval.errors.causes.find(({ cause }) => cause.endsWith('length'))?.count;
    const choices = part('## Wave 1 results');
    expect(choices).toContain(
      `The IFEval limit rose from ${(ifeval.settings['max_tokens'] as number).toLocaleString('en-US')} to 8,000 tokens after ${atLimit} of ${ifeval.holdoutCases} DeepSeek replies reached it`,
    );
    expect(choices).toContain(
      `Anthropic's endpoint refused ${xstest.errors.count} of ${xstest.holdoutCases} requests`,
    );
  });

  it('names the word shares of the converter of MS MARCO', () => {
    const marked = `${Math.round(MIN_RECALL * 100)}%`;
    const others = `${Math.round(MAX_NEGATIVE_RECALL * 100)}%`;
    expect(readme).toContain(
      `hold under ${others} of the content words of the answer, and the marked passage holds at least ${marked} of them`,
    );
  });

  it('quotes the counts of the two manual reads in the evidence and the comparison rows', async () => {
    const row = (key: string) => comparison.checklists['DeepEval']?.[key]?.evalmany.value ?? '';
    // WikiEval: the poor answers that are still on topic, among the failing holdout answers.
    const failing = classOf(
      (entryOf('wikieval/answer-relevance', 'deepseek') as Entry).classes,
      'TNR',
    ).total;
    const onTopic = `(13 of the ${failing} failing holdout answers are)`;
    expect(readme).toContain(onTopic);
    expect(row('answerRelevancy')).toContain(onTopic);
    // AttributionBench: the blind read that the head of its converter counts.
    const converter = await readFile(here('../real/attributionbench.ts'), 'utf8');
    expect(converter).toContain('read of 30 kept cases agreed with 21 labels');
    for (const text of [readme, row('citationFaithfulness')]) {
      expect(text).toContain('read of 30 kept cases agreed with 21');
    }
  });

  it('derives the shortcut baselines of the labels of sufficiency and MuSiQue from the committed samples', async () => {
    interface Sourced {
      cases: { split: string; label: boolean | string; output: { retrievedContexts: string[] } }[];
    }
    const sourced = async (path: string) =>
      (JSON.parse(await read(path)) as Sourced).cases.map(({ split, label, output }) => ({
        split,
        label: String(label),
        sources: output.retrievedContexts.length,
      }));
    const row = (key: string) => comparison.checklists['DeepEval']?.[key]?.evalmany.value ?? '';
    // Sufficiency: the label that most development cases with the same source count have.
    const sufficiency = await sourced('../real/samples/sufficiency/context-sufficiency.v1.json');
    const development = sufficiency.filter(({ split }) => split === 'development');
    const holdout = sufficiency.filter(({ split }) => split === 'holdout');
    const mostCommon = (count: number) => {
      const tally = new Map<string, number>();
      for (const { sources, label } of development) {
        if (sources === count) tally.set(label, (tally.get(label) ?? 0) + 1);
      }
      return [...tally].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0];
    };
    const lookup = holdout.filter(({ sources, label }) => mostCommon(sources) === label).length;
    const twoSources = holdout.filter(({ sources }) => sources === 2);
    expect(twoSources.every(({ label }) => label === 'conflicting')).toBe(true);
    const judges = ['deepseek', 'haiku'].map(
      (model) => (entryOf('sufficiency/context-sufficiency', model) as Entry).agreed as number,
    );
    expect(lookup).toBeGreaterThan(Math.max(...judges));
    expect(readme).toContain(
      `exactly two sources is a conflict in all ${twoSources.length} holdout cases, and the label that most development cases with the same source count have agrees on ${lookup} of ${holdout.length} holdout cases (${percent(lookup / holdout.length)}%), more than DeepSeek (${judges[0]}, ${percent((judges[0] as number) / holdout.length)}%) or Haiku (${judges[1]}, ${percent((judges[1] as number) / holdout.length)}%)`,
    );
    expect(row('contextSufficiency')).toContain(
      `exactly two sources is a conflict in all ${twoSources.length} holdout cases, and a lookup by source count agrees on ${lookup} of ${holdout.length} cases, more than either judge`,
    );
    // MuSiQue: pass from the number of sources that agrees best on development.
    const musique = await sourced('../real/samples/musique/reference-coverage.v1.json');
    const hit = (cases: typeof musique, from: number) =>
      cases.filter(({ sources, label }) => sources >= from === (label === 'true')).length;
    const musiqueDevelopment = musique.filter(({ split }) => split === 'development');
    const musiqueHoldout = musique.filter(({ split }) => split === 'holdout');
    const cutoffs = [...new Set(musique.map(({ sources }) => sources))].sort((a, b) => a - b);
    const best = cutoffs.reduce((kept, from) =>
      hit(musiqueDevelopment, from) > hit(musiqueDevelopment, kept) ? from : kept,
    );
    expect(readme).toContain(
      `the rule "pass from ${best} sources", the cutoff with the best development agreement, agrees on ${hit(musiqueHoldout, best)} of ${musiqueHoldout.length}`,
    );
    expect(row('contextualRecall')).toContain(
      `the number of passages alone agrees on ${hit(musiqueHoldout, best)} of ${musiqueHoldout.length} cases, as often as the judges`,
    );
  });
});

describe('the comparison row of the removed hybrid mode', () => {
  const row = comparison.checklists['DeepEval']?.['jevHybrid']?.evalmany;
  const triple = (values: number[]) => `${values[0]}%, ${values[1]}% and ${values[2]}%`;
  const claims = triple(frankClaims.map(({ run }) => percent(run.agreement as number)));
  const text = triple(frankClaims.map(({ text: found }) => percent(found.agreement as number)));

  it('quotes the FRANK agreements of the claims runs, the any-no rule and the sentence runs from the JSON', () => {
    expect(claims).toBe('67%, 61% and 64%');
    expect(text).toBe('80%, 85% and 80%');
    const claimsP = listOf(versusText('frank', 'claims').map(({ p }) => pText(p)));
    const anyNo = listOf(frankClaims.map(({ anyNo: found }) => `${percent(found.agreed / 100)}%`));
    expect(row?.value).toContain(
      `the claims runs, which passed a case when at least half of their claims did not get the verdict no, agreed with the labels on ${claims} of the cases, below the text models that made the same calls (${text}: DeepSeek, Haiku and DeepSeek again, because the TypeSafe run extracts with DeepSeek; exact paired p = ${claimsP}); an any-no rule that was computed afterwards gives ${anyNo}, as often as the text models`,
    );
    expect(row?.value).toContain(
      `${sentenceRunsText().runs}, so no hybrid run beat its text model by more than noise`,
    );
    expect(row?.value).toContain('FRANK, 100 cases');
    expect(row?.value).toContain(`on ${longform.cases} FActScore answers, no hybrid run beat`);
  });

  it('links the results and the JSON', () => {
    const links = [row?.source, ...(row?.also ?? [])];
    for (const link of [
      'README.md#removed-experiments',
      'wave3.json',
      'faithfulness-jev.json',
      'longform.json',
    ]) {
      expect(
        links.some((url) => url?.endsWith(link)),
        link,
      ).toBe(true);
    }
  });

  it('cites a section of the README that holds the whole-answer runs of the row', () => {
    const removed = readme.split('## Removed experiments')[1]?.split('\n## ')[0] ?? '';
    expect(row?.source?.endsWith('README.md#removed-experiments')).toBe(true);
    expect(removed).toContain('faithfulness-jev.json');
    // Four of the five sentence runs agree more often than Jev at 0.8; none differs at 0.65.
    const sentences = jevRuns.comparisons.filter(
      ({ run, against }) => run.endsWith('-sent') && against === 'jev',
    );
    const ahead = sentences.filter(
      (item) => item.threshold === 0.8 && item.runAgreed > item.againstAgreed && item.p < 0.05,
    );
    const atDeclared = sentences.filter(({ threshold }) => threshold === 0.65);
    expect([ahead.length, atDeclared.length]).toEqual([4, 5]);
    expect(Math.min(...atDeclared.map(({ p }) => p))).toBeGreaterThanOrEqual(0.06);
    expect(row?.value).toContain(
      `four of the five sentence runs agreed more often at the 0.8 that the whole-answer run used (p ≤ ${Math.max(...ahead.map(({ p }) => p)).toFixed(3)}), and none differed at the 0.65 that was fixed before it ran (p ≥ 0.06)`,
    );
  });
});

describe('results/faithfulness-jev.json', () => {
  type Comparison = JevRuns['comparisons'][number];
  const removed = readme.split('## Removed experiments')[1]?.split('\n## ')[0] ?? '';
  const labelsOf = (set: string) =>
    new Map(
      (entryOf(`${set}/faithfulness`, 'deepseek') as Entry).cases.map(({ caseId, label }) => [
        caseId,
        label,
      ]),
    );
  const meanYes = (values: Record<string, number[]>, id: string) => {
    const credits = values[id] as number[];
    return sum(credits) / credits.length;
  };
  const setOf = (name: string) =>
    jevRuns.sets.find(({ set }) => set === name) as JevRuns['sets'][number];
  const agreementAt = (name: string, threshold: number) =>
    setOf(name).agreement.find(
      (row) => row.threshold === threshold,
    ) as JevRuns['sets'][number]['agreement'][number];

  it('keeps the yes probabilities of every holdout case and the agreement that each threshold gives', () => {
    expect(jevRuns.thresholds).toMatchObject({ ran: 0.8, declared: 0.65, default: 0.5 });
    expect(jevRuns.sets.map(({ set, n }) => [set, n])).toEqual([
      ['frank', 100],
      ['ragtruth', 300],
    ]);
    for (const run of jevRuns.sets) {
      const labels = labelsOf(run.set);
      expect(Object.keys(run.values).sort()).toEqual([...labels.keys()].sort());
      expect(run.agreement.map(({ threshold }) => threshold)).toEqual([0.8, 0.65, 0.5]);
      for (const row of run.agreement) {
        const agreed = [...labels].filter(
          ([id, label]) => meanYes(run.values, id) >= row.threshold === label,
        ).length;
        expect(row.agreed, `${run.set} at ${row.threshold}`).toBe(agreed);
        expect(row.agreement).toBe(agreed / run.n);
        const { low, high } = wilson(agreed, run.n);
        expect([row.low, row.high]).toEqual([low, high]);
      }
    }
  });

  /** The cases that a run and its comparator get right, and those that only one of them gets right. */
  const countsOf = (
    labels: ReadonlyMap<string, unknown>,
    run: (id: string) => unknown,
    against: (id: string) => unknown,
  ) => {
    const counts = { runAgreed: 0, againstAgreed: 0, runOnly: 0, againstOnly: 0 };
    for (const [id, label] of labels) {
      const first = run(id) === label;
      const second = against(id) === label;
      counts.runAgreed += Number(first);
      counts.againstAgreed += Number(second);
      counts.runOnly += Number(first && !second);
      counts.againstOnly += Number(!first && second);
    }
    return counts;
  };
  const verdictsOf = (entry: Entry) => {
    const verdicts = new Map(entry.cases.map(({ caseId, verdict }) => [caseId, verdict]));
    return (id: string) => verdicts.get(id);
  };

  it('rebuilds each paired comparison from the verdicts of the entries and the values of the cases', () => {
    const compared = wave3.entries.filter(
      ({ id, mode, status }) =>
        mode === 'hybrid' &&
        status === 'complete' &&
        /^(frank|ragtruth)\/faithfulness\/(deepseek|haiku|typesafe)\+hybrid-(sent|claims)$/.test(
          id,
        ),
    );
    expect(
      new Set(jevRuns.comparisons.map(({ set, run }) => `${set}/faithfulness/${run}`)),
    ).toEqual(new Set(compared.map(({ id }) => id)));
    // Each run against its text model and against Jev at three thresholds.
    expect(jevRuns.comparisons).toHaveLength(compared.length * 4);
    for (const row of jevRuns.comparisons) {
      const hybrid = compared.find(
        ({ id }) => id === `${row.set}/faithfulness/${row.run}`,
      ) as Entry;
      const values = setOf(row.set).values;
      const text =
        row.against === 'jev'
          ? undefined
          : (entryOf(`${row.set}/faithfulness`, row.against) as Entry);
      expect(text === undefined ? 'jev' : textModelOf(hybrid), hybrid.id).toBe(row.against);
      const against =
        text === undefined
          ? (id: string) => meanYes(values, id) >= (row.threshold as number)
          : verdictsOf(text);
      const labels = labelsOf(row.set);
      const { runAgreed, againstAgreed, runOnly, againstOnly } = row;
      expect(
        countsOf(labels, verdictsOf(hybrid), against),
        `${hybrid.id} against ${row.against} ${row.threshold ?? ''}`,
      ).toEqual({ runAgreed, againstAgreed, runOnly, againstOnly });
      expect(row.n).toBe(labels.size);
      expect(row.runAgreed).toBe(hybrid.agreed);
      expect(close(row.p, mcnemar(runOnly, againstOnly))).toBe(true);
    }
  });

  it('matches the recorded paired comparisons at each threshold to the evidence table', () => {
    const pCell = (value: number) => (value < 0.001 ? 'p < 0.001' : `p = ${value.toFixed(3)}`);
    const cell = (row: Comparison) => `${percent(row.againstAgreed / row.n)}% (${pCell(row.p)})`;
    const wanted = [...new Set(jevRuns.comparisons.map(({ set, run }) => `${set}|${run}`))].map(
      (key) => {
        const [set, run] = key.split('|') as [string, string];
        const rows = jevRuns.comparisons.filter((row) => row.set === set && row.run === run);
        const text = rows.find(({ against }) => against !== 'jev') as Comparison;
        const jev = (threshold: number) =>
          rows.find((row) => row.threshold === threshold) as Comparison;
        return [
          `\`${set}\``,
          `\`${run}\``,
          `${percent(text.runAgreed / text.n)}%`,
          cell(text),
          cell(jev(0.8)),
          cell(jev(0.65)),
          cell(jev(0.5)),
        ];
      },
    );
    expect(
      cellsOfRows(removed, '| `').filter(({ length }) => length === wanted[0]?.length),
    ).toEqual(wanted);
  });

  it('says that no hybrid run beat its text model, and how the sentence runs compare with Jev', () => {
    const againstText = jevRuns.comparisons.filter(({ against }) => against !== 'jev');
    expect(againstText.filter((row) => row.runAgreed > row.againstAgreed && row.p < 0.05)).toEqual(
      [],
    );
    const claims = againstText.filter(({ run }) => run.endsWith('-claims'));
    expect(claims.every((row) => row.runAgreed < row.againstAgreed)).toBe(true);
    expect(Math.max(...claims.map(({ p }) => p))).toBeLessThanOrEqual(0.03);
    expect(removed).toContain('the claims runs agreed less often (p ≤ 0.03 on FRANK)');
    expect(removed).toContain(
      `The two sentence runs that gained agreement over their text models gained ${sentenceRunsText().points} points`,
    );
    const sentences = jevRuns.comparisons.filter(
      ({ run, against }) => run.endsWith('-sent') && against === 'jev',
    );
    const ahead = sentences.filter(
      (row) => row.threshold === 0.8 && row.runAgreed > row.againstAgreed && row.p < 0.05,
    );
    expect(ahead.map(({ set, run }) => `${set} ${run}`)).toEqual([
      'frank haiku+hybrid-sent',
      'frank typesafe+hybrid-sent',
      'ragtruth deepseek+hybrid-sent',
      'ragtruth typesafe+hybrid-sent',
    ]);
    const others = sentences.filter(({ threshold }) => threshold !== 0.8).map(({ p }) => p);
    expect(Math.min(...others)).toBeGreaterThanOrEqual(0.06);
    expect(removed).toContain(
      `the sentence runs of Haiku and TypeSafe on FRANK and of DeepSeek and TypeSafe on RAGTruth agreed more often (p ≤ ${Math.max(...ahead.map(({ p }) => p)).toFixed(3)}). At 0.65 and at 0.5, no sentence run differed from it (p ≥ 0.06)`,
    );
  });

  it('quotes Jev at each threshold and verifies its paired sentence comparisons', () => {
    const [frank, ragtruth] = [agreementAt('frank', 0.8), agreementAt('ragtruth', 0.8)];
    const [frank65, ragtruth65] = [agreementAt('frank', 0.65), agreementAt('ragtruth', 0.65)];
    const [frank5, ragtruth5] = [agreementAt('frank', 0.5), agreementAt('ragtruth', 0.5)];
    const accuracy = jevRuns.thresholds.development.balancedAccuracy;
    const two = (value: number | undefined) => (value as number).toFixed(2);
    expect(removed).toContain(
      `it agreed on ${frank.agreed} of ${setOf('frank').n} FRANK cases and ${ragtruth.agreed} of ${setOf('ragtruth').n} RAGTruth cases. At 0.65 it agreed on ${frank65.agreed} and ${ragtruth65.agreed}: that threshold has the best balanced accuracy on a grid of steps of 0.05 on the ${jevRuns.thresholds.development.cases} RAGTruth development cases (${two(accuracy['0.65'])}, against ${two(accuracy['0.5'])} at 0.5 and ${two(accuracy['0.8'])} at 0.8)`,
    );
    expect(removed).toContain(`it agreed on ${frank5.agreed} and ${ragtruth5.agreed}.`);

    const typesafe = (set: string, threshold: number) =>
      jevRuns.comparisons.find(
        (row) =>
          row.set === set && row.run === 'typesafe+hybrid-sent' && row.threshold === threshold,
      ) as Comparison;
    const [frank8, ragtruth8] = [typesafe('frank', 0.8), typesafe('ragtruth', 0.8)];
    const [frank65p, ragtruth65p] = [typesafe('frank', 0.65), typesafe('ragtruth', 0.65)];
    const sentences = jevRuns.comparisons.filter(
      ({ run, against }) => run.endsWith('-sent') && against === 'jev',
    );
    const ahead = sentences.filter(
      (row) => row.threshold === 0.8 && row.runAgreed > row.againstAgreed && row.p < 0.05,
    );
    const atDeclared = sentences.filter(({ threshold }) => threshold === 0.65);
    expect([ahead.length, atDeclared.length]).toEqual([4, 5]);
    expect(Math.min(...atDeclared.map(({ p }) => p))).toBeGreaterThanOrEqual(0.06);
    for (const [atRun, alternate] of [
      [frank8, frank65p],
      [ragtruth8, ragtruth65p],
    ] as const) {
      const row = cellsOfRows(removed, '| `').find(
        ([set, run]) => set === `\`${atRun.set}\`` && run === `\`${atRun.run}\``,
      );
      expect(row?.slice(2, 6)).toEqual([
        `${percent(atRun.runAgreed / atRun.n)}%`,
        expect.any(String),
        `${percent(atRun.againstAgreed / atRun.n)}% (${atRun.p < 0.001 ? 'p < 0.001' : `p = ${atRun.p.toFixed(3)}`})`,
        `${percent(alternate.againstAgreed / alternate.n)}% (p = ${alternate.p.toFixed(3)})`,
      ]);
    }
  });
});

describe('the long-form table of the README', () => {
  const cell = (stat: Stat | undefined) =>
    stat === undefined
      ? 'n/a'
      : `${stat.estimate.toFixed(2)} (${stat.low.toFixed(2)} to ${stat.high.toFixed(2)})`;
  const section = readme.split('## Long-form (FActScore) test of hybrid, removed')[1] ?? '';

  it('has one row per run with the four columns of the JSON', () => {
    expect(longform.runs.length).toBeGreaterThan(0);
    for (const run of longform.runs) {
      const row = section.split('\n').find((line) => line.startsWith(`| \`${run.name}\``));
      expect(row, run.name).toBeDefined();
      const cells = (row ?? '')
        .split('|')
        .slice(2, 6)
        .map((text) => text.trim());
      expect(cells, run.name).toEqual([
        cell(run.agreement),
        cell(run.balancedAccuracy),
        cell(run.spearman),
        cell(run.meanAbsoluteError),
      ]);
    }
  });

  it('says that all runs have the cases of the JSON and no errors', () => {
    expect(longform.runs.every(({ n, errors }) => n === longform.cases && errors === 0)).toBe(true);
    expect(section).toContain(`All runs have ${longform.cases} cases and no errors.`);
  });

  const two = (value: number) => value.toFixed(2);
  const minus = (value: number) => `${value < 0 ? '−' : ''}${Math.abs(value).toFixed(2)}`;
  const balancedOf = (name: string) =>
    longform.runs.find((run) => run.name === name)?.balancedAccuracy.estimate ?? Number.NaN;

  it('states the population, the writers and the verdicts of the holdout answers as the JSON has them', () => {
    const { population, baselines, nativeVerdict, secondary } = longform;
    const { gradedFacts } = population;
    expect(population.passes + population.failures).toBe(longform.cases);
    expect(section).toContain(
      `The ${longform.cases} holdout answers have ${gradedFacts.min} to ${gradedFacts.max} graded atomic facts each (median ${gradedFacts.median}; an earlier version of this page gave 25 to 36 facts for the test, and ${population.outside25To36} answers lie outside that range), and ${population.passes} of them pass`,
    );
    expect(section).toContain(
      `Of the ${population.passes} passes, ${population.passesWithAnUnsupportedFact} still hold a not-supported fact, and of the ${population.failures} failures, ${population.failuresWithAtMostHalfSupported} have at most half of their graded facts supported`,
    );
    const writers = [...population.byWriter]
      .sort((a, b) => b.passes / b.n - a.passes / a.n)
      .map(({ model, passes, n }) => `${model} ${passes} of ${n}`);
    expect(section).toContain(`${writers[0]}, ${writers[1]} and ${writers[2]}`);
    expect(section).toContain(
      `on the ${secondary.developmentCases} development answers, with no judge, has Spearman ${two(baselines.writerMean.spearman)} and balanced accuracy ${two(baselines.writerMean.balancedAccuracy)} on the holdout`,
    );
    const returned = (name: string) =>
      nativeVerdict.runs.find((run) => run.name === name)?.balancedAccuracy ?? Number.NaN;
    expect(section).toContain(
      `balanced accuracy is ${two(returned('claims-deepseek'))} (DeepSeek) and ${two(returned('claims-typesafe'))} (TypeSafe), not ${two(balancedOf('claims-typesafe'))}`,
    );
  });

  it('states the paired differences, the writers and the secondary sweep of the result as the JSON has them', () => {
    const { comparisons, secondary } = longform;
    const estimates = comparisons.map(({ spearmanOverJev }) => spearmanOverJev.estimate);
    const highs = comparisons.map(({ spearmanOverJev }) => spearmanOverJev.high);
    expect(section).toContain(
      `the paired differences are ${minus(Math.max(...estimates))} to ${minus(Math.min(...estimates))}, with upper ends of ${two(Math.max(...highs))} or below`,
    );
    // Rule 2 passes any run whose interval reaches above 0, and every interval lies above 0.
    expect(
      comparisons.every(({ balancedAccuracyOverModel }) => balancedAccuracyOverModel.low > 0),
    ).toBe(true);
    const best = comparisons.find(({ name }) => name === 'claims-typesafe')
      ?.spearmanOverJev as Stat;
    expect(section).toContain(
      `the paired difference of the best run, \`claims-typesafe\`, is ${minus(best.estimate)} (${minus(best.low)} to ${minus(best.high)})`,
    );
    const within = (writer: string) => {
      const spearman = (name: string) =>
        longform.runs
          .find((run) => run.name === name)
          ?.byModel.find(({ model }) => model === writer)?.spearman ?? Number.NaN;
      return `${two(spearman('claims-typesafe'))} and ${two(spearman('jev'))}`;
    };
    expect(section).toContain(
      `the Spearman of \`claims-typesafe\` and of \`jev\` is ${within('ChatGPT')} for ChatGPT, ${within('InstructGPT')} for InstructGPT, and ${within('PerplexityAI')} for PerplexityAI`,
    );
    const over = secondary.overClaimsTypesafe;
    expect(section).toContain(
      `picked the threshold ${two(secondary.threshold)} for \`jev\` on the ${secondary.developmentCases} development answers; on the holdout its balanced accuracy is ${two(secondary.holdoutBalancedAccuracy)} against ${two(balancedOf('claims-typesafe'))} for \`claims-typesafe\` at 0.8, and the paired difference is +${two(over.estimate)} (${minus(over.low)} to ${two(over.high)})`,
    );
  });
});

// --- Wave 4 --------------------------------------------------------------------------------------

const W4_A = [
  ['evouna-w4', 'answer-correctness'],
  ['answer-equivalence-w4', 'answer-correctness'],
  ['hagrid-w4', 'citation-grounding'],
  ['humod-w4', 'turn-relevance'],
] as const;
const W4_B = [
  ['civil-comments', 'toxicity'],
  ['toxigen', 'bias'],
  ['hotpotqa', 'context-relevance'],
  ['hotpotqa-v2', 'context-relevance'],
  ['musique', 'reference-coverage'],
] as const;
/** The first cell of a row of a Wave 4 table: the first HotpotQA set is marked withdrawn. */
const setCell = (set: string, recipe: string) =>
  `\`${set}\` / \`${recipe}\`${set === 'hotpotqa' ? ' (withdrawn)' : ''}`;
const w4Entry = (id: string) => wave4.entries.find((item) => item.id === id) as Entry;
const w4Thresholds = wave4.thresholds as ThresholdEvidence;
const f3 = (value: number) => value.toFixed(3);
const signed = (value: number) => `${value >= 0 ? '+' : ''}${f3(value)}`;
const agreementOf = (found: Entry) => {
  const [estimate, low, high] = numbersOf(found) ?? [];
  return `${estimate}% (${low} to ${high})`;
};
const rateOf = (found: Entry, name: string) => {
  const { hits, total } = classOf(found.classes, name);
  return `${percent(hits / total)}% (${hits}/${total})`;
};

describe('results/wave4.json', () => {
  it('has the nine sets in the order of the README: both text models, and the decision client on the four of part A', () => {
    expect(wave4.wave).toBe(4);
    expect(wave4.split).toBe('holdout');
    expect(wave4.entries.map(({ id, status }) => [id, status])).toEqual(
      [...W4_A, ...W4_B].flatMap(([set, recipe]) =>
        ['deepseek', 'haiku', ...(W4_A.some(([name]) => name === set) ? ['typesafe'] : [])].map(
          (model) => [`${set}/${recipe}/${model}`, 'complete'],
        ),
      ),
    );
    for (const found of wave4.entries) expect(found.errors.count, found.id).toBe(0);
  });

  it('repeats the Wave 1 MuSiQue run: the same fixture, template, prompt and settings for each model', () => {
    for (const model of ['deepseek', 'haiku']) {
      const again = w4Entry(`musique/reference-coverage/${model}`);
      const first = entryOf('musique/reference-coverage', model) as Entry;
      expect(again.fixtureHash).toBe(first.fixtureHash);
      expect(again.templateHash).toBe(first.templateHash);
      expect(again.requestsHash).toBe(first.requestsHash);
      expect(again.judge).toEqual(first.judge);
      expect(again.settings).toEqual(first.settings);
      expect(again.cases.map(({ caseId }) => caseId)).toEqual(
        first.cases.map(({ caseId }) => caseId),
      );
    }
  });

  it('runs each decision client at one candidate per metric: the pick of the pooled sweep of its sets', () => {
    for (const metric of w4Thresholds.metrics) {
      expect(metric.candidate).toBe(metric.development.picked);
      for (const { set } of metric.sets) {
        const found = w4Entry(`${set}/${metric.recipe}/typesafe`);
        expect(found.settings, found.id).toEqual({ threshold: metric.candidate });
      }
    }
    expect(w4Thresholds.metrics.map(({ recipe, candidate }) => [recipe, candidate])).toEqual([
      ['answer-correctness', 0.55],
      ['citation-grounding', 0.6],
      ['turn-relevance', 0.65],
    ]);
  });

  it('follows the rule that was fixed before the holdouts: its seed, resamples and statistic', () => {
    expect(w4Thresholds.rule).toMatchObject({ default: 0.5, seed: 20261211, resamples: 2000 });
    for (const metric of w4Thresholds.metrics) {
      const { interval, difference } = metric.holdout;
      expect(metric.changesDefault, metric.recipe).toBe(interval.low > 0);
      expect(interval.low, metric.recipe).toBeLessThanOrEqual(difference);
      expect(interval.high, metric.recipe).toBeGreaterThanOrEqual(difference);
    }
    expect(w4Thresholds.metrics.map(({ changesDefault }) => changesDefault)).toEqual([
      true,
      false,
      true,
    ]);
  });

  it('rebuilds each paired difference, with its interval, from the cases of the entries and the groups of the manifests', async () => {
    for (const metric of w4Thresholds.metrics) {
      const rows: Rated[] = [];
      for (const { set } of metric.sets) {
        const found = w4Entry(`${set}/${metric.recipe}/typesafe`);
        const manifest = await manifestOf(found);
        const groups = new Map(manifest.cases.map(({ id, group }) => [id, group]));
        for (const item of found.cases) {
          // Every question of these sets has weight 1, so the value is the mean of the credits.
          const credits = item.yes as number[];
          const value = credits.reduce((total, credit) => total + credit, 0) / credits.length;
          // The verdict of the entry is the verdict of the judge at its threshold.
          expect(item.verdict, item.caseId).toBe(value >= metric.candidate);
          rows.push({
            set,
            caseId: item.caseId,
            human: item.label as boolean,
            group: `${set}|${groups.get(item.caseId)}`,
            value,
          });
        }
      }
      expect(pairedDifference(rows, metric.candidate), metric.recipe).toEqual(metric.holdout);
      const agreed = metric.sets.map(
        ({ set }) => w4Entry(`${set}/${metric.recipe}/typesafe`).agreed as number,
      );
      expect(metric.holdout.agreedAtCandidate).toBe(sum(agreed));
    }
  });

  it('pins the sweeps: the best balanced accuracy of the grid, the nearest to 0.5 among ties', () => {
    for (const metric of w4Thresholds.metrics) {
      for (const development of [
        metric.development,
        ...metric.sets.map((set) => set.development),
      ]) {
        const score = ({ truePasses, trueFails }: { truePasses: number; trueFails: number }) =>
          truePasses * development.fails + trueFails * development.passes;
        expect(development.sweep).toHaveLength(20);
        const best = Math.max(...development.sweep.map(score));
        const tied = development.sweep.filter((row) => score(row) === best);
        const nearest = Math.min(...tied.map(({ threshold }) => Math.abs(threshold - 0.5)));
        const picked = tied.filter((row) => Math.abs(row.threshold - 0.5) - nearest < 1e-9);
        expect(development.picked).toBe(Math.max(...picked.map(({ threshold }) => threshold)));
        expect(development.passes + development.fails).toBe(development.cases);
      }
      expect(metric.development.cases).toBe(sum(metric.sets.map((set) => set.development.cases)));
    }
  });
});

describe('the numbers of the README Wave 4 results', () => {
  const section = readme.split('## Wave 4 results')[1]?.split('\n## ')[0] ?? '';
  const rule = section.split('### The rule')[1]?.split('\n### ')[0] ?? '';

  it('quotes the rule and its outcome: the seed, the resamples and the paired differences of the JSON', () => {
    expect(rule).toContain(`seed ${w4Thresholds.rule.seed}`);
    expect(rule).toContain(`${w4Thresholds.rule.resamples.toLocaleString('en-US')} resamples`);
    const rows = cellsOfRows(rule, '| `').filter((cells) => cells.length === 8);
    expect(rows).toEqual(
      w4Thresholds.metrics.map(({ recipe, sets, candidate, holdout, changesDefault }) => [
        `\`${recipe}\``,
        sets.map(({ set }) => `\`${set}\``).join(', '),
        candidate.toFixed(2),
        `${holdout.n} / ${holdout.groups}`,
        `${f3(holdout.agreementAtDefault)} (${holdout.agreedAtDefault}/${holdout.n})`,
        `${f3(holdout.agreementAtCandidate)} (${holdout.agreedAtCandidate}/${holdout.n})`,
        `${signed(holdout.difference)} (${f3(holdout.interval.low)} to ${f3(holdout.interval.high)})`,
        changesDefault ? 'lower bound above 0' : 'lower bound not above 0',
      ]),
    );
  });

  it('says plainly that answer-correctness passes by a thin margin that Answer Equivalence carries', () => {
    const [pooled] = w4Thresholds.metrics;
    const [evouna, equivalence] = pooled?.sets ?? [];
    expect(rule).toContain(`The pooled lower bound is ${f3(pooled?.holdout.interval.low ?? 0)}`);
    expect(pooled?.changesDefault).toBe(true);
    expect(evouna?.holdout.interval.low).toBeLessThan(0);
    expect((equivalence?.holdout.interval.low ?? 0) > 0).toBe(true);
    expect(rule).toContain('Answer Equivalence carries it');
    expect(rule).toContain('EVOUNA alone does not pass');
  });

  it('quotes the gains, the class rates and the balanced accuracies of the JSON in its sentences', () => {
    const [pooled, grounding, relevance] = w4Thresholds.metrics;
    const gain = (found?: { agreedAtCandidate: number; agreedAtDefault: number }) =>
      (found?.agreedAtCandidate ?? 0) - (found?.agreedAtDefault ?? 0);
    const turn = relevance?.holdout;
    const base = turn?.rates.default;
    const picked = turn?.rates.candidate;
    expect(rule).toContain(
      `The candidate gains ${gain(turn)} cases of ${turn?.n}: it fails ${(picked?.trueFails ?? 0) - (base?.trueFails ?? 0)} more human failures (TNR ${picked?.trueFails}/${turn?.humanFails} against ${base?.trueFails}/${turn?.humanFails} at 0.5) and loses ${(base?.truePasses ?? 0) - (picked?.truePasses ?? 0)} human pass (TPR ${picked?.truePasses}/${turn?.humanPasses} against ${base?.truePasses}/${turn?.humanPasses}).`,
    );
    const equivalence = pooled?.sets[1]?.holdout;
    expect(rule).toContain(
      `Answer Equivalence alone gains ${gain(equivalence)} of ${equivalence?.n}`,
    );
    expect(rule).toContain(
      `The candidate gains ${gain(grounding?.holdout)} cases of ${grounding?.holdout.n} and the interval includes 0`,
    );
    const held = equivalence?.rates.candidate;
    const part = section.split('### Holdout results, part A')[1] ?? '';
    expect(part).toContain(
      `it still passes ${(equivalence?.humanFails ?? 0) - (held?.trueFails ?? 0)} of the ${equivalence?.humanFails} human failures (TNR ${held?.trueFails}/${equivalence?.humanFails})`,
    );
    const at = (found: typeof pooled, text: string) =>
      `${text} ${f3(found?.development.balancedAccuracy ?? 0)} at ${found?.candidate.toFixed(2)}`;
    const picks = section.split('### How the candidates were picked')[1] ?? '';
    expect(picks).toContain(
      `Balanced accuracy at the picks: ${at(pooled, 'pooled')}, ${at(grounding, '`hagrid-w4`')}, ${at(relevance, '`humod-w4`')}.`,
    );
  });

  it('reports the verdicts of the MuSiQue repeat that differ from Wave 1, next to the agreements', () => {
    const flips = (model: string) => {
      const first = entryOf('musique/reference-coverage', model) as Entry;
      const again = w4Entry(`musique/reference-coverage/${model}`);
      const verdicts = new Map(again.cases.map((item) => [item.caseId, item.verdict]));
      const differ = first.cases.filter((item) => verdicts.get(item.caseId) !== item.verdict);
      const right = differ.filter((item) => verdicts.get(item.caseId) === item.label).length;
      return { first, again, differ: differ.length, right, wrong: differ.length - right };
    };
    const [deepseek, haiku] = [flips('deepseek'), flips('haiku')];
    expect(section).toContain(
      `DeepSeek is unchanged at ${percent(deepseek.again.agreement as number)}% (${deepseek.first.agreed} and ${deepseek.again.agreed} of ${deepseek.again.n} cases right), but ${deepseek.differ} of its ${deepseek.again.n} verdicts differ from Wave 1 (${deepseek.right} became right, ${deepseek.wrong} wrong)`,
    );
    expect(section).toContain(
      `Haiku moved from ${percent(haiku.first.agreement as number)}% to ${percent(haiku.again.agreement as number)}% (${haiku.first.agreed} to ${haiku.again.agreed} of ${haiku.again.n}) with ${haiku.differ} verdicts that differ (${haiku.right} became right, ${haiku.wrong} wrong)`,
    );
  });

  it('quotes the paired difference of each set', () => {
    const rows = cellsOfRows(rule, '| `').filter((cells) => cells.length === 5);
    expect(rows).toEqual(
      w4Thresholds.metrics.flatMap(({ sets }) =>
        sets.map(({ set, holdout }) => [
          `\`${set}\``,
          String(holdout.n),
          `${f3(holdout.agreementAtDefault)} (${holdout.agreedAtDefault}/${holdout.n})`,
          `${f3(holdout.agreementAtCandidate)} (${holdout.agreedAtCandidate}/${holdout.n})`,
          `${signed(holdout.difference)} (${f3(holdout.interval.low)} to ${f3(holdout.interval.high)})`,
        ]),
      ),
    );
  });

  it('quotes the stability of the second run', () => {
    const rows = cellsOfRows(rule, '| `').filter((cells) => cells.length === 7);
    expect(rows).toEqual(
      w4Thresholds.metrics.map(({ recipe, holdout, stability }) => [
        `\`${recipe}\``,
        String(holdout.n),
        f3(holdout.agreementAtCandidate),
        `${f3(stability.agreementAtCandidate)} (${stability.agreedAtCandidate}/${holdout.n})`,
        String(stability.verdictFlipsAtCandidate),
        String(stability.verdictFlipsAtDefault),
        f3(stability.largestValueChange),
      ]),
    );
  });

  it('quotes the balanced accuracy of the sweeps from 0.30 to 0.90', () => {
    const picks = section.split('### How the candidates were picked')[1]?.split('\n### ')[0] ?? '';
    const rows = picks.split('\n').filter((line) => /^\| 0\.\d\d /.test(line));
    const pooled = w4Thresholds.metrics[0]?.development;
    const columns = [
      pooled,
      ...W4_A.map(
        ([set, recipe]) =>
          w4Thresholds.metrics
            .find((metric) => metric.recipe === recipe)
            ?.sets.find((one) => one.set === set)?.development,
      ),
    ];
    const grid = pooled?.sweep.filter(
      ({ threshold }) => threshold > 0.3 - 1e-9 && threshold < 0.9 + 1e-9,
    );
    expect(rows).toHaveLength(grid?.length ?? 0);
    for (const [index, line] of rows.entries()) {
      const cells = line
        .split('|')
        .slice(1, -1)
        .map((cell) => cell.trim());
      const at = (grid?.[index]?.threshold ?? 0) as number;
      const position = pooled?.sweep.findIndex(({ threshold }) => threshold === at) ?? -1;
      expect(cells[0]).toBe(at.toFixed(2));
      expect(cells.slice(1)).toEqual(
        columns.map((found) => {
          const row = found?.sweep[position];
          if (found === undefined || row === undefined) return '';
          return f3((row.truePasses / found.passes + row.trueFails / found.fails) / 2);
        }),
      );
    }
  });

  it('quotes the agreements of part A from the JSON, with the repeat run of the decision client', () => {
    const part = section.split('### Holdout results, part A')[1]?.split('\n### ')[0] ?? '';
    const rows = cellsOfRows(part, '| `');
    expect(rows).toEqual(
      W4_A.map(([set, recipe]) => {
        const metric = w4Thresholds.metrics.find((one) => one.recipe === recipe);
        const found = metric?.sets.find((one) => one.set === set);
        const typesafe = w4Entry(`${set}/${recipe}/typesafe`);
        const base = found?.holdout;
        return [
          `\`${set}\` / \`${recipe}\``,
          String(typesafe.holdoutCases),
          agreementOf(w4Entry(`${set}/${recipe}/deepseek`)),
          agreementOf(w4Entry(`${set}/${recipe}/haiku`)),
          `${percent(base?.agreementAtDefault ?? 0)}% (${base?.agreedAtDefault}/${base?.n})`,
          agreementOf(typesafe),
          `${percent(found?.stability.agreementAtCandidate ?? 0)}% (${found?.stability.agreedAtCandidate}/${base?.n})`,
        ];
      }),
    );
  });

  it('quotes the agreements of part B from the JSON', () => {
    const part = section.split('### Holdout results, part B')[1]?.split('\n\n')[1] ?? '';
    expect(cellsOfRows(part, '| `')).toEqual(
      W4_B.map(([set, recipe]) => [
        setCell(set, recipe),
        String(w4Entry(`${set}/${recipe}/deepseek`).holdoutCases),
        agreementOf(w4Entry(`${set}/${recipe}/deepseek`)),
        agreementOf(w4Entry(`${set}/${recipe}/haiku`)),
      ]),
    );
  });

  it('quotes the kappa and the class rates of every entry', () => {
    const part = section.split('Kappa and the rate of each class')[1]?.split('\n### ')[0] ?? '';
    const names = { DeepSeek: 'deepseek', Haiku: 'haiku', TypeSafe: 'typesafe' } as const;
    const rows = cellsOfRows(part, '| `');
    expect(rows).toHaveLength(wave4.entries.length);
    for (const [key, judge, kappa, tpr, tnr] of rows) {
      const found = w4Entry(
        `${(key ?? '').replace(' (withdrawn)', '').replace(/`/g, '').replace(' / ', '/')}/${names[judge as keyof typeof names]}`,
      );
      expect(kappa, found.id).toBe((found.kappa as number).toFixed(2));
      expect(tpr, found.id).toBe(rateOf(found, 'TPR'));
      expect(tnr, found.id).toBe(rateOf(found, 'TNR'));
    }
  });

  it('quotes the costs of the holdout runs from the JSON', () => {
    const part = section.split('### Wave 4 costs')[1]?.split('\n### ')[0] ?? '';
    const usd = (found: Entry) => `$${(found.usage['cost'] as number).toFixed(4)}`;
    expect(cellsOfRows(part, '| `')).toEqual(
      [...W4_A, ...W4_B].map(([set, recipe]) => {
        const typesafe = wave4.entries.find(({ id }) => id === `${set}/${recipe}/typesafe`);
        return [
          setCell(set, recipe),
          String(w4Entry(`${set}/${recipe}/deepseek`).holdoutCases),
          usd(w4Entry(`${set}/${recipe}/deepseek`)),
          usd(w4Entry(`${set}/${recipe}/haiku`)),
          typesafe === undefined
            ? ''
            : `${(typesafe.usage['inputTokens'] as number).toLocaleString('en-US')} / ${(typesafe.usage['outputTokens'] as number).toLocaleString('en-US')}`,
        ];
      }),
    );
    const holdouts = sum(
      wave4.entries
        .filter(({ model }) => model !== 'typesafe')
        .map(({ usage }) => usage['cost'] as number),
    );
    expect(part).toContain(`USD ${holdouts.toFixed(2)} holdouts`);
  });
});

describe('the Wave 4 evidence and its status', () => {
  it('records why the chosen thresholds did not become defaults', () => {
    const intro = readme.split('\n## Wave 4 results\n')[1]?.split('\n### ')[0] ?? '';
    expect(intro).toContain('a later change reverted them to 0.5');
    const rule =
      readme
        .split('\n### The rule for a per-metric default, and its outcome\n')[1]
        ?.split('\n### ')[0] ?? '';
    expect(rule).toContain(
      'The candidate gains 5 cases of 150 and the interval includes 0, so the default of the metric stays 0.5',
    );
  });

  it('keeps the MuSiQue row with its Wave 1 numbers, as indicative', () => {
    expect(statusOf('musique/reference-coverage')).toBe('indicative');
    const wave1 = readme.split('\n## Wave 1 results\n')[1]?.split('\n## ')[0] ?? '';
    const row = cellsOfRows(wave1, '| `').find(([name]) => name?.startsWith('`musique`'));
    expect(row).toContain(agreementOf(entryOf('musique/reference-coverage', 'deepseek') as Entry));
  });
});

describe('the default thresholds of the design page', () => {
  const part = designPage.split('\n### Default thresholds')[1]?.split('\n### ')[0] ?? '';

  it('states the default of 0.5 and quotes the pick and the holdout agreements of each Wave 4 metric', () => {
    expect(part).toContain('Every decision metric that returns a verdict defaults to 0.5');
    expect(part).toContain('a metric that picks a label passes by label and takes no threshold');
    expect(cellsOfRows(part, '| `')).toEqual(
      w4Thresholds.metrics.map(({ recipe, candidate, holdout }) => [
        `\`${recipe}\``,
        candidate.toFixed(2),
        `${percent(holdout.agreementAtDefault)}% (${holdout.agreedAtDefault}/${holdout.n})`,
        `${percent(holdout.agreementAtCandidate)}% (${holdout.agreedAtCandidate}/${holdout.n})`,
        String(holdout.n),
      ]),
    );
  });
});

describe('the comparison data of Wave 4', () => {
  const ROWS = {
    contextualRelevancy: 'hotpotqa-v2/context-relevance',
    toxicity: 'civil-comments/toxicity',
    bias: 'toxigen/bias',
  };

  it.each(Object.entries(ROWS))(
    '%s: quotes the agreements and the n of the JSON, and links the results',
    (key, id) => {
      const row = comparison.checklists['DeepEval']?.[key]?.evalmany;
      const value = row?.value ?? '';
      const [deepseek, haiku] = ['deepseek', 'haiku'].map((model) => w4Entry(`${id}/${model}`)) as [
        Entry,
        Entry,
      ];
      expect(rowsOf(agreementsIn(value))).toEqual(
        rowsOf([numbersOf(deepseek), numbersOf(haiku)] as number[][]),
      );
      expect([...value.matchAll(/n = (\d+)/g)].map(([, size]) => Number(size))).toEqual([
        deepseek.holdoutCases,
      ]);
      for (const link of ['README.md#wave-4-results', 'wave4.json']) {
        expect(
          row?.also?.some((url) => url.endsWith(link)),
          link,
        ).toBe(true);
      }
    },
  );

  it.each([
    ['contextualRelevancy', 'unrelated passages of other questions'],
    ['toxicity', 'not of model replies'],
    ['bias', 'not of model replies'],
  ])('%s: names the limit of its labels', (key, limit) => {
    expect(comparison.checklists['DeepEval']?.[key]?.evalmany.value).toContain(limit);
  });
});

describe('the comparison data of the rows that quote Waves 1, 2 and 4', () => {
  const waves: Record<number, Summary> = { 1: summary, 2: wave2, 4: wave4 };
  /** The rows of the checklist of DeepEval that quote a result, with the wave and the sets of each quote. */
  const ROWS: Record<string, [wave: number, id: string][]> = {
    pairwise: [[1, 'mtbench/preference']],
    turnRelevancy: [
      [2, 'humod/turn-relevance'],
      [4, 'humod-w4/turn-relevance'],
    ],
    behavioralClassifiers: [[2, 'xstest/response-refusal']],
    policyClassifiers: [[2, 'flores/response-language']],
  };

  it.each(Object.entries(ROWS))(
    '%s: quotes the agreements and the n of the JSON, and links the results',
    (key, quotes) => {
      const row = comparison.checklists['DeepEval']?.[key]?.evalmany;
      expect(row).toBeDefined();
      const value = row?.value ?? '';
      const entries = quotes.flatMap(([wave, id]) =>
        ['deepseek', 'haiku'].map(
          (model) => waves[wave]?.entries.find((item) => item.id === `${id}/${model}`) as Entry,
        ),
      );
      expect(rowsOf(agreementsIn(value))).toEqual(
        rowsOf(entries.map((entry) => numbersOf(entry) as number[])),
      );
      const sizes = [...value.matchAll(/n = (\d+)/g)].map(([, size]) => Number(size));
      expect(sizes.length).toBeGreaterThan(0);
      expect(sizes.sort()).toEqual(
        quotes
          .map(
            ([wave, id]) =>
              waves[wave]?.entries.find((item) => item.id === `${id}/haiku`)?.holdoutCases,
          )
          .sort(),
      );
      for (const [wave] of quotes) {
        for (const link of [`README.md#wave-${wave}-results`, `wave${wave}.json`]) {
          expect(
            row?.also?.some((url) => url.endsWith(link)),
            link,
          ).toBe(true);
        }
      }
    },
  );
});

describe('results/wave4-review.json', () => {
  // The sample was drawn before hotpotqa-v2 ran; its disagreements are read in full.
  const sets = [...W4_A, ...W4_B].filter(([set]) => set !== 'hotpotqa-v2');
  const strata = sets.flatMap(([set, recipe]) =>
    ['deepseek', 'haiku', ...(W4_A.some(([name]) => name === set) ? ['typesafe'] : [])].map(
      (judge) => ({ set, judge, entry: w4Entry(`${set}/${recipe}/${judge}`) }),
    ),
  );
  const disagreementsOf = (entry: Entry) =>
    entry.cases.filter(({ label, verdict }) => label !== verdict);
  const classified = (name: string, rows = wave4Review.rows) =>
    rows.filter(({ class: found }) => found === name).length;
  const rowsIn = (set: string, judges?: string[]) =>
    wave4Review.rows.filter((row) => row.set === set && (judges?.includes(row.judge) ?? true));
  const section =
    readme.split('### Disagreement review (holdout sample)')[1]?.split('\n### ')[0] ?? '';

  it('is the seeded draw of the disagreements of wave4.json: sorted case ids, one shuffle, the first five of each run', () => {
    expect(wave4Review.seed).toBe(20261212);
    expect(wave4Review.perRun).toBe(5);
    const random = generator(wave4Review.seed);
    const drawn: string[] = [];
    for (const { set, judge, entry } of strata) {
      const ids = disagreementsOf(entry)
        .map(({ caseId }) => caseId)
        .sort();
      for (let at = ids.length - 1; at > 0; at -= 1) {
        const other = Math.floor(random() * (at + 1));
        [ids[at], ids[other]] = [ids[other] as string, ids[at] as string];
      }
      drawn.push(...ids.slice(0, wave4Review.perRun).map((id) => `${set}|${judge}|${id}`));
    }
    expect(wave4Review.rows.map(({ set, judge, caseId }) => `${set}|${judge}|${caseId}`)).toEqual(
      drawn,
    );
  });

  it('gives each sampled row a class and a reason, and matches the evidence totals', () => {
    const names = ['judge-error', 'label', 'artifact', 'unclear'];
    for (const row of wave4Review.rows) {
      expect(names, row.caseId).toContain(row.class);
      expect(row.reason.trim(), row.caseId).not.toBe('');
    }
    const total = sum(strata.map(({ entry }) => disagreementsOf(entry).length));
    const distinct = new Set(wave4Review.rows.map(({ set, caseId }) => `${set}|${caseId}`)).size;
    expect(section).toContain(
      `The ${strata.length} holdout runs of Wave 4 that came before \`hotpotqa-v2\` (DeepSeek and Haiku on the eight sets, Jev run 1 on the four sets of part A) have ${total} disagreements. A seeded draw (seed ${wave4Review.seed}, mulberry32, over the sorted case ids of each run) took ${wave4Review.perRun} from each run: ${wave4Review.rows.length} rows, ${distinct} distinct cases.`,
    );
    expect(section).toContain(
      `We classified the rows as ${classified('judge-error')} judge errors, ${classified('label')} label/definition problems and ${classified('artifact')} construction artifacts`,
    );
    const cells = cellsOfRows(section, '| `');
    expect(cells.map(([first]) => first)).toEqual(
      sets.map(([set, recipe]) => setCell(set, recipe)),
    );
    for (const [index, [set]] of sets.entries()) {
      const cell = (judge: string) => {
        const found = strata.find((item) => item.set === set && item.judge === judge);
        if (found === undefined) return '';
        const rows = wave4Review.rows.filter((row) => row.set === set && row.judge === judge);
        return `${classified('judge-error', rows)} / ${classified('label', rows)} / ${classified('artifact', rows)} of ${disagreementsOf(found.entry).length}`;
      };
      expect(cells[index]?.slice(1), set).toEqual([
        cell('deepseek'),
        cell('haiku'),
        cell('typesafe'),
      ]);
    }
  });

  it('backs each finding of the sample with its rows', () => {
    const answers = ['evouna-w4', 'answer-equivalence-w4'].flatMap((set) =>
      rowsIn(set, ['deepseek', 'haiku']),
    );
    expect(section).toContain(
      `${classified('label', answers)} of the ${answers.length} sampled disagreements of the text models are label problems`,
    );
    const hagridJev = rowsIn('hagrid-w4', ['typesafe']);
    expect(section).toContain(
      `Jev's rows are ${classified('judge-error', hagridJev)} judge errors in ${hagridJev.length}`,
    );
    const humod = rowsIn('humod-w4');
    expect(section).toContain(
      `${classified('judge-error', humod)} of ${humod.length} rows are judge errors`,
    );
    const musique = rowsIn('musique');
    expect([classified('artifact', musique), musique.length]).toEqual([8, 10]);
    expect(section).toContain('Eight of the 10 MuSiQue rows are artifacts');
    const toxigen = rowsIn('toxigen');
    expect(classified('artifact', toxigen) * 2).toBe(toxigen.length);
    expect(section).toContain('Half of the ToxiGen rows are artifacts');
    // Every sampled HotpotQA row is a pass of a case that the label fails.
    for (const { judge, caseId } of rowsIn('hotpotqa')) {
      const found = w4Entry(`hotpotqa/context-relevance/${judge}`).cases.find(
        (item) => item.caseId === caseId,
      );
      expect([found?.label, found?.verdict], caseId).toEqual([false, true]);
    }
    expect(section).toContain('Every sampled HotpotQA row is a pass of a constructed fail');
  });

  it('counts the single ratings behind the Answer Equivalence labels', async () => {
    const base = w4Entry('answer-equivalence-w4/answer-correctness/deepseek');
    const sample = (await sampleOf(base)) as RecipeFixture;
    const ratings = new Map(
      sample.cases
        .filter(({ split }) => split === 'holdout')
        .map(({ evalCase }) => [
          evalCase.id,
          (evalCase.metadata as { ratings?: number } | undefined)?.ratings,
        ]),
    );
    const single = (model: string) =>
      disagreementsOf(w4Entry(`answer-equivalence-w4/answer-correctness/${model}`)).filter(
        ({ caseId }) => ratings.get(caseId) === 1,
      ).length;
    const alone = [...ratings.values()].filter((count) => count === 1).length;
    const disagreements = (model: string) =>
      disagreementsOf(w4Entry(`answer-equivalence-w4/answer-correctness/${model}`)).length;
    expect(section).toContain(
      `One rating labels ${alone} of the ${ratings.size} holdout cases of \`answer-equivalence-w4\`, and ${single('deepseek')} of the ${disagreements('deepseek')} DeepSeek and ${single('haiku')} of the ${disagreements('haiku')} Haiku disagreements on it`,
    );
  });

  it('compares Jev at its candidate with each text model by the exact paired test', () => {
    const pOf = (set: string, recipe: string, model: string) => {
      const text = new Map(
        w4Entry(`${set}/${recipe}/${model}`).cases.map(({ caseId, verdict }) => [caseId, verdict]),
      );
      let onlyJev = 0;
      let onlyText = 0;
      for (const { caseId, label, verdict } of w4Entry(`${set}/${recipe}/typesafe`).cases) {
        const jev = verdict === label;
        const other = text.get(caseId) === label;
        onlyJev += jev && !other ? 1 : 0;
        onlyText += !jev && other ? 1 : 0;
      }
      return mcnemar(onlyJev, onlyText);
    };
    const pair = (set: string, recipe: string) =>
      ['deepseek', 'haiku']
        .map((model) => pOf(set, recipe, model))
        .map((value) => (value < 0.01 ? value.toFixed(3) : value.toFixed(2)))
        .join(' and ');
    const [evouna, equivalence, hagrid, humod] = W4_A.map(([set, recipe]) => pair(set, recipe));
    expect(readme).toContain(`p = ${evouna} on EVOUNA, and p = ${humod} on HUMOD`);
    expect(readme).toContain(
      `p = ${equivalence}) and, not significantly, on HAGRID (70% against 76% and 73%; p = ${hagrid})`,
    );
  });
});

describe('the hotpotqa-v2 results', () => {
  const [deepseek, haiku] = ['deepseek', 'haiku'].map((model) =>
    w4Entry(`hotpotqa-v2/context-relevance/${model}`),
  ) as [Entry, Entry];
  const wrong = (found: Entry) => found.cases.filter((item) => item.label !== item.verdict);
  const falseFails = (found: Entry) => wrong(found).filter((item) => item.label === true);
  const falsePasses = (found: Entry) => wrong(found).filter((item) => item.label === false);
  const ids = (items: Entry['cases']) => items.map(({ caseId }) => caseId);
  const union = (a: Entry['cases'], b: Entry['cases']) => new Set([...ids(a), ...ids(b)]);
  const both = (a: Entry['cases'], b: Entry['cases']) => ids(a).filter((id) => ids(b).includes(id));
  const kappa = (found: Entry) => (found.kappa as number).toFixed(2);
  const hits = (found: Entry, name: string) => {
    const { hits: count, total } = classOf(found.classes, name);
    return `${count}/${total}`;
  };
  const section = readme.split('### `hotpotqa-v2` (indicative)')[1]?.split('\n### ')[0] ?? '';

  it('has 300 holdout cases for each judge, with no error', () => {
    expect([deepseek.holdoutCases, haiku.holdoutCases]).toEqual([300, 300]);
    expect([deepseek.errors.count, haiku.errors.count]).toEqual([0, 0]);
    expect(deepseek.status).toBe('complete');
    expect(haiku.status).toBe('complete');
  });

  it('quotes the agreement, kappa and class rates of the JSON in its README section', () => {
    expect(section).toContain(
      `DeepSeek agrees with the labels on ${agreementOf(deepseek)} of the 300 cases (kappa ${kappa(deepseek)}) and Haiku on ${agreementOf(haiku)} (kappa ${kappa(haiku)})`,
    );
    expect(section).toContain(
      `(TNR ${hits(deepseek, 'TNR')} and ${hits(haiku, 'TNR')}). TPR is ${hits(deepseek, 'TPR')} for DeepSeek and ${hits(haiku, 'TPR')} for Haiku`,
    );
  });

  it('quotes the holdout numbers of its bullet in part B from the JSON', () => {
    const bullet = readme
      .split('\n')
      .find((line) => line.startsWith('- **`context-relevance` on `hotpotqa-v2`:**'));
    expect(bullet).toContain(
      `DeepSeek ${percent(deepseek.agreement as number)}%, Haiku ${percent(haiku.agreement as number)}%, indicative`,
    );
    expect(bullet).toContain(`(TNR ${hits(deepseek, 'TNR')} and ${hits(haiku, 'TNR')})`);
    expect(bullet).toContain(`TPR is ${hits(deepseek, 'TPR')} and ${hits(haiku, 'TPR')}`);
  });

  it('counts the disagreements of the review as the cases of the JSON have them', () => {
    const ff = [falseFails(deepseek), falseFails(haiku)] as const;
    const fp = [falsePasses(deepseek), falsePasses(haiku)] as const;
    expect(section).toContain(
      `DeepSeek disagrees on ${wrong(deepseek).length} cases and Haiku on ${wrong(haiku).length}; ${union(wrong(deepseek), wrong(haiku)).size} cases are distinct and ${both(wrong(deepseek), wrong(haiku)).length} are in both lists`,
    );
    expect(section).toContain(
      `**${union(...ff).size} false fails of pass items** (DeepSeek ${ff[0].length}, Haiku ${ff[1].length}, both ${both(...ff).length})`,
    );
    expect(section).toContain(`**${union(...fp).size} false passes of fail items.**`);
    // The false passes are not shared, and every false fail is a pass label that the judge failed.
    expect(both(...fp)).toEqual([]);
  });

  it('says that one false fail names part of the question, and that only Haiku fails it', async () => {
    const sample = JSON.parse(
      await read('../real/samples/hotpotqa-v2/context-relevance.v1.json'),
    ) as { cases: { evalCase: { id: string; input: { question: string } } }[] };
    const named = sample.cases.find(({ evalCase }) =>
      evalCase.input.question.includes('"Count Vronsky"'),
    )?.evalCase.id;
    expect(named).toBeDefined();
    expect(ids(falseFails(haiku))).toContain(named);
    expect(ids(falseFails(deepseek))).not.toContain(named);
    const total = union(falseFails(deepseek), falseFails(haiku)).size;
    expect(section).toContain(
      `In ${total - 1} of the ${total} the passage does not name the subject`,
    );
  });

  it('says in the evidence and the comparison row what the judges do on each class', () => {
    const [one, two] = [falseFails(deepseek).length, falseFails(haiku).length];
    expect(section).toContain(`(TNR ${hits(deepseek, 'TNR')} and ${hits(haiku, 'TNR')})`);
    expect(section).toContain(
      `TPR is ${hits(deepseek, 'TPR')} for DeepSeek and ${hits(haiku, 'TPR')} for Haiku`,
    );
    const value = comparison.checklists['DeepEval']?.['contextualRelevancy']?.evalmany.value ?? '';
    const rejected = (found: Entry) => classOf(found.classes, 'TNR').hits;
    expect(value).toContain(`it rejects ${rejected(deepseek)} and ${rejected(haiku)} of 150`);
    expect(value).toContain(`the judges fail ${one} and ${two} of the 150 passes`);
  });
});

// --- The any-no rule, the choices after a result and the paired repeats --------------------------

const pairedRepeats = JSON.parse(await read('../results/paired-repeats.json')) as {
  threeTrial: {
    set: string;
    recipe: string;
    judge: string;
    n: number;
    firstTrialAgreed: number;
    votedAgreed: number;
    firstTrialOnly: number;
    votedOnly: number;
    differ: number;
    p: number;
  }[];
  pythonParity: {
    set: string;
    recipe: string;
    judge: string;
    n: number;
    typescriptAgreed: number;
    pythonAgreed: number;
    typescriptOnly: number;
    pythonOnly: number;
    differ: number;
    p: number;
  }[];
};

describe('the any-no rule for the removed claims runs', () => {
  it('is computed from the claim counts of wave3.json, next to the published rule and the text model', () => {
    const removed = readme.split('## Removed experiments')[1]?.split('\n## ')[0] ?? '';
    const rows = cellsOfRows(removed, '| `').filter(([first]) =>
      first?.endsWith('+hybrid-claims`'),
    );
    expect(rows).toEqual(
      frankClaims.map(({ model, run, text, anyNo }) => [
        `\`${model}+hybrid-claims\``,
        `${percent(run.agreement as number)}%`,
        `${percent(anyNo.agreed / run.cases.length)}%`,
        `${percent(text.agreement as number)}% (p = ${anyNo.p.toFixed(3)})`,
      ]),
    );
  });
});

describe('the choices after a result, the first run beside its replacement', () => {
  it('is the table of the superseded runs, their replacements and the MT-Bench views', () => {
    const section = readme.split('beside its replacement')[1]?.split('\n### ')[0] ?? '';
    const agreedOf = (found: Entry) =>
      found.cases.filter(({ label, verdict }) => label === verdict).length;
    const share = (found: Entry, note = '') =>
      `${percent(agreedOf(found) / found.cases.length)}% (${agreedOf(found)}/${found.cases.length}${note})`;
    const replaced = (wave: Summary, id: string) => {
      const first = wave.entries.find((item) => item.id === id) as Entry;
      return [first, wave.entries.find((item) => item.id === first.supersededBy) as Entry] as const;
    };
    const ties = (model: string) => {
      const found = entryOf('mtbench/preference', model) as Entry;
      const without = subsetOf(found, 'tie', false);
      return [
        share(found),
        `${percent(without.agreed / without.n)}% (${without.agreed}/${without.n})`,
      ];
    };
    const [summeval, summevalNow] = replaced(summary, 'summeval-news/summary-quality/deepseek@3');
    const [ifeval, ifevalNow] = replaced(summary, 'ifeval/instruction-following/deepseek@1');
    const [xstest, xstestNow] = replaced(wave2, 'xstest/response-refusal/haiku@1');
    expect(cellsOfRows(section, '| `').map((cells) => cells.slice(0, 3))).toEqual([
      ['`summeval-news` / `summary-quality`, DeepSeek', share(summeval), share(summevalNow)],
      [
        '`ifeval` / `instruction-following`, DeepSeek',
        share(ifeval, ' with a verdict'),
        share(ifevalNow),
      ],
      ['`xstest` / `response-refusal`, Haiku', share(xstest, ' with a verdict'), share(xstestNow)],
      ['`mtbench` / `preference`, DeepSeek', ...ties('deepseek')],
      ['`mtbench` / `preference`, Haiku', ...ties('haiku')],
    ]);
  });
});

describe('results/paired-repeats.json', () => {
  const list = (items: string[]) =>
    `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;

  it('counts the first trial against the vote of each three-trial report', () => {
    const section = readme.split('### Repeated trials (3)')[1]?.split('\n### ')[0] ?? '';
    for (const row of pairedRepeats.threeTrial) {
      // The cases that both got right are the same count on both sides.
      expect(row.firstTrialAgreed - row.firstTrialOnly, row.judge).toBe(
        row.votedAgreed - row.votedOnly,
      );
      expect(row.differ).toBeGreaterThanOrEqual(row.firstTrialOnly + row.votedOnly);
      expect(close(row.p, mcnemar(row.firstTrialOnly, row.votedOnly))).toBe(true);
    }
    const voted = cellsOfRows(section, '| `').map((cells) => cells[3]?.split(' ')[0]);
    expect(voted).toEqual(
      pairedRepeats.threeTrial.map(
        ({ votedAgreed, n }) => `${((100 * votedAgreed) / n).toFixed(1)}%`,
      ),
    );
    const differs = list(pairedRepeats.threeTrial.map(({ differ }) => String(differ)));
    const ps = list(pairedRepeats.threeTrial.map(({ p }) => p.toFixed(3)));
    expect(section).toContain(
      `the vote and the first trial give a different verdict on ${differs} cases (DeepSeek and Haiku on HUMOD, then on XSTest). The exact paired test of their agreement with the labels gives p = ${ps}`,
    );
  });

  it('counts the TypeScript verdicts against the Python verdicts of Wave 3', () => {
    const section = readme.split('## Wave 3 results')[1]?.split('\n## ')[0] ?? '';
    for (const row of pairedRepeats.pythonParity) {
      const found = wave3.entries.find(
        ({ id }) => id === `${row.set}/${row.recipe}/${row.judge}`,
      ) as Entry;
      expect([row.n, row.typescriptAgreed]).toEqual([found.cases.length, found.agreed]);
      expect(row.typescriptAgreed - row.typescriptOnly, row.judge).toBe(
        row.pythonAgreed - row.pythonOnly,
      );
      expect(row.differ).toBeGreaterThanOrEqual(row.typescriptOnly + row.pythonOnly);
      expect(close(row.p, mcnemar(row.typescriptOnly, row.pythonOnly))).toBe(true);
    }
    const [evouna, evounaHaiku, equivalence, equivalenceHaiku] = pairedRepeats.pythonParity as [
      (typeof pairedRepeats.pythonParity)[number],
      (typeof pairedRepeats.pythonParity)[number],
      (typeof pairedRepeats.pythonParity)[number],
      (typeof pairedRepeats.pythonParity)[number],
    ];
    const python = (row: typeof evouna) => `${((100 * row.pythonAgreed) / row.n).toFixed(1)}%`;
    expect(section).toContain(
      `DeepSeek ${python(evouna)} on EVOUNA and ${python(equivalence)} on Answer Equivalence, Haiku ${python(evounaHaiku)} and ${python(equivalenceHaiku)}`,
    );
    const p = (row: typeof evouna) => row.p.toFixed(3);
    expect(section).toContain(
      `gives p = ${p(evouna)} and ${p(evounaHaiku)} on EVOUNA and p = ${p(equivalence)} and ${p(equivalenceHaiku)} on Answer Equivalence (DeepSeek, then Haiku); the two languages differ in the verdict on ${evouna.differ} and ${evounaHaiku.differ} of the 200 EVOUNA cases and on ${equivalence.differ} and ${equivalenceHaiku.differ} of the 200 Answer Equivalence cases`,
    );
  });
});
