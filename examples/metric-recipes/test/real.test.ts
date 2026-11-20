// The rules of a fixture with the marker `real`, the folders that hold such fixtures, and the cases
// of the pilot. The fixtures here are invented text: no dataset, no model call.
import { createHash } from 'node:crypto';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  checkFixture,
  type LoadedRecipe,
  PILOT_CASES,
  PILOT_RECIPES,
  pilotCases,
  pilotFixtures,
  type RecipeCase,
  type RecipeFixture,
  readFixtureFolders,
  readFixtures,
  recipeOf,
  type Split,
} from '../recipes.ts';
import { realFixture } from './support.ts';

const specDirectory = new URL('../../../spec/fixtures/metric-recipes/', import.meta.url);

/** The case at `index` among the cases of one split. */
function caseAt(fixture: RecipeFixture, split: Split, index: number): RecipeCase {
  const item = fixture.cases.filter((candidate) => candidate.split === split)[index];
  if (item === undefined) throw new Error(`no ${split} case ${index}`);
  return item;
}

const metadataOf = (item: RecipeCase) => item.evalCase.metadata as Record<string, unknown>;

/** Removes the first case of a split. */
function dropOne(fixture: RecipeFixture, split: Split): void {
  fixture.cases.splice(fixture.cases.indexOf(caseAt(fixture, split, 0)), 1);
}

/** Runs `body` with `count` folders that exist, and removes them after it. */
async function inFolders(count: number, body: (folders: string[]) => Promise<void>) {
  const folders: string[] = [];
  try {
    for (let index = 0; index < count; index += 1) {
      folders.push(await mkdtemp(join(tmpdir(), 'trialkit-real-')));
    }
    await body(folders);
  } finally {
    for (const folder of folders) await rm(folder, { recursive: true, force: true });
  }
}

/** Writes a fixture as its recipe names the file; returns the bytes that it wrote. */
async function writeFixtureFile(folder: string, fixture: RecipeFixture): Promise<string> {
  const text = `${JSON.stringify(fixture, null, 2)}\n`;
  const name = `${fixture.id}.v${recipeOf(fixture.id).template.version}.json`;
  await writeFile(join(folder, name), text);
  return text;
}

const sha256 = (text: string) => `sha256:${createHash('sha256').update(text).digest('hex')}`;

