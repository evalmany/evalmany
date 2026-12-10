// The published results of both waves follow from their own cases, from the
// committed manifests and samples and from the judges of the repository, and the README and the
// comparison data quote it, so that its numbers have one source. No model, no key, no network.
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { wilson } from '@trialkit/core';
import { canonicalJson } from '@trialkit/core/util';
import { describe, expect, it } from 'vitest';
import { classesOf, classRates, snapshotOf } from '../calibrate.ts';
import { NEWS_RUBRIC } from '../real/summeval.ts';
import { shippedRubric } from '../real/support.ts';
import {
  calibrateRecipe,
  type RecipeFixture,
  readFixtures,
  recipeOf,
  type Settings,
} from '../recipes.ts';
import {
  type CaseVerdict,
  FLAGS,
  MODELS,
  ORDER,
  WAVE2_ORDER,
  type Entry as WaveEntry,
} from '../results/summarize.ts';
import { fakeModel, kappaStats } from './support.ts';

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
}

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const read = (path: string) => readFile(here(path), 'utf8');
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

const summary = JSON.parse(await read('../results/wave1.json')) as Summary;
const wave2 = JSON.parse(await read('../results/wave2.json')) as Summary;
const wave3 = JSON.parse(await read('../results/wave3.json')) as Summary;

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
  }[];
};
const summaries = [summary, wave2, wave3];
const currentEntries = summaries.flatMap(({ entries }) =>
  entries.filter(({ status }) => status !== 'superseded'),
);
const readme = await read('../results/README.md');
const modelModule = await read('../model-module.md');
const comparison = JSON.parse(await read('../../../docs/comparison.json')) as {
  checklists: Record<
    string,
    Record<string, { trialkit: { value: string; source?: string; also?: string[] } }>
  >;
};

const table = summary.entries.filter(({ status }) => status !== 'superseded');
const entryOf = (recipe: string, model: string) =>
  table.find(({ set, recipe: id, model: name }) => `${set}/${id}` === recipe && name === model);

const percent = (value: number) => Math.round(value * 100);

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

const close = (left: number, right: number) => Math.abs(left - right) < 1e-9;

interface ManifestFile {
  sample: 'committed' | 'manifest-only';
  fixtures: {
    recipe: string;
    version: string;
    mapping: string;
    rubricSha256: string;
    fixtureSha256: string;
    cases: { id: string; split: string; label: boolean | string }[];
  }[];
}

