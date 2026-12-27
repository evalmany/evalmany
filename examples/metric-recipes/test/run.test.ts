// How a run is made: the options of the command, the calls at the same time, and the pilot. A fake
// model answers, so nothing here calls a provider.
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  calibrateRecipes,
  MAX_CONCURRENCY,
  parseArguments,
  type Snapshot,
  snapshotOf,
} from '../calibrate.ts';
import {
  calibrateRecipe,
  type LoadedRecipe,
  PILOT_CASES,
  pilotCases,
  pilotFixtures,
  recipeOf,
} from '../recipes.ts';
import { type FakeModel, fakeModel, realFixture, replyFor } from './support.ts';

const USAGE = 'Usage: node examples/metric-recipes/calibrate.ts MODEL_MODULE';

/** A folder that exists, for the options that name one. */
async function inFolder(body: (directory: string) => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), 'evalmany-run-'));
  try {
    await body(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

describe('the options of the command', () => {
  it('reads a run of development or holdout with its freeze, and the defaults of the options', () => {
    expect(parseArguments(['judge.mjs', 'development', 'freeze.json', 'report.json'])).toEqual({
      modulePath: 'judge.mjs',
      run: { mode: 'development', concurrency: 1 },
      freezePath: 'freeze.json',
      reportPath: 'report.json',
      fixtures: [],
    });
    expect(parseArguments(['judge.mjs', 'holdout', 'freeze.json', 'report.json']).run.mode).toBe(
      'holdout',
    );
  });

  it('reads a pilot, which has no freeze', () => {
    const args = parseArguments(['judge.mjs', 'pilot', 'report.json']);
    expect(args).toEqual({
      modulePath: 'judge.mjs',
      run: { mode: 'pilot', concurrency: 1 },
      reportPath: 'report.json',
      fixtures: [],
    });
    expect('freezePath' in args).toBe(false);
  });

  it('reads the options anywhere among the positional arguments, and several folders', async () => {
    await inFolder(async (directory) => {
      const args = parseArguments([
        '--concurrency',
        '8',
        'judge.mjs',
        '--fixtures',
        directory,
        'holdout',
        'freeze.json',
        '--fixtures',
        tmpdir(),
        'report.json',
      ]);
      expect(args).toMatchObject({
        run: { mode: 'holdout', concurrency: 8 },
        freezePath: 'freeze.json',
        reportPath: 'report.json',
        fixtures: [directory, tmpdir()],
      });
    });
  });

  it.each(['1', '8', '32', '08', '008'])('accepts --concurrency %s', (text) => {
    const { run } = parseArguments(['m', 'pilot', 'r', '--concurrency', text]);
    expect(run.concurrency).toBe(Number(text));
    expect(Number(text)).toBeLessThanOrEqual(MAX_CONCURRENCY);
  });

  it.each(['0', '33', '100', '-1', '1.5', 'abc', '', '٣', '+4', ' 4', '1e1', '0004', '4 '])(
    'refuses --concurrency %j',
    (text) => {
      expect(() => parseArguments(['m', 'pilot', 'r', '--concurrency', text])).toThrow(
        `--concurrency must be an integer from 1 to ${MAX_CONCURRENCY}, got ${JSON.stringify(text)}`,
      );
    },
  );

  it.each([
    [['m', 'pilot', 'r', '--concurrency'], '--concurrency needs a value'],
    [['m', 'pilot', 'r', '--fixtures'], '--fixtures needs a value'],
    [['m', 'pilot', 'r', '--fixtures', '--concurrency', '2'], '--fixtures needs a value'],
    [
      ['m', 'pilot', 'r', '--concurrency', '2', '--concurrency', '3'],
      '--concurrency is given twice',
    ],
    [['m', 'pilot', 'r', '--fast'], 'Unknown option "--fast"'],
    [['m', 'pilot', 'r', '--concurrency=4'], 'Unknown option "--concurrency=4"'],
  ])('refuses the arguments %j: %s', (argv, message) => {
    expect(() => parseArguments(argv)).toThrow(message);
  });

  it('refuses a folder option that names no folder, and a file', async () => {
    await inFolder(async (directory) => {
      const file = join(directory, 'file.json');
      await writeFile(file, '{}');
      for (const bad of [file, join(directory, 'missing')]) {
        expect(() => parseArguments(['m', 'pilot', 'r', '--fixtures', bad])).toThrow(
          `--fixtures must name a folder, got ${JSON.stringify(bad)}`,
        );
      }
    });
  });

  it.each([
    [[]],
    [['m']],
    [['m', 'development']],
    [['m', 'development', 'freeze.json']],
    [['m', 'development', 'freeze.json', 'report.json', 'extra']],
    [['m', 'pilot']],
    [['m', 'pilot', 'freeze.json', 'report.json']],
    [['m', 'both', 'report.json']],
  ])('prints the usage for the arguments %j', (argv) => {
    expect(() => parseArguments(argv)).toThrow(USAGE);
    expect(() => parseArguments(argv)).toThrow(
      'Options: --fixtures DIR (can repeat), --concurrency N',
    );
  });

  it('checks the options before the positional arguments: an unknown option wins over the usage', () => {
    expect(() => parseArguments(['m', 'both', '--fast'])).toThrow('Unknown option "--fast"');
  });
});

/** A model that tells how many calls were open at once. It yields to the event loop, no timer. */
function trackedModel(): { model: FakeModel; peak: () => number } {
  let open = 0;
  let peak = 0;
  const model = fakeModel(async () => {
    open += 1;
    peak = Math.max(peak, open);
    await new Promise<void>((done) => setImmediate(done));
    open -= 1;
    return replyFor(true);
  });
  return { model, peak: () => peak };
}

describe('the calls at the same time', () => {
  const fixture = realFixture('faithfulness');

  it.each([
    [undefined, 1],
    [1, 1],
    [3, 3],
    [8, 8],
  ])(
    'makes %s calls at the same time at most, and reaches it with 30 cases',
    async (concurrency, peak) => {
      const { model, peak: reached } = trackedModel();
      const report = await calibrateRecipe(
        fixture,
        model,
        {},
        { mode: 'development', concurrency },
      );
      expect(report.n).toBe(30);
      expect(reached()).toBe(peak);
    },
  );

  it('keeps the results in the order of the cases when a later case answers first', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((done) => {
      release = done;
    });
    let calls = 0;
    const model = fakeModel(async () => {
      calls += 1;
      // The first call waits for the second to finish.
      if (calls === 1) await gate;
      else if (calls === 2) release();
      return replyFor(true);
    });
    const report = await calibrateRecipe(
      fixture,
      model,
      {},
      { mode: 'development', concurrency: 2 },
    );
    const ids = fixture.cases
      .filter((item) => item.split === 'development')
      .map((item) => item.evalCase.id);
    expect(report.results.map((result) => result.caseId)).toEqual(ids);
    expect(report.complete).toBe(true);
  });

  it('gives the same report at one call and at eight', async () => {
    const one = await calibrateRecipe(fixture, trackedModel().model, {}, { mode: 'holdout' });
    const eight = await calibrateRecipe(
      fixture,
      trackedModel().model,
      {},
      { mode: 'holdout', concurrency: 8 },
    );
    expect(eight).toEqual(one);
  });
});

describe('a run of the pilot', () => {
  const loaded = (...ids: string[]): LoadedRecipe[] =>
    ids.map((id) => ({ fixture: realFixture(id), fixtureHash: 'x' }));

  function pilotModel() {
    return fakeModel((request) =>
      request.jsonSchema?.name === 'context-sufficiency' ? replyFor('sufficient') : replyFor(true),
    );
  }

  it('grades 20 development cases of each of three recipes, and nothing of holdout', async () => {
    const fixtures = pilotFixtures(
      loaded('faithfulness', 'answer-relevance', 'context-sufficiency', 'citation-grounding'),
    );
    const model = pilotModel();
    const snapshot: Snapshot = await snapshotOf(fixtures, model, {});
    const report = await calibrateRecipes(fixtures, model, snapshot, { mode: 'pilot' });
    expect(report.split).toBe('pilot');
    expect(report.recipes.map(({ id }) => id)).toEqual([
      'faithfulness',
      'context-sufficiency',
      'citation-grounding',
    ]);
    expect(model.requests).toHaveLength(3 * PILOT_CASES);
    for (const item of report.reports) {
      const { fixture } = fixtures.find((entry) => entry.fixture.id === item.id) as LoadedRecipe;
      const expected = pilotCases(recipeOf(item.id), fixture.cases).map((c) => c.evalCase.id);
      expect(item.results.map((result) => result.caseId)).toEqual(expected);
      expect(item.n).toBe(PILOT_CASES);
      expect(item.errors).toEqual([]);
    }
    expect(report.complete).toBe(true);
    for (const request of model.requests) {
      for (const { content } of request.messages) expect(content).not.toContain('holdout');
    }
  });

  it('reports the cost and the reasoning tokens that the replies give', async () => {
    const fixtures = pilotFixtures(
      loaded('faithfulness', 'context-sufficiency', 'citation-grounding'),
    );
    const model = fakeModel((request) => ({
      ...(request.jsonSchema?.name === 'context-sufficiency'
        ? replyFor('sufficient')
        : replyFor(true)),
      usage: { inputTokens: 10, outputTokens: 4, reasoningTokens: 3, cost: 0.001 },
    }));
    const snapshot = await snapshotOf(fixtures, model, {});
    const report = await calibrateRecipes(fixtures, model, snapshot, { mode: 'pilot' });
    for (const item of report.reports) {
      expect(item.usage.inputTokens).toBe(200);
      expect(item.usage.outputTokens).toBe(80);
      expect(item.usage.reasoningTokens).toBe(60);
      expect(item.usage.cost).toBeCloseTo(0.02, 12);
    }
  });
});