describe('the rules of a real fixture', () => {
  it.each(['faithfulness', 'context-sufficiency', 'answer-relevance'])(
    'accepts %s with 30 cases in each split, and sends one request for each case',
    async (id) => {
      const requests = await checkFixture(realFixture(id));
      expect(requests).toHaveLength(60 * recipeOf(id).calls);
    },
  );

  it('has no rule for the number of cases of a split beyond 20, and none for the share of a label', async () => {
    // 20 is the least, and a split may have more.
    await expect(checkFixture(realFixture('faithfulness', { perSplit: 20 }))).resolves.toHaveLength(
      40,
    );
    // 40 cases of which 30 are passes: neither the six nor the three and three of a shipped fixture.
    const skewed = realFixture('faithfulness', { perSplit: 40, label: (index) => index < 30 });
    await expect(checkFixture(skewed)).resolves.toHaveLength(80);
    // A recipe with three labels, in a split that has two of them.
    const two = realFixture('context-sufficiency', {
      label: (index) => (index < 25 ? 'sufficient' : 'insufficient'),
    });
    await expect(checkFixture(two)).resolves.toHaveLength(60);
  });

  it('keeps the rules of a shipped fixture for a fixture without the marker', async () => {
    const unmarked = realFixture('faithfulness');
    delete unmarked.real;
    await expect(checkFixture(unmarked)).rejects.toThrow(
      'faithfulness: expected 6 development cases',
    );
    await expect(checkFixture(realFixture('faithfulness'))).resolves.toHaveLength(60);
  });

  type Refusal = [why: string, change: (fixture: RecipeFixture) => void, error: string];
  const set = (fixture: RecipeFixture, value: unknown) => {
    Object.assign(fixture, { real: value });
  };
  const refusals: Refusal[] = [
    [
      'the marker is false',
      (f) => set(f, false),
      'faithfulness: real must be true or absent, got false',
    ],
    [
      'the marker is null',
      (f) => set(f, null),
      'faithfulness: real must be true or absent, got null',
    ],
    ['the marker is 1', (f) => set(f, 1), 'faithfulness: real must be true or absent, got 1'],
    ['the marker is the text "true"', (f) => set(f, 'true'), 'got "true"'],
    [
      'a case has a split that is no split',
      (f) => {
        Object.assign(caseAt(f, 'development', 0), { split: 'dev' });
      },
      'faithfulness: faithfulness-development-0 split must be "development" or "holdout", got "dev"',
    ],
    [
      'the development split has 19 cases',
      (f) => dropOne(f, 'development'),
      'faithfulness: expected at least 20 development cases, got 19',
    ],
    [
      'the holdout split has 19 cases',
      (f) => dropOne(f, 'holdout'),
      'faithfulness: expected at least 20 holdout cases, got 19',
    ],
    [
      'the development split has one human label',
      (f) => {
        for (const item of f.cases) if (item.split === 'development') item.label = true;
      },
      'faithfulness: the development cases need at least two different human labels',
    ],
    [
      'the holdout split has one human label',
      (f) => {
        for (const item of f.cases) if (item.split === 'holdout') item.label = false;
      },
      'faithfulness: the holdout cases need at least two different human labels',
    ],
    [
      'a case has no metadata',
      (f) => {
        delete caseAt(f, 'development', 3).evalCase.metadata;
      },
      'faithfulness: faithfulness-development-3 metadata must be an object',
    ],
    [
      'the metadata is a list',
      (f) => {
        Object.assign(caseAt(f, 'holdout', 2).evalCase, { metadata: ['dataset'] });
      },
      'faithfulness: faithfulness-holdout-2 metadata must be an object',
    ],
    ...(['dataset', 'revision', 'license', 'attribution', 'group', 'mapping'] as const).flatMap(
      (key): Refusal[] => [
        [
          `the metadata lacks ${key}`,
          (f) => {
            delete metadataOf(caseAt(f, 'development', 1))[key];
          },
          `faithfulness: faithfulness-development-1 metadata.${key} must be a nonblank string`,
        ],
        [
          `${key} is blank`,
          (f) => {
            metadataOf(caseAt(f, 'holdout', 1))[key] = ' \t';
          },
          `faithfulness: faithfulness-holdout-1 metadata.${key} must be a nonblank string`,
        ],
        [
          `${key} is a number`,
          (f) => {
            metadataOf(caseAt(f, 'holdout', 4))[key] = 7;
          },
          `faithfulness: faithfulness-holdout-4 metadata.${key} must be a nonblank string`,
        ],
      ],
    ),
    [
      'a group is in both splits',
      (f) => {
        const group = metadataOf(caseAt(f, 'development', 0))['group'];
        metadataOf(caseAt(f, 'holdout', 0))['group'] = group;
      },
      'faithfulness: group "source-development-0" of dataset "example-set" is in both splits (cases faithfulness-development-0 and faithfulness-holdout-0)',
    ],
    [
      'the metadata holds a nested value',
      (f) => {
        metadataOf(caseAt(f, 'development', 5))['nested'] = { deep: true };
      },
      'faithfulness: faithfulness-development-5 metadata.nested must be a string, a finite number or a boolean, got {"deep":true}',
    ],
    [
      'a label is no boolean',
      (f) => {
        Object.assign(caseAt(f, 'development', 2), { label: 'yes' });
      },
      'faithfulness: faithfulness-development-2 needs a boolean label',
    ],
    [
      'a request has more than 65,536 bytes',
      (f) => {
        const item = caseAt(f, 'holdout', 6);
        item.output.answer = 'x'.repeat(70_000);
      },
      'faithfulness: faithfulness-holdout-6 request has',
    ],
  ];

  it.each(refusals)('refuses a fixture when %s', async (_why, change, error) => {
    const fixture = realFixture('faithfulness', { perSplit: 20 });
    change(fixture);
    const failure = await checkFixture(fixture).then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect(failure, 'the fixture must be refused').toBeInstanceOf(Error);
    expect((failure as Error).message).toContain(error);
  });

  it('accepts the same group text in two datasets', async () => {
    const fixture = realFixture('faithfulness');
    const group = metadataOf(caseAt(fixture, 'development', 0))['group'];
    const other = caseAt(fixture, 'holdout', 0);
    metadataOf(other)['group'] = group;
    metadataOf(other)['dataset'] = 'another-set';
    await expect(checkFixture(fixture)).resolves.toHaveLength(60);
  });

  it('accepts cases of one group in one split', async () => {
    const fixture = realFixture('faithfulness');
    metadataOf(caseAt(fixture, 'holdout', 1))['group'] = metadataOf(caseAt(fixture, 'holdout', 0))[
      'group'
    ];
    await expect(checkFixture(fixture)).resolves.toHaveLength(60);
  });

  it.each([
    [
      'the marker before the counts',
      (f: RecipeFixture) => {
        set(f, false);
        dropOne(f, 'development');
      },
      'real must be true or absent',
    ],
    [
      'the counts before the labels',
      (f: RecipeFixture) => {
        dropOne(f, 'development');
        for (const item of f.cases) if (item.split === 'development') item.label = true;
      },
      'expected at least 20 development cases, got 19',
    ],
    [
      'the labels before the cases',
      (f: RecipeFixture) => {
        for (const item of f.cases) if (item.split === 'development') item.label = true;
        delete caseAt(f, 'holdout', 0).evalCase.metadata;
      },
      'the development cases need at least two different human labels',
    ],
    [
      'the label of a case before its provenance',
      (f: RecipeFixture) => {
        const item = caseAt(f, 'development', 4);
        Object.assign(item, { label: 'yes' });
        delete item.evalCase.metadata;
      },
      'faithfulness-development-4 needs a boolean label',
    ],
    [
      'the provenance of a later case before a group of an earlier one',
      (f: RecipeFixture) => {
        metadataOf(caseAt(f, 'holdout', 0))['group'] = metadataOf(caseAt(f, 'development', 0))[
          'group'
        ];
        delete metadataOf(caseAt(f, 'holdout', 9))['dataset'];
      },
      'faithfulness-holdout-9 metadata.dataset must be a nonblank string',
    ],
  ])('reports %s', async (_order, change, error) => {
    const fixture = realFixture('faithfulness', { perSplit: 20 });
    change(fixture);
    await expect(checkFixture(fixture)).rejects.toThrow(error);
  });
});

