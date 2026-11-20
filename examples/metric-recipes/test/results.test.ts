// The published results of Wave 1: `results/wave1.json` follows from its own cases and from the
// committed manifests, and the README and the comparison data quote it, so that its numbers have one
// source. No model, no key, no network.
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { wilson } from '@trialkit/core';
import { describe, expect, it } from 'vitest';
import { classesOf, classRates } from '../calibrate.ts';
import { recipeOf } from '../recipes.ts';
import { type Entry, MODELS, ORDER, type Summary } from '../results/summarize.ts';
import { kappaStats } from './support.ts';

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const read = (path: string) => readFile(here(path), 'utf8');

const summary = JSON.parse(await read('../results/wave1.json')) as Summary;
const readme = await read('../README.md');
const comparison = JSON.parse(await read('../../../docs/comparison.json')) as {
  checklists: Record<string, Record<string, { trialkit: { value: string; also?: string[] } }>>;
};

const table = summary.entries.filter(({ status }) => status !== 'superseded');
const entryOf = (recipe: string, model: string) =>
  table.find(({ set, recipe: id, model: name }) => `${set}/${id}` === recipe && name === model);

const percent = (value: number) => Math.round(value * 100);

/** The numbers that the README and the comparison data show of an agreement: its percent and its interval. */
const numbersOf = ({ agreement, agreementInterval }: Entry): number[] | undefined =>
  agreement === undefined || agreementInterval === undefined
    ? undefined
    : [percent(agreement), percent(agreementInterval.low), percent(agreementInterval.high)];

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
  fixtures: {
    recipe: string;
    mapping: string;
    fixtureSha256: string;
    cases: { id: string; split: string; label: boolean | string }[];
  }[];
}

