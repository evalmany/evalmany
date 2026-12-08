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
  type Entry,
  FLAGS,
  MODELS,
  ORDER,
  type Summary,
  WAVE2_ORDER,
} from '../results/summarize.ts';
import { fakeModel, kappaStats } from './support.ts';

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const read = (path: string) => readFile(here(path), 'utf8');
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

const summary = JSON.parse(await read('../results/wave1.json')) as Summary;
const wave2 = JSON.parse(await read('../results/wave2.json')) as Summary;
const summaries = [summary, wave2];
const currentEntries = summaries.flatMap(({ entries }) =>
  entries.filter(({ status }) => status !== 'superseded'),
);
const readme = await read('../results/README.md');
const modelModule = await read('../model-module.md');
const comparison = JSON.parse(await read('../../../docs/comparison.json')) as {
  checklists: Record<string, Record<string, { trialkit: { value: string; also?: string[] } }>>;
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

describe.each(summaries)('results wave $wave: each entry', ({ entries }) => {
  describe.each(entries.map((entry) => [entry.id, entry] as const))('%s', (_id, entry) => {
    it('follows from its cases: counts, interval, rates, balanced accuracy and kappa', () => {
      const { cases, n } = entry;
      expect(new Set(cases.map(({ caseId }) => caseId)).size).toBe(cases.length);
      expect(cases).toHaveLength(n);
      expect(entry.holdoutCases).toBe(n + entry.errors.count);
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
      const asked = [...entry.cases.map(({ caseId }) => caseId)];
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

    it('names the judge and its settings, and the provider that answered', () => {
      expect(entry.judge.template).toBe(`${entry.recipe}@1`);
      expect(entry.judge.model).toContain(entry.model);
      const hashes = [entry.judge.promptHash, entry.judge.settingsHash, entry.fixtureHash];
      hashes.push(entry.templateHash, entry.requestsHash);
      for (const hash of hashes) expect(hash).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(entry.settings['reasoning_effort']).toBe('none');
      expect(Number.isInteger(entry.settings['max_tokens'])).toBe(true);
      const haikuPin =
        entry.settings['provider'] === 'google-vertex/global'
          ? ['google-vertex/global', 'Google']
          : ['anthropic', 'Anthropic'];
      const [provider, via] =
        entry.model === 'deepseek' ? ['deepinfra/fp8', 'DeepInfra'] : haikuPin;
      expect(entry.settings['provider']).toBe(provider);
      // One name in `replyModels`: no reply came from another provider.
      expect(entry.replyModels).toHaveLength(1);
      expect(entry.replyModels[0]).toMatch(new RegExp(` via ${via}$`));
      if (entry.errors.count === 0) expect(entry.usage['cost']).toBeGreaterThan(0);
    });

    it('holds no text of a dataset: ids, labels, verdicts and flags only', () => {
      for (const item of entry.cases) {
        const keys = Object.keys(item);
        expect(keys.slice(0, 3)).toEqual(['caseId', 'label', 'verdict']);
        expect(FLAGS).toEqual(expect.arrayContaining(keys.slice(3)));
        expect(item.caseId).toMatch(/^[^\n]{1,200}$/);
        for (const key of keys.slice(1)) {
          const value: unknown = item[key as keyof typeof item];
          expect(['boolean', 'string']).toContain(typeof value);
          if (typeof value === 'string') expect(value).toMatch(/^[a-z_]+$/);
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
  it.each(currentEntries.map((entry) => [entry.id, entry] as const))(
    '%s: the template, prompt, settings and requests of the run',
    async (_id, entry) => {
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
    },
  );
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