describe('folders of fixtures', () => {
  it('reads a folder of real fixtures that has some of the recipes, in the order of the table', async () => {
    await inFolders(1, async ([folder]) => {
      const directory = folder as string;
      // Written out of order on purpose.
      const sufficiency = await writeFixtureFile(directory, realFixture('context-sufficiency'));
      const faithfulness = await writeFixtureFile(directory, realFixture('faithfulness'));
      const loaded = await readFixtures(pathToFileURL(`${directory}/`));
      expect(loaded.map(({ fixture }) => fixture.id)).toEqual([
        'faithfulness',
        'context-sufficiency',
      ]);
      expect(loaded.map(({ fixtureHash }) => fixtureHash)).toEqual([
        sha256(faithfulness),
        sha256(sufficiency),
      ]);
    });
  });

  it('refuses a folder that has real and fictional fixtures', async () => {
    await inFolders(1, async ([folder]) => {
      const directory = folder as string;
      await writeFixtureFile(directory, realFixture('faithfulness'));
      const shipped = JSON.parse(
        await readFile(new URL('answer-relevance.v1.json', specDirectory), 'utf8'),
      ) as RecipeFixture;
      await writeFixtureFile(directory, shipped);
      await expect(readFixtures(pathToFileURL(`${directory}/`))).rejects.toThrow(
        'A folder holds real fixtures (faithfulness.v1.json) and fictional fixtures (answer-relevance.v1.json)',
      );
    });
  });

  it('refuses a folder without the marker that lacks the file of a recipe', async () => {
    await inFolders(1, async ([folder]) => {
      const directory = folder as string;
      await cp(specDirectory, directory, { recursive: true });
      await rm(join(directory, 'faithfulness.v1.json'));
      await rm(join(directory, 'turn-relevance.v1.json'));
      await expect(readFixtures(pathToFileURL(`${directory}/`))).rejects.toThrow(
        'Missing fixture files: faithfulness.v1.json, turn-relevance.v1.json',
      );
    });
  });

  it('reads the folders of one run together, and refuses a recipe that is in two of them', async () => {
    await inFolders(3, async ([first, second, third]) => {
      const folders = [first, second, third] as string[];
      await writeFixtureFile(folders[0] as string, realFixture('context-sufficiency'));
      await writeFixtureFile(folders[1] as string, realFixture('faithfulness'));
      await writeFixtureFile(folders[2] as string, realFixture('faithfulness'));
      const loaded = await readFixtureFolders([folders[0] as string, folders[1] as string]);
      expect(loaded.map(({ fixture }) => fixture.id)).toEqual([
        'faithfulness',
        'context-sufficiency',
      ]);
      await expect(
        readFixtureFolders([folders[1] as string, folders[2] as string]),
      ).rejects.toThrow(
        `The recipe faithfulness is in two folders: ${folders[1]} and ${folders[2]}`,
      );
    });
  });
});