async function manifestOf({ set, recipe }: Entry) {
  const manifest = JSON.parse(await read(`../real/manifests/${set}.json`)) as ManifestFile;
  const found = manifest.fixtures.find((fixture) => fixture.recipe === recipe);
  if (found === undefined) throw new Error(`${set}.json has no fixture of ${recipe}`);
  return found;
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

describe('results/wave1.json', () => {
  it('has an entry for each recipe, set and model of the table, in the order of the README', () => {
    expect(table.map(({ id }) => id)).toEqual(
      ORDER.flatMap((recipe) => MODELS.map((model) => `${recipe}/${model}`)),
    );
    expect(new Set(summary.entries.map(({ id }) => id)).size).toBe(summary.entries.length);
  });

  it('keeps the superseded run as an entry that names its replacement and says why', () => {
    const superseded = summary.entries.filter(({ status }) => status === 'superseded');
    expect(superseded.map(({ id }) => id)).toEqual(['summeval-news/summary-quality/deepseek@3']);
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

  it('calls exactly one run incomplete: DeepSeek on IFEval, with its causes and no agreement', () => {
    const incomplete = summary.entries.filter(({ status }) => status === 'incomplete');
    expect(incomplete.map(({ id }) => id)).toEqual(['ifeval/instruction-following/deepseek']);
    const [entry] = incomplete as [Entry];
    expect(entry.agreement).toBeUndefined();
    expect(entry.agreementInterval).toBeUndefined();
    expect(entry.n + entry.errors.count).toBe(entry.holdoutCases);
    expect(sum(entry.errors.causes.map(({ count }) => count))).toBe(entry.errors.count);
    expect(entry.errors.causes.map(({ cause }) => cause)).toEqual([
      'OpenRouter reply ended with length',
      'OpenRouter 503',
    ]);
  });

  describe.each(summary.entries.map((entry) => [entry.id, entry] as const))('%s', (_id, entry) => {
    it('follows from its cases: counts, interval, rates, balanced accuracy and kappa', () => {
      const { cases, n } = entry;
      expect(new Set(cases.map(({ caseId }) => caseId)).size).toBe(cases.length);
      expect(cases).toHaveLength(n);
      expect(entry.holdoutCases).toBe(n + entry.errors.count);
      if (entry.status === 'incomplete') return;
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

    it('names the judge and its settings, and the provider that answered', () => {
      expect(entry.judge.template).toBe(`${entry.recipe}@1`);
      expect(entry.judge.model).toContain(entry.model);
      for (const hash of [entry.judge.promptHash, entry.judge.settingsHash, entry.fixtureHash]) {
        expect(hash).toMatch(/^sha256:[0-9a-f]{64}$/);
      }
      expect(entry.settings['reasoning_effort']).toBe('none');
      expect(Number.isInteger(entry.settings['max_tokens'])).toBe(true);
      const [provider, via] =
        entry.model === 'deepseek' ? ['deepinfra/fp8', 'DeepInfra'] : ['anthropic', 'Anthropic'];
      expect(entry.settings['provider']).toBe(provider);
      // One name in `replyModels`: no reply came from another provider.
      expect(entry.replyModels).toHaveLength(1);
      expect(entry.replyModels[0]).toMatch(new RegExp(` via ${via}$`));
      if (entry.status !== 'incomplete') expect(entry.usage['cost']).toBeGreaterThan(0);
    });

    it('holds no text of a dataset: ids, labels and verdicts only', () => {
      for (const item of entry.cases) {
        expect(Object.keys(item)).toEqual(['caseId', 'label', 'verdict']);
        expect(item.caseId).toMatch(/^[^\n]{1,200}$/);
        for (const value of [item.label, item.verdict]) {
          expect(['boolean', 'string']).toContain(typeof value);
          if (typeof value === 'string') expect(value).toMatch(/^[a-z]+$/);
        }
      }
    });
  });
});

describe('the numbers of the README results', () => {
  const section = readme.slice(
    readme.indexOf('## Wave 1 results'),
    readme.indexOf('## The model module'),
  );
  const incomplete = summary.entries.find(({ status }) => status === 'incomplete') as Entry;
  const length = incomplete.errors.causes.find(({ cause }) => cause.endsWith('length'))?.count;

  it('is the table of the JSON: the same rows, n values and agreements', () => {
    const rows = [
      ...section.matchAll(
        /^\| `([\w-]+)` \/ `([\w-]+)`[^|]*\| (\d+)\s*\| ([^|]*?)\s*\| ([^|]*?)\s*\|$/gm,
      ),
    ];
    expect(rows.map(([, set, recipe]) => `${set}/${recipe}`)).toEqual([...ORDER]);
    for (const [, set, recipe, n, ...cells] of rows) {
      const entries = MODELS.map((model) => entryOf(`${set}/${recipe}`, model) as Entry);
      expect(Number(n), `${set}/${recipe}`).toBe(entries[0]?.holdoutCases);
      expect(entries[0]?.holdoutCases).toBe(entries[1]?.holdoutCases);
      for (const [index, entry] of entries.entries()) {
        const wanted = numbersOf(entry);
        // An incomplete run publishes no agreement: its cell holds no number.
        expect(agreementsIn(cells[index] ?? ''), `${set}/${recipe}/${entry.model}`).toEqual(
          wanted === undefined ? [] : [wanted],
        );
      }
    }
  });

  it('states the range of the half-widths of the intervals of the JSON', () => {
    const widths = summary.entries
      .filter(({ status }) => status === 'complete')
      .map(
        ({ agreementInterval }) =>
          ((agreementInterval?.high ?? 0) - (agreementInterval?.low ?? 0)) * 50,
      );
    const range = [Math.min(...widths), Math.max(...widths)].map((width) => Math.round(width));
    expect(/±(\d+) to ±(\d+)/.exec(section)?.slice(1).map(Number)).toEqual(range);
  });

  it('quotes the counts of the incomplete run as the JSON has them', () => {
    const bullet = section
      .split('\n')
      .find((line) => line.startsWith('- ') && line.includes('IFEval'));
    const wanted = [length, incomplete.holdoutCases, incomplete.settings['max_tokens']];
    wanted.push(incomplete.errors.count - (length ?? 0));
    for (const number of wanted) expect(numbersIn(bullet ?? '')).toContain(number);
    // The model module says the same of the limits, and of the cases that did not finish.
    const module = readme.slice(readme.indexOf('## The model module'));
    const paragraph = module.split('\n\n').find((text) => text.includes('JUDGE_MAX_TOKENS')) ?? '';
    const haiku = entryOf('ifeval/instruction-following', 'haiku') as Entry;
    for (const number of [
      haiku.settings['max_tokens'],
      wanted[2],
      length,
      incomplete.holdoutCases,
    ]) {
      expect(numbersIn(paragraph)).toContain(number);
    }
  });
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
        'https://github.com/lzehrung/trialkit/blob/main/examples/metric-recipes/README.md#wave-1-results',
      );
      expect(row?.also).toContain(
        'https://github.com/lzehrung/trialkit/blob/main/examples/metric-recipes/results/wave1.json',
      );
    },
  );
});
