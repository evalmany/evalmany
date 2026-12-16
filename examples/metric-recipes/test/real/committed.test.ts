// The committed manifests and samples of `real/`, checked against each other and against the checks
// of the commands, with no download. A manifest with `sample: committed` has its samples next to a
// notice; a manifest-only set has no text in the repository.
import { createHash } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { type AudioFixture, audioRecipeOf, checkAudioFixture } from '../../real/shared/audio.ts';
import { allowsSample } from '../../real/shared/dataset.ts';
import { textFields } from '../../real/shared/fixture.ts';
import { SEED } from '../../real/shared/selection.ts';
import { checkFixture, type RecipeFixture, readFixtures, recipeOf } from '../../recipes.ts';

const manifestsFolder = fileURLToPath(new URL('../../real/manifests/', import.meta.url));
const samplesFolder = fileURLToPath(new URL('../../real/samples/', import.meta.url));

const listed = (folder: string) => (existsSync(folder) ? readdirSync(folder) : []);
const names = listed(manifestsFolder)
  .filter((file) => file.endsWith('.json'))
  .map((file) => file.replace(/\.json$/, ''));

interface Manifest {
  name: string;
  seed: string;
  sample: 'committed' | 'manifest-only';
  datasets: {
    id: string;
    host: string;
    revision: string;
    license: string;
    licenseUrl: string;
    files: { path: string; sha256: string; bytes: number }[];
  }[];
  fixtures: {
    recipe: string;
    fixtureSha256: string;
    cases: {
      id: string;
      split: string;
      group: string;
      label: unknown;
      fields: Record<string, string>;
    }[];
  }[];
}

/** The voice fixtures of a folder, in the shape of `readFixtures`. */
const readAudioFixtures = (folder: string, files: readonly string[]) =>
  Promise.all(
    files.map(async (file) => {
      const bytes = await readFile(join(folder, file));
      return {
        fixture: JSON.parse(bytes.toString('utf8')) as AudioFixture,
        fixtureHash: `sha256:${createHash('sha256').update(bytes).digest('hex')}`,
      };
    }),
  );