describe('the pilot', () => {
  const labelsOf = (cases: readonly RecipeCase[]) => cases.map(({ label }) => label);

  it('takes the cases of each label in rounds: 10 passes and 10 failures of a verdict recipe', () => {
    const fixture = realFixture('faithfulness', { label: (index) => index % 3 !== 0 });
    const chosen = pilotCases(recipeOf('faithfulness'), fixture.cases);
    expect(chosen).toHaveLength(PILOT_CASES);
    expect(labelsOf(chosen).filter((label) => label === true)).toHaveLength(10);
    expect(labelsOf(chosen).filter((label) => label === false)).toHaveLength(10);
    // The first ten of each label, in file order.
    const development = fixture.cases.filter((item) => item.split === 'development');
    const expected = [
      ...development.filter((item) => item.label === true).slice(0, 10),
      ...development.filter((item) => item.label === false).slice(0, 10),
    ].sort((a, b) => fixture.cases.indexOf(a) - fixture.cases.indexOf(b));
    expect(chosen).toEqual(expected);
  });

  it('takes 7, 7 and 6 cases of a recipe with three labels, the first labels first', () => {
    const recipe = recipeOf('context-sufficiency');
    const fixture = realFixture('context-sufficiency');
    const chosen = pilotCases(recipe, fixture.cases);
    const [first, second, third] = recipe.labels;
    const count = (label: string | undefined) =>
      chosen.filter((item) => item.label === label).length;
    expect([count(first), count(second), count(third)]).toEqual([7, 7, 6]);
  });

  it('takes all of a label that has fewer cases than its round, and fills up with the others', () => {
    const fixture = realFixture('faithfulness', { label: (index) => index < 5 });
    const chosen = pilotCases(recipeOf('faithfulness'), fixture.cases);
    expect(chosen).toHaveLength(PILOT_CASES);
    expect(labelsOf(chosen).filter((label) => label === true)).toHaveLength(5);
    expect(labelsOf(chosen).filter((label) => label === false)).toHaveLength(15);
  });

  it('takes development cases only', () => {
    const chosen = pilotCases(recipeOf('faithfulness'), realFixture('faithfulness').cases);
    expect(new Set(chosen.map(({ split }) => split))).toEqual(new Set(['development']));
  });

  const loadedOf = (...ids: string[]): LoadedRecipe[] =>
    ids.map((id) => ({ fixture: realFixture(id), fixtureHash: 'x' }));

  it('keeps the three recipes of the pilot from the folders, in the order given', () => {
    const chosen = pilotFixtures(
      loadedOf('faithfulness', 'answer-relevance', 'context-sufficiency', 'citation-grounding'),
    );
    expect(chosen.map(({ fixture }) => fixture.id)).toEqual([
      'faithfulness',
      'context-sufficiency',
      'citation-grounding',
    ]);
    expect([...PILOT_RECIPES].sort()).toEqual(chosen.map(({ fixture }) => fixture.id).sort());
  });

  it('refuses folders that lack a recipe of the pilot, and names the missing ones', () => {
    expect(() => pilotFixtures(loadedOf('faithfulness', 'answer-relevance'))).toThrow(
      'pilot needs a fixture of each of faithfulness, citation-grounding, context-sufficiency; missing: citation-grounding, context-sufficiency',
    );
  });

  it('refuses a recipe with fewer than 20 development cases', () => {
    const fixtures: LoadedRecipe[] = [
      { fixture: realFixture('faithfulness', { perSplit: 19 }), fixtureHash: 'x' },
      ...loadedOf('citation-grounding', 'context-sufficiency'),
    ];
    expect(() => pilotFixtures(fixtures)).toThrow(
      'pilot needs 20 development cases of faithfulness, found 19',
    );
  });
});