async function manifestOf({ set, recipe }: Entry) {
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
      expect(entry.settings).toEqual({});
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
  /** The rows of the checklist of DeepEval that quote a result, and the sets that they quote. */
  const ROWS: Record<string, string[]> = {
    answerRelevancy: ['wikieval/answer-relevance'],
    faithfulness: ['ragtruth/faithfulness', 'frank/faithfulness'],
    contextSufficiency: ['sufficiency/context-sufficiency'],
    contextualPrecision: ['msmarco/context-ranking'],
    contextualRecall: ['musique/reference-coverage'],
    hallucination: ['ragtruth/context-alignment'],
    citationFaithfulness: ['hagrid/citation-grounding', 'attributionbench/citation-grounding'],
    summarization: ['summeval-news/summary-quality'],
    promptAlignment: ['ifeval/instruction-following'],
  };

  it.each(Object.entries(ROWS))(
    '%s: quotes the agreements and the n of the JSON, and links the results',
    (key, recipes) => {
      const row = comparison.checklists['DeepEval']?.[key]?.trialkit;
      expect(row).toBeDefined();
      const value = row?.value ?? '';
      const wanted = recipes.flatMap((recipe) =>
        MODELS.map((model) => numbersOf(entryOf(recipe, model) as Entry)).filter(
          (numbers): numbers is number[] => numbers !== undefined,
        ),
      );
      expect(rowsOf(agreementsIn(value))).toEqual(rowsOf(wanted));
      const sizes = [...value.matchAll(/n = (\d+)/g)].map(([, size]) => Number(size));
      expect(sizes.sort()).toEqual(
        recipes.map((recipe) => (entryOf(recipe, 'haiku') as Entry).holdoutCases).sort(),
      );
      expect(row?.also).toContain(
        'https://github.com/lzehrung/trialkit/blob/main/examples/metric-recipes/results/README.md#wave-1-results',
      );
      expect(row?.also).toContain(
        'https://github.com/lzehrung/trialkit/blob/main/examples/metric-recipes/results/wave1.json',
      );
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

  it('says that the hybrid runs are incomplete with the counts of the JSON', () => {
    for (const model of ['deepseek', 'haiku']) {
      const stopped = entry(`wikieval/answer-relevance/${model}+hybrid`);
      const label = model === 'deepseek' ? 'DeepSeek' : 'Haiku';
      const row = section
        .split('\n')
        .find((line) => line.startsWith(`| ${label} extractor, text decisions (\`wave3.json\`)`));
      const cells = (row ?? '').split('|').map((cell) => cell.trim());
      expect(cells.slice(2, 5), model).toEqual([
        'holdout',
        `${stopped.n} of ${stopped.holdoutCases}`,
        String(stopped.errors.count),
      ]);
    }
    expect(section).toContain('(development: 39/60, 50/60, 60/60 and 59/60 errors)');
  });

  describe('hybrid with extractor v2', () => {
    const v2 = section.split('### Hybrid with extractor v2')[1]?.split('\n### ')[0] ?? '';
    const tables = v2.split('\n\n').filter((part) => part.startsWith('| '));
    const body = (text: string | undefined) =>
      (text ?? '')
        .split('\n')
        .slice(2)
        .map((line) =>
          line
            .split('|')
            .slice(1, -1)
            .map((cell) => cell.trim()),
        );
    const RUNS = [
      ['`ragtruth` / `faithfulness`', 'text', 'ragtruth/faithfulness/deepseek+hybrid-v2'],
      [
        '`ragtruth` / `faithfulness`',
        'TypeSafe',
        'ragtruth/faithfulness/deepseek+hybrid-v2-typesafe',
      ],
      ['`wikieval` / `answer-relevance`', 'text', 'wikieval/answer-relevance/deepseek+hybrid-v2'],
      [
        '`wikieval` / `answer-relevance`',
        'TypeSafe',
        'wikieval/answer-relevance/deepseek+hybrid-v2-typesafe',
      ],
    ] as const;
    const interval = ({ low, high }: { low: number; high: number }) =>
      `${percent(low)} to ${percent(high)}`;
    const agreedOf = (cases: Entry['cases']) =>
      cases.filter(({ label, verdict }) => label === verdict).length;

    it('quotes each agreement on the assessed cases next to its unassessed rate, as the JSON has them', () => {
      const rows = body(tables[0]);
      expect(rows.map(([set, step]) => [set, step])).toEqual(
        RUNS.map(([set, step]) => [set, step]),
      );
      for (const [index, row] of rows.entries()) {
        const found = entry(RUNS[index]?.[2] ?? '');
        const u = found.unassessed as NonNullable<Entry['unassessed']>;
        const [tpr, tnr] = [classOf(found.classes, 'TPR'), classOf(found.classes, 'TNR')];
        expect(row.slice(2), found.id).toEqual([
          `${found.n} of ${found.holdoutCases}`,
          `${u.count}/${u.selected} = ${percent(u.count / u.selected)}% (${interval(u.interval)})`,
          `${percent(found.agreement ?? Number.NaN)}% (${interval(found.agreementInterval ?? { low: 0, high: 0 })})`,
          (found.kappa ?? Number.NaN).toFixed(2),
          `${tpr.hits}/${tpr.total}`,
          `${tnr.hits}/${tnr.total}`,
        ]);
      }
    });

    it('compares with Wave 1 on the same cases, and on the cases that hybrid did not assess', () => {
      const rows = body(tables[1]);
      expect(rows).toHaveLength(RUNS.length);
      for (const [index, row] of rows.entries()) {
        const found = entry(RUNS[index]?.[2] ?? '');
        const base = summary.entries.find(
          ({ set, recipe, model }) =>
            set === found.set && recipe === found.recipe && model === 'deepseek',
        ) as Entry;
        const byId = new Map(base.cases.map((item) => [item.caseId, item]));
        const pick = (ids: string[]) => ids.map((id) => byId.get(id) as Entry['cases'][number]);
        const same = agreedOf(pick(found.cases.map(({ caseId }) => caseId)));
        const unassessed = pick(found.unassessed?.caseIds ?? []);
        const shown = (agreed: number, total: number) =>
          `${agreed} of ${total} (${percent(agreed / total)}%)`;
        expect(row.slice(2), found.id).toEqual([
          shown(agreedOf(found.cases), found.n),
          shown(same, found.n),
          shown(agreedOf(unassessed), unassessed.length),
        ]);
      }
    });

    it('says that the assessed subset is selected, with the label shares of the JSON', () => {
      const base = (
        summary.entries.find(
          ({ set, recipe, model }) =>
            set === 'ragtruth' && recipe === 'faithfulness' && model === 'deepseek',
        ) as Entry
      ).cases;
      const byId = new Map(base.map((item) => [item.caseId, item.label]));
      const faithful = (ids: string[]) => ids.filter((id) => byId.get(id) === true).length;
      const share = (count: number, total: number) => `${count} of the ${total}`;
      const [text, typesafe] = [RUNS[0], RUNS[1]].map(([, , id]) => entry(id));
      for (const [found, step] of [
        [text, 'text'],
        [typesafe, 'TypeSafe'],
      ] as const) {
        const assessed = faithful((found?.cases ?? []).map(({ caseId }) => caseId));
        const u = found?.unassessed as NonNullable<Entry['unassessed']>;
        const unassessed = faithful(u.caseIds);
        const total = found?.n ?? 0;
        expect(v2, step).toContain(
          `${share(assessed, total)} assessed answers (${percent(assessed / total)}%) and ${share(unassessed, u.count)} unassessed answers (${percent(unassessed / u.count)}%) are stored as faithful`,
        );
      }
      const failing = (found: Entry | undefined) => classOf(found?.classes, 'TNR');
      expect(v2).toContain(
        `scored only ${failing(text).total} answers that people failed (TNR ${failing(text).hits} of ${failing(text).total})`,
      );
      expect(v2).toContain(
        `only ${failing(typesafe).total} failing answers were scored (TNR ${failing(typesafe).hits} of ${failing(typesafe).total})`,
      );
      const tpr = classOf(typesafe?.classes, 'TPR');
      expect(v2).toContain(
        `fails ${tpr.total - tpr.hits} of the ${tpr.total} faithful answers that it did assess (TPR ${tpr.hits} of ${tpr.total})`,
      );
      expect(v2).toContain('The assessed subset is selected');
      expect(v2).toContain('the agreement above is not the agreement of the metric');
    });

    it('names the answer-relevance cases that version 1 did not leave without a verdict', () => {
      const [first, second] = [entry(RUNS[2][2]), entry(RUNS[3][2])];
      const v1 = new Set(
        entry('wikieval/answer-relevance/deepseek+hybrid').errors.causes.flatMap(
          ({ caseIds }) => caseIds,
        ),
      );
      const un = first.unassessed?.caseIds ?? [];
      const added = un.filter((id) => !v1.has(id));
      const assessedNow = [...v1].filter((id) => !un.includes(id));
      expect(added.length).toBeGreaterThan(0);
      for (const id of [...v1, ...added]) expect(v2).toContain(`\`${id}\``);
      for (const id of assessedNow) expect(v2).toContain(`it assesses \`${id}\``);
      const fresh = (second.unassessed?.caseIds ?? []).filter((id) => !un.includes(id)).length;
      expect(v2).toContain(
        `With TypeSafe, ${fresh} of the ${second.unassessed?.count} unassessed cases are not unassessed with the text step`,
      );
    });

    it('states the Wilson bounds of the development table from its counts of assessed cases', () => {
      const rows = body(tables[2]).filter(([, , , , , agreement]) => agreement?.includes(' to '));
      expect(rows).toHaveLength(6);
      for (const row of rows) {
        const n = Number(row[2]);
        const shown = /^(\d+)% \((\d+) to (\d+)\)/
          .exec(row[5] ?? '')
          ?.slice(1)
          .map(Number);
        // Some number of agreed cases out of n gives the percent and the bounds of the row.
        const fits = Array.from({ length: n + 1 }, (_, agreed) => agreed).some((agreed) => {
          const { low, high } = wilson(agreed, n);
          return (
            JSON.stringify([percent(agreed / n), percent(low), percent(high)]) ===
            JSON.stringify(shown)
          );
        });
        expect(fits, row.join(' | ')).toBe(true);
      }
    });

    it('says that the RAGTruth hybrid holdout was already development data for version 2', () => {
      expect(section).toContain(
        'the RAGTruth hybrid "holdout" below was already development data for version 2',
      );
      expect(section).toContain('treat its numbers as indicative, not as a clean holdout');
      expect(v2).toContain(
        'the version 2 fix was derived from the development failures on this folder, so the hybrid RAGTruth numbers are indicative and not a clean holdout of version 2',
      );
    });
  });

  describe('hybrid faithfulness over sentences', () => {
    const sentences =
      section.split('### Hybrid faithfulness over sentences')[1]?.split('\n### ')[0] ?? '';
    const [holdoutTable, compareTable] = sentences
      .split('\n\n')
      .filter((part) => part.startsWith('| '));
    const tableRows = (text: string | undefined) =>
      (text ?? '')
        .split('\n')
        .slice(2)
        .filter((line) => line.startsWith('|'))
        .map((line) =>
          line
            .split('|')
            .slice(1, -1)
            .map((cell) => cell.trim()),
        );
    const id = (set: string, model: string) => `${set}/faithfulness/${model}+hybrid-sent`;
    const found = (set: string, model: string) =>
      wave3.entries.find((item) => item.id === id(set, model)) as Entry;
    const ROWS = [
      ['ragtruth', 'RAGTruth', 'deepseek', 'DeepSeek text decisions'],
      ['ragtruth', 'RAGTruth', 'haiku', 'Haiku text decisions'],
      ['ragtruth', 'RAGTruth', 'typesafe', 'TypeSafe at 0.35'],
      ['frank', 'FRANK', 'deepseek', 'DeepSeek text decisions'],
      ['frank', 'FRANK', 'haiku', 'Haiku text decisions'],
      ['frank', 'FRANK', 'typesafe', 'TypeSafe at 0.35'],
    ] as const;

    it('quotes the sentence hybrid holdouts as the JSON has them, with the incomplete run unpublished', () => {
      const rows = tableRows(holdoutTable);
      expect(rows.map(([set, step]) => [set, step])).toEqual(
        ROWS.map(([, label, , step]) => [label, step]),
      );
      for (const [index, row] of rows.entries()) {
        const [set, , model] = ROWS[index] ?? ['', '', '', ''];
        const run = found(set, model);
        expect(row.slice(2, 4), run.id).toEqual([
          `${run.n} of ${run.holdoutCases}`,
          String(run.errors.count),
        ]);
        if (run.status === 'incomplete') {
          expect(row[4]).toBe('incomplete, not published');
          continue;
        }
        const { low, high } = run.agreementInterval ?? { low: 0, high: 0 };
        const [tpr, tnr] = [classOf(run.classes, 'TPR'), classOf(run.classes, 'TNR')];
        expect(row.slice(4, 8), run.id).toEqual([
          `${percent(run.agreement ?? Number.NaN)}% (${percent(low)} to ${percent(high)})`,
          (run.kappa ?? Number.NaN).toFixed(2),
          `${tpr.hits}/${tpr.total}`,
          `${tnr.hits}/${tnr.total}`,
        ]);
      }
    });

    it('compares each complete run with the Wave 1 model-only run on the same cases', () => {
      const PAIRS = [
        ['ragtruth', 'deepseek', 'deepseek'],
        ['ragtruth', 'typesafe', 'deepseek'],
        ['frank', 'deepseek', 'deepseek'],
        ['frank', 'haiku', 'haiku'],
        ['frank', 'typesafe', 'deepseek'],
      ] as const;
      const rows = tableRows(compareTable);
      expect(rows).toHaveLength(PAIRS.length);
      for (const [index, row] of rows.entries()) {
        const [set, model, base] = PAIRS[index] ?? ['', '', ''];
        const run = found(set, model);
        const alone = summary.entries.find(
          (item) => item.set === set && item.recipe === 'faithfulness' && item.model === base,
        ) as Entry;
        const byId = new Map(alone.cases.map((item) => [item.caseId, item]));
        const right = (item?: Entry['cases'][number]) =>
          item !== undefined && item.label === item.verdict;
        const hybrid = run.cases.filter((item) => right(item)).length;
        const model1 = run.cases.filter((item) => right(byId.get(item.caseId))).length;
        const hybridOnly = run.cases.filter(
          (item) => right(item) && !right(byId.get(item.caseId)),
        ).length;
        const modelOnly = run.cases.filter(
          (item) => !right(item) && right(byId.get(item.caseId)),
        ).length;
        const shown = (count: number) => `${count} of ${run.n} (${percent(count / run.n)}%)`;
        expect(row.slice(3), run.id).toEqual([
          shown(hybrid),
          shown(model1),
          String(hybridOnly),
          String(modelOnly),
        ]);
        expect(row[2]).toBe(base === 'deepseek' ? 'DeepSeek' : 'Haiku');
      }
    });

    it('states the conclusion for both sets, and keeps the caveats of the TypeSafe pick', () => {
      for (const text of [
        'is not recommended over the model alone for faithfulness',
        'On RAGTruth (indicative, because that set shaped the design) the model alone agrees more',
        'On FRANK (the clean measurement) DeepSeek text decisions are worse than the model alone, while Haiku text decisions and TypeSafe at 0.35 are within the intervals of the model alone',
        'above the model alone by 2 points (2 cases) and 5 points (5 cases), but inside its intervals',
        'hybrid is not recommended over model-only for faithfulness',
        'the default 0.8 is too strict: on the RAGTruth development cases it passed 11 of the 30 faithful answers',
        'picked 0.35',
        'is a development pick, not a default',
        'the swept 0.850 was optimistic',
        '43 of the 60 minimum yes probabilities changed',
        '2 verdicts flipped at 0.35',
        'so the RAGTruth holdout is indicative, not clean',
        'FRANK is the clean measurement',
        'the threshold changes nothing for it',
      ]) {
        expect(sentences).toContain(text);
      }
    });

    it('derives the agreement and the Wilson bounds of every row from its TPR and TNR counts', () => {
      const casesOf = (set: string | undefined) => (set === 'RAGTruth' ? [60, 300] : [20, 100]);
      const parts = sentences.split('\n\n').filter((part) => part.startsWith('| '));
      const development = tableRows(parts.find((part) => part.startsWith('| Development run')));
      expect(development).toHaveLength(12);
      for (const row of development) {
        const [, set, n, agreement, , tpr, tnr] = row;
        const total = Number(n);
        expect(total, row.join(' | ')).toBe(casesOf(set)[0]);
        const agreed = [tpr, tnr].reduce((passed, cell) => passed + Number(cell?.split('/')[0]), 0);
        const { low, high } = wilson(agreed, total);
        expect(agreement, row.join(' | ')).toBe(
          `${percent(agreed / total)}% (${percent(low)} to ${percent(high)})`,
        );
      }
      const holdout = tableRows(holdoutTable).filter(([, , , , agreement]) =>
        agreement?.includes(' to '),
      );
      expect(holdout).toHaveLength(5);
      for (const row of holdout) {
        const [set, , , , agreement, , tpr, tnr] = row;
        const total = casesOf(set)[1] ?? 0;
        const agreed = [tpr, tnr].reduce((passed, cell) => passed + Number(cell?.split('/')[0]), 0);
        const { low, high } = wilson(agreed, total);
        expect(agreement, row.join(' | ')).toBe(
          `${percent(agreed / total)}% (${percent(low)} to ${percent(high)})`,
        );
      }
    });

    it('picks 0.35 as the best balanced accuracy of the sweep, and the 0.8 row matches the development table', () => {
      const parts = sentences.split('\n\n').filter((part) => part.startsWith('| '));
      const sweep = tableRows(parts.find((part) => part.startsWith('| Threshold'))).map(
        ([threshold, tpr, tnr, balanced]) => {
          const hits = [tpr, tnr].map((cell) => Number(cell?.split('/')[0]));
          return {
            threshold: String(threshold),
            tpr: hits[0] ?? 0,
            tnr: hits[1] ?? 0,
            balanced: Number(balanced),
            total: Number(tpr?.split('/')[1]),
          };
        },
      );
      expect(sweep).toHaveLength(20);
      for (const row of sweep) {
        expect(row.total).toBe(30);
        expect(row.balanced, row.threshold).toBeCloseTo((row.tpr + row.tnr) / 60, 3);
      }
      const best = Math.max(...sweep.map(({ balanced }) => balanced));
      expect(
        sweep.filter(({ balanced }) => balanced === best).map(({ threshold }) => threshold),
      ).toEqual(['0.35 (pick)']);
      const development = tableRows(parts.find((part) => part.startsWith('| Development run')));
      const at08 = development.find(
        ([step, set]) => step === 'TypeSafe at 0.8' && set === 'RAGTruth',
      );
      const row08 = sweep.find(({ threshold }) => threshold === '0.80');
      expect(at08?.slice(5, 7)).toEqual([`${row08?.tpr}/30`, `${row08?.tnr}/30`]);
      expect(sentences).toContain(`balanced accuracy ${row08?.balanced.toFixed(3)}`);
    });

    it('replaced the pending-recalibration text of the hybrid sections', () => {
      expect(readme).not.toMatch(/pending recalibration/);
      expect(section).toContain('its results are in [Hybrid faithfulness over sentences]');
    });
  });

  describe('hybrid faithfulness with claims', () => {
    const claimsText =
      section.split('### Hybrid faithfulness with claims')[1]?.split('\n### ')[0] ?? '';
    const tables = claimsText.split('\n\n').filter((part) => part.startsWith('| '));
    const cellsOf = (block: string | undefined) =>
      (block ?? '')
        .split('\n')
        .slice(2)
        .filter((line) => line.startsWith('|'))
        .map((line) =>
          line
            .split('|')
            .slice(1, -1)
            .map((cell) => cell.trim()),
        );
    const RUNS = [
      ['ragtruth', 'RAGTruth', 'deepseek', 'DeepSeek text decisions'],
      ['ragtruth', 'RAGTruth', 'haiku', 'Haiku text decisions'],
      ['ragtruth', 'RAGTruth', 'typesafe', 'TypeSafe + fallback'],
      ['frank', 'FRANK', 'deepseek', 'DeepSeek text decisions'],
      ['frank', 'FRANK', 'haiku', 'Haiku text decisions'],
      ['frank', 'FRANK', 'typesafe', 'TypeSafe + fallback'],
    ] as const;
    const run = (set: string, model: string) => entry(`${set}/faithfulness/${model}+hybrid-claims`);
    const median = (values: number[]) => {
      const sorted = [...values].sort((a, b) => a - b);
      const middle = sorted.length >> 1;
      return sorted.length % 2 === 1
        ? (sorted[middle] ?? NaN)
        : ((sorted[middle - 1] ?? NaN) + (sorted[middle] ?? NaN)) / 2;
    };
    const rate = (hits: number | undefined, total: number | undefined) => `${hits}/${total}`;
    const estimateCells = (item: Entry) => {
      const { low, high } = item.agreementInterval ?? { low: NaN, high: NaN };
      return [
        `${percent(item.agreement ?? NaN)}% (${percent(low)} to ${percent(high)})`,
        (item.kappa ?? NaN).toFixed(2),
        rate(item.classes?.[0]?.hits, item.classes?.[0]?.total),
        rate(item.classes?.[1]?.hits, item.classes?.[1]?.total),
      ];
    };

    const holdoutCells = (item: Entry) => [
      `${item.n} of ${item.holdoutCases}`,
      String(item.errors.count),
      item.fallbackCases === undefined ? 'no fallback' : String(item.fallbackCases),
      ...(item.status === 'incomplete'
        ? ['incomplete, not published', '', '', '']
        : estimateCells(item)),
      // OpenRouter reports a cost; TypeSafe reports none, and a run with it sums both stages.
      item.usage['cost'] === undefined ? 'not reported' : `$${item.usage['cost'].toFixed(4)}`,
    ];

    it('quotes the holdout of each run as the JSON has it: n, errors, fallback, agreement, kappa and rates', () => {
      const rows = cellsOf(tables[0]);
      expect(rows.map(([set, step]) => [set, step])).toEqual(
        RUNS.map(([, label, , step]) => [label, step]),
      );
      for (const [index, row] of rows.entries()) {
        const [set, , model] = RUNS[index] ?? ['', '', '', ''];
        const item = run(set, model);
        expect(row.slice(2, 10), item.id).toEqual(holdoutCells(item));
        // An incomplete run publishes no estimate.
        if (item.status === 'incomplete') expect(item.agreement).toBeUndefined();
      }
    });

    it('publishes the three RAGTruth runs as incomplete for the token limit, and a fallback of 0 cases', () => {
      const stopped = RUNS.filter(([set]) => set === 'ragtruth').map(([set, , model]) =>
        run(set, model),
      );
      expect(stopped.map(({ status, errors }) => [status, errors.count])).toEqual([
        ['incomplete', 2],
        ['incomplete', 6],
        ['incomplete', 1],
      ]);
      for (const item of stopped) {
        expect(item.errors.causes.map(({ cause }) => cause)).toEqual([
          expect.stringContaining('ended with length'),
        ]);
        expect(item.settings['max_tokens']).toBe(500);
      }
      const withFallback = RUNS.filter(([, , model]) => model === 'typesafe').map(
        ([set, , model]) => run(set, model),
      );
      for (const item of withFallback) {
        expect(item.fallbackCases, item.id).toBe(0);
        expect(item.cases.some(({ fallback }) => fallback)).toBe(false);
        expect(item.fallback).toBe(item.extractor);
      }
      expect(claimsText).toContain('The fallback decided 0 cases in both TypeSafe runs');
    });

    /** The number of claims of a case. */
    const claimTotal = ({ yes, no, idk }: ClaimCounts) => yes + no + idk;

    /** The cells of the verdict table that the cases of a run give: counts, `no` share, split by label. */
    const verdictCells = (cases: Entry['cases']) => {
      const part = (pass: boolean) => cases.filter(({ label }) => label === pass);
      const claimSum = (key: keyof ClaimCounts) =>
        cases.reduce((total, { claims }) => total + (claims?.[key] ?? 0), 0);
      const withNo = (pass: boolean) => part(pass).filter(({ claims }) => (claims?.no ?? 0) > 0);
      const shares = (pass: boolean) =>
        part(pass).flatMap(({ claims }) => {
          const all = claims === undefined ? 0 : claimTotal(claims);
          return claims !== undefined && all > 0 ? [(claims.yes + claims.idk) / all] : [];
        });
      const all = claimSum('yes') + claimSum('no') + claimSum('idk');
      return [
        String(cases.length),
        String(cases.filter(({ verdict }) => verdict).length),
        String(all),
        String(claimSum('yes')),
        `${claimSum('no')} (${((claimSum('no') / all) * 100).toFixed(1)}%)`,
        String(claimSum('idk')),
        `${withNo(true).length} of ${part(true).length}`,
        `${withNo(false).length} of ${part(false).length}`,
        median(shares(true)).toFixed(2),
        median(shares(false)).toFixed(2),
      ];
    };

    it('counts the claim verdicts of each run as the cases of the JSON have them', () => {
      const rows = cellsOf(tables[1]);
      expect(rows).toHaveLength(RUNS.length);
      for (const [index, row] of rows.entries()) {
        const [set, , model] = RUNS[index] ?? ['', '', '', ''];
        expect(row.slice(2), run(set, model).id).toEqual(verdictCells(run(set, model).cases));
      }
    });

    it('keeps the verdict of each case consistent with its claim counts: idk passes, the score is the share of passing claims', () => {
      for (const [set, , model] of RUNS) {
        const item = run(set, model);
        expect(item.mode).toBe('hybrid');
        for (const found of item.cases) {
          const counts = found.claims ?? { yes: -1, no: -1, idk: -1 };
          for (const value of Object.values(counts)) {
            expect(Number.isInteger(value) && value >= 0, found.caseId).toBe(true);
          }
          const all = claimTotal(counts);
          // An answer with no claim scores 1.
          expect(found.verdict, found.caseId).toBe(
            all === 0 || (counts.yes + counts.idk) / all >= 0.5,
          );
        }
      }
    });

    it('compares each FRANK claims run with the sentence run of its step and the Wave 1 model alone', () => {
      const rows = cellsOf(tables[3]);
      expect(rows).toHaveLength(3);
      const agreed = (cases: Entry['cases']) =>
        new Map(cases.map((item) => [item.caseId, item.label === item.verdict]));
      const hits = (map: Map<string, boolean>) => [...map.values()].filter(Boolean).length;
      const only = (left: Map<string, boolean>, right: Map<string, boolean>) =>
        [...left].filter(([id, value]) => value && right.get(id) === false).length;
      for (const [index, row] of rows.entries()) {
        const model = ['deepseek', 'haiku', 'typesafe'][index] ?? '';
        const alone = summary.entries.find(
          ({ id }) => id === `frank/faithfulness/${model === 'haiku' ? 'haiku' : 'deepseek'}`,
        ) as Entry;
        const claims = agreed(run('frank', model).cases);
        const sentences = agreed(entry(`frank/faithfulness/${model}+hybrid-sent`).cases);
        const model1 = agreed(alone.cases);
        expect(row.slice(1), model).toEqual([
          `${hits(claims)} of 100`,
          `${hits(sentences)} of 100`,
          `${hits(model1)} of 100`,
          String(only(claims, model1)),
          String(only(model1, claims)),
          String(only(claims, sentences)),
          String(only(sentences, claims)),
        ]);
        // The claims run agrees on fewer FRANK cases than the sentence run and the model alone.
        expect(hits(claims)).toBeLessThan(hits(sentences));
        expect(hits(claims)).toBeLessThan(hits(model1));
      }
    });

    it('says that claims were lenient and that sentences are now the default, and says which settings it measured', () => {
      expect(claimsText).toContain("Claims at DeepEval's defaults were lenient on our data");
      expect(claimsText).toContain("the judge now takes `items: 'sentences'` as its default");
      expect(claimsText).toContain("The settings are DeepEval's");
      expect(claimsText).not.toMatch(/\brecommended\b|makes no recommendation/);
      expect(claimsText).toContain('so each probability is 1, 0 or 0.5');
      expect(readme).not.toMatch(/claims design[^.]*is in calibration/);
    });

    const rateCells = (row: string[]) => [row[5], row[6]].map((cell) => cell?.split('/') ?? []);
    it('derives the agreement, interval and kappa of each development row from its TPR and TNR counts', () => {
      const rows = cellsOf(tables[2]);
      expect(rows).toHaveLength(RUNS.length);
      for (const [index, row] of rows.entries()) {
        const [set, label, , step] = RUNS[index] ?? ['', '', '', ''];
        expect(row.slice(0, 2), String(index)).toEqual([label, step]);
        const [[tp, positives], [tn, negatives]] = rateCells(row).map((cell) =>
          cell.map(Number),
        ) as [number[], number[]];
        const total = Number(row[2]);
        expect(total).toBe((positives ?? 0) + (negatives ?? 0));
        expect(total).toBe(set === 'ragtruth' ? 60 : 20);
        const agreed = (tp ?? 0) + (tn ?? 0);
        const { low, high } = wilson(agreed, total);
        expect(row[3]).toBe(`${percent(agreed / total)}% (${percent(low)} to ${percent(high)})`);
        // The confusion matrix that the counts give, as `calibrate` scores it.
        const cases = [
          ...Array.from({ length: positives ?? 0 }, (_, at) => ({
            label: true,
            verdict: at < (tp ?? 0),
          })),
          ...Array.from({ length: negatives ?? 0 }, (_, at) => ({
            label: false,
            verdict: at >= (tn ?? 0),
          })),
        ];
        expect(row[4]).toBe((kappaStats(cases).kappa ?? Number.NaN).toFixed(2));
        // No claims development run used the fallback.
        expect(row[7]).toBe('0');
      }
    });

    it('keeps the development comparison in step with the development tables', () => {
      const rows = cellsOf(tables[4]);
      expect(rows).toHaveLength(6);
      const claimsRows = cellsOf(tables[2]);
      for (const [index, row] of rows.entries()) {
        const [, label, model] = RUNS[index] ?? ['', '', '', ''];
        // The claims column is the agreement of the development row, rounded to a percent.
        expect(row[1], row[0]).toBe(`${/^\d+/.exec(claimsRows[index]?.[3] ?? '')?.[0]}%`);
        expect(row[0]).toContain(label);
        const names: Record<string, string> = {
          deepseek: 'DeepSeek',
          haiku: 'Haiku',
          typesafe: 'TypeSafe',
        };
        expect(row[0]).toContain(names[model] ?? '');
      }
      // The sentence and model-alone columns are the development rows of the sentences section.
      const sentencesText =
        section.split('### Hybrid faithfulness over sentences')[1]?.split('\n### ')[0] ?? '';
      const sentenceRows = cellsOf(
        sentencesText.split('\n\n').find((part) => part.startsWith('| Development run')),
      );
      const at = (step: string, set: string) =>
        sentenceRows.find((row) => row[0] === step && row[1] === set)?.[3]?.match(/^\d+/)?.[0];
      const expected = [
        ['RAGTruth', 'DeepSeek text decisions', 'DeepSeek model alone (reference)'],
        ['RAGTruth', 'Haiku text decisions', 'Haiku model alone (reference)'],
        ['RAGTruth', 'TypeSafe at 0.8', 'DeepSeek model alone (reference)'],
        ['FRANK', 'DeepSeek text decisions', 'DeepSeek model alone (reference)'],
        ['FRANK', 'Haiku text decisions', 'Haiku model alone (reference)'],
        ['FRANK', 'TypeSafe at 0.8', 'DeepSeek model alone (reference)'],
      ] as const;
      for (const [index, [set, step, alone]] of expected.entries()) {
        const row = rows[index] ?? [];
        expect(row[2]).toContain(`${at(step, set)}%`);
        // TypeSafe also names the sentence run at its development pick.
        if (step.startsWith('TypeSafe'))
          expect(row[2]).toContain(`${at('TypeSafe at 0.35', set)}%`);
        expect(row[3]).toContain(`${at(alone, set)}%`);
      }
    });

    it('states the aggregation difference between claims and sentences', () => {
      expect(claimsText).toContain(
        'Claims score the share of passing claims and pass the answer at 0.5, with `idk` passing',
      );
      expect(claimsText).toContain('Sentences need every item to pass');
    });
  });
});
describe('the comparison data of Wave 3', () => {
  const answerCorrectness = comparison.checklists['DeepEval']?.['answerCorrectness']?.trialkit;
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

describe('the comparison row of the removed hybrid mode', () => {
  const row = comparison.checklists['DeepEval']?.['jevHybrid']?.trialkit;
  const percentOf = (id: string, entries: Entry[]) =>
    percent(entries.find((item) => item.id === id)?.agreement ?? Number.NaN);
  const triple = (values: number[]) => `${values[0]}%, ${values[1]}% and ${values[2]}%`;
  // The row compares claims runs on FRANK (DeepSeek and Haiku text decisions, TypeSafe) with the model alone.
  const claims = triple(
    ['deepseek', 'haiku', 'typesafe'].map((model) =>
      percentOf(`frank/faithfulness/${model}+hybrid-claims`, wave3.entries),
    ),
  );
  const alone = triple(
    ['deepseek', 'haiku', 'deepseek'].map((model) =>
      percentOf(`frank/faithfulness/${model}`, summary.entries),
    ),
  );

  it('quotes the FRANK agreements of the claims runs and of the model alone from the JSON', () => {
    expect(claims).toBe('67%, 61% and 64%');
    expect(alone).toBe('80%, 85% and 80%');
    expect(row?.value).toContain(claims);
    expect(row?.value).toContain(alone);
    expect(row?.value).toContain('FRANK, 100 cases');
  });

  it('links the results and the JSON', () => {
    const links = [row?.source, ...(row?.also ?? [])];
    for (const link of ['README.md#wave-3-results', 'wave3.json']) {
      expect(
        links.some((url) => url?.endsWith(link)),
        link,
      ).toBe(true);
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
});