describe('the committed manifests', () => {
  it('has a manifest for each folder of samples', () => {
    expect(listed(samplesFolder).filter((name) => !names.includes(name))).toEqual([]);
  });

  it.each(names)(
    '%s: names its datasets, files and seed, and agrees with its license',
    async (name) => {
      const manifest = JSON.parse(
        await readFile(join(manifestsFolder, `${name}.json`), 'utf8'),
      ) as Manifest;
      expect(manifest.name).toBe(name);
      expect(manifest.seed).toBe(SEED);
      expect(manifest.datasets.length).toBeGreaterThan(0);
      for (const dataset of manifest.datasets) {
        expect(dataset.revision).toMatch(dataset.host === 'web' ? /^[\w.-]+$/ : /^[0-9a-f]{40}$/);
        expect(dataset.licenseUrl).toMatch(/^https:\/\//);
        expect(dataset.files.length).toBeGreaterThan(0);
        for (const file of dataset.files) expect(file.sha256).toMatch(/^[0-9a-f]{64}$/);
      }
      const permissive = manifest.datasets.every((dataset) => allowsSample(dataset as never));
      expect(manifest.sample).toBe(permissive ? 'committed' : 'manifest-only');
    },
  );

  it.each(names)('%s: has its samples next to a notice, or no text at all', async (name) => {
    const manifest = JSON.parse(
      await readFile(join(manifestsFolder, `${name}.json`), 'utf8'),
    ) as Manifest;
    const folder = join(samplesFolder, name);
    if (manifest.sample === 'manifest-only') {
      expect(existsSync(folder)).toBe(false);
      return;
    }
    const notice = await readFile(join(folder, 'NOTICE'), 'utf8');
    for (const dataset of manifest.datasets) {
      expect(notice).toContain(dataset.revision);
      expect(notice).toContain(`License: ${dataset.license} (${dataset.licenseUrl})`);
    }
    const files = listed(folder).filter((file) => file !== 'NOTICE');
    expect(files.sort()).toEqual(
      manifest.fixtures
        .map(({ recipe }) => files.find((file) => file.startsWith(`${recipe}.v`)) ?? recipe)
        .sort(),
    );
    const audio = manifest.fixtures.every(({ recipe }) => audioRecipeOf(recipe) !== undefined);
    const loaded = audio
      ? await readAudioFixtures(folder, files)
      : await readFixtures(new URL(`${pathToFileURL(folder).href}/`));
    expect(loaded.map(({ fixture }) => fixture.id).sort()).toEqual(
      manifest.fixtures.map(({ recipe }) => recipe).sort(),
    );
    for (const { fixture, fixtureHash } of loaded) {
      const entry = manifest.fixtures.find(({ recipe }) => recipe === fixture.id);
      const bytes = await readFile(
        join(folder, files.find((file) => file.startsWith(`${fixture.id}.v`)) as string),
      );
      // The fixtureHash of a freeze is these bytes, and they have LF line ends and a final newline.
      expect(fixtureHash).toBe(`sha256:${entry?.fixtureSha256}`);
      expect(createHash('sha256').update(bytes).digest('hex')).toBe(entry?.fixtureSha256);
      expect(bytes.includes(0x0d)).toBe(false);
      expect(bytes.at(-1)).toBe(0x0a);
      if (audio) checkAudioFixture(fixture as AudioFixture);
      else await expect(checkFixture(fixture as RecipeFixture)).resolves.toBeDefined();
      expect(fixture.cases.map((item) => item.evalCase.id)).toEqual(
        entry?.cases.map(({ id }) => id),
      );
      for (const [index, item] of fixture.cases.entries()) {
        const expected = entry?.cases[index];
        expect([item.split, item.label]).toEqual([expected?.split, expected?.label]);
        expect(item.evalCase.metadata?.['group']).toBe(expected?.group);
        expect(textFields(item)).toEqual(expected?.fields);
      }
    }
  });
});

describe('the commands of the README', () => {
  const readmeFile = fileURLToPath(new URL('../../results/README.md', import.meta.url));

  it('read each set where its converter writes it: committed sets from real/samples, manifest-only sets from eval-results/real', async () => {
    const readme = await readFile(readmeFile, 'utf8');
    const folders = [...readme.matchAll(/--fixtures\s+([\w./-]+)/g)]
      .map(([, folder]) => (folder as string).replace(/[.,;]+$/, ''))
      .filter((folder) => !folder.endsWith('/'));
    expect(folders.length).toBeGreaterThan(2);
    for (const folder of folders) {
      const committed = folder.startsWith('examples/metric-recipes/real/samples/');
      expect(committed || folder.startsWith('eval-results/real/'), folder).toBe(true);
      const set = folder.replace(
        /^(examples\/metric-recipes\/real\/samples|eval-results\/real)\//,
        '',
      );
      const manifest = JSON.parse(
        await readFile(join(manifestsFolder, `${set}.json`), 'utf8'),
      ) as Manifest;
      expect(manifest.sample, folder).toBe(committed ? 'committed' : 'manifest-only');
      if (committed) expect(existsSync(join(samplesFolder, set)), folder).toBe(true);
    }
    expect(folders.some((folder) => folder.startsWith('eval-results/real/'))).toBe(true);
    expect(folders.some((folder) => folder.startsWith('examples/metric-recipes/real/'))).toBe(true);
  });
});

describe('the numbers of the README', () => {
  const readmeFile = fileURLToPath(new URL('../../results/README.md', import.meta.url));
  const formatted = (value: number) => value.toLocaleString('en-US');

  /** Items, calls and splits of only the datasets of the requested wave. */
  async function manifestTotals(wave = 1) {
    const published = JSON.parse(
      await readFile(new URL(`../../results/wave${wave}.json`, import.meta.url), 'utf8'),
    ) as { entries: { set: string }[] };
    const publishedSets = [...new Set(published.entries.map((entry) => entry.set))];
    expect(publishedSets.length).toBeGreaterThan(0);
    const recipes = new Map<string, { items: number; calls: number }>();
    const splits = new Map<string, number>();
    for (const name of publishedSets) {
      const manifest = JSON.parse(
        await readFile(join(manifestsFolder, `${name}.json`), 'utf8'),
      ) as Manifest;
      for (const { recipe, cases } of manifest.fixtures) {
        const total = recipes.get(recipe) ?? { items: 0, calls: 0 };
        total.items += cases.length;
        total.calls += cases.length * recipeOf(recipe).calls;
        recipes.set(recipe, total);
        for (const { split } of cases) splits.set(split, (splits.get(split) ?? 0) + 1);
      }
    }
    return { recipes, splits };
  }

  it('states the holdout cases that show a paragraph of a development case, as the samples have them', async () => {
    const readme = await readFile(readmeFile, 'utf8');
    type Item = { split: string; output: { retrievedContexts?: string[] } };
    const texts = (item: Item) => item.output.retrievedContexts ?? [];
    const shared = async (set: string, recipe: string) => {
      const file = join(samplesFolder, set, `${recipe}.v${recipeOf(recipe).template.version}.json`);
      const { cases } = JSON.parse(await readFile(file, 'utf8')) as { cases: Item[] };
      const seen = new Set(cases.filter(({ split }) => split === 'development').flatMap(texts));
      const holdout = cases.filter(({ split }) => split === 'holdout');
      const showing = holdout.filter((item) => texts(item).some((text) => seen.has(text)));
      return [showing.length, holdout.length];
    };
    const line = readme.split('\n').find((text) => text.startsWith('- A group keeps')) ?? '';
    expect([...line.matchAll(/\d+/g)].map(Number)).toEqual([
      ...(await shared('musique', 'reference-coverage')),
      ...(await shared('sufficiency', 'context-sufficiency')),
    ]);
  });

  it('states the recipes, items and splits that the published Wave 1 manifests hold', async () => {
    const readme = await readFile(readmeFile, 'utf8');
    const { recipes, splits } = await manifestTotals();
    const items = [...recipes.values()].reduce((sum, total) => sum + total.items, 0);
    const stated =
      /Wave 1 measures (\d+) recipes on public datasets that people labeled: ([\d,]+) items, ([\d,]+) for development and ([\d,]+) for holdout/.exec(
        readme,
      );
    expect(stated, 'the first sentence of the Wave 1 section').not.toBeNull();
    expect(stated?.slice(1)).toEqual([
      String(recipes.size),
      formatted(items),
      formatted(splits.get('development') ?? 0),
      formatted(splits.get('holdout') ?? 0),
    ]);
  });

  it('keeps Wave 2 recipes, items and splits separate from the Wave 1 totals and prices', async () => {
    const readme = await readFile(readmeFile, 'utf8');
    const { recipes, splits } = await manifestTotals(2);
    const items = [...recipes.values()].reduce((sum, total) => sum + total.items, 0);
    const stated =
      /Wave 2 measures (\d+) recipes on ([\d,]+) items: ([\d,]+) for development and ([\d,]+) for holdout/.exec(
        readme,
      );
    expect(stated, 'the first sentence of the Wave 2 section').not.toBeNull();
    expect(stated?.slice(1)).toEqual([
      String(recipes.size),
      formatted(items),
      formatted(splits.get('development') ?? 0),
      formatted(splits.get('holdout') ?? 0),
    ]);
    const wave1 = await manifestTotals(1);
    expect([...recipes.keys()].some((recipe) => wave1.recipes.has(recipe))).toBe(false);
  });

  it('prices the calls of each recipe at the cost per call of the pilot', async () => {
    const readme = (await readFile(readmeFile, 'utf8')).split('## Wave 2')[0] ?? '';
    const { recipes } = await manifestTotals();
    const pilot =
      /The pilot \((\d+) calls[^)]*\) cost USD ([\d.]+) on DeepSeek and USD ([\d.]+) on Haiku/.exec(
        readme,
      );
    expect(pilot, 'the cost of the pilot').not.toBeNull();
    const [pilotCalls = 0, pilotDeepSeek = 0, pilotHaiku = 0] = (pilot?.slice(1) ?? []).map(Number);
    const dollars = (count: number) =>
      [count * (pilotDeepSeek / pilotCalls), count * (pilotHaiku / pilotCalls)].map(
        (cost) => `$${cost.toFixed(3)}`,
      );

    const rowPattern =
      /^\| `([a-z-]+)`\s+\| ([\d,]+)\s+\| ([\d,]+)\s+\| (\$[\d.]+)\s+\| (\$[\d.]+)\s+\|$/gm;
    const rows = [...readme.matchAll(rowPattern)].map(([, recipe = '', ...cells]) => ({
      recipe,
      cells,
    }));
    expect(rows.map(({ recipe }) => recipe).sort()).toEqual([...recipes.keys()].sort());
    for (const { recipe, cells } of rows) {
      const total = recipes.get(recipe) ?? { items: 0, calls: 0 };
      expect(cells, recipe).toEqual([
        formatted(total.items),
        formatted(total.calls),
        ...dollars(total.calls),
      ]);
    }

    const totalItems = [...recipes.values()].reduce((sum, total) => sum + total.items, 0);
    const totalCalls = [...recipes.values()].reduce((sum, total) => sum + total.calls, 0);
    const wave =
      /^\| \*\*Wave 1\*\*\s+\| ([\d,]+)\s+\| ([\d,]+)\s+\| (\$[\d.]+)\s+\| (\$[\d.]+)\s+\|$/m.exec(
        readme,
      );
    expect(wave, 'the Wave 1 row of the cost table').not.toBeNull();
    expect(wave?.slice(1)).toEqual([
      formatted(totalItems),
      formatted(totalCalls),
      ...dollars(totalCalls),
    ]);
  });
});
