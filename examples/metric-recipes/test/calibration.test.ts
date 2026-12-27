// Calibration with a fake model: the plumbing of the command, not the accuracy of a judge.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { wilson } from '@evalmany/core';
import { canonicalJson, describeValue } from '@evalmany/core/util';
import { describe, expect, it } from 'vitest';
import {
  calibrateRecipes,
  freezeSnapshot,
  type RunReport,
  type Snapshot,
  settingsFrom,
  snapshotOf,
} from '../calibrate.ts';
import {
  checkFixture,
  MAX_REQUEST_BYTES,
  RECIPES,
  type RecipeFixture,
  type RecipeReport,
  readFixtures,
  recipeOf,
} from '../recipes.ts';
import { fakeModel, readSpec, repliesFor, replyFor } from './support.ts';

const loaded = await readFixtures();
const expected = readSpec<{
  labels: Record<string, string>;
  report: { recipes: string[]; reports: unknown[] };
}>('metric-recipes/expected.json');

function fixtureOf(id: string) {
  const found = loaded.find((item) => item.fixture.id === id);
  if (!found) throw new Error(`Missing fixture ${id}`);
  return found.fixture;
}

const bytesOf = (value: unknown) => new TextEncoder().encode(canonicalJson(value)).byteLength;

const SHA256 = /^sha256:[a-f0-9]{64}$/;

/** The labels of the cases of one split of each recipe, as the shared fixture pins them. */
function pinnedLabels(split: string): (boolean | string)[][] {
  return loaded.map(({ fixture }) => {
    const digest = expected.labels[fixture.id] ?? '';
    const choices = recipeOf(fixture.id).labels;
    return fixture.cases.flatMap((item, index): (boolean | string)[] => {
      if (item.split !== split) return [];
      const position = digest.charAt(index);
      if (choices.length === 0) return [position === 'T'];
      return [choices[Number(position)] ?? position];
    });
  });
}

/** Replies with the pinned label of each case, one recipe after the other, in call order. */
function modelFor(split: string) {
  const replies = pinnedLabels(split).flatMap((labels, index) =>
    labels.flatMap((label) => repliesFor(recipeOf(loaded[index]?.fixture.id ?? ''), label)),
  );
  let calls = 0;
  return fakeModel(() => {
    const reply = replies[calls];
    calls += 1;
    if (reply === undefined) throw new Error('Missing pinned label');
    return reply;
  });
}

describe('the snapshot of a freeze', () => {
  it('has a row for each fixture, with the hashes of its template, requests and bytes', async () => {
    const { hashes } = readSpec<{ hashes: Record<string, string> }>('judge-template-hashes.json');
    const snapshot = await snapshotOf(loaded, fakeModel([]), {});
    expect(snapshot.recipes.map(({ id }) => id)).toEqual(RECIPES.map(({ id }) => id));
    for (const [index, row] of snapshot.recipes.entries()) {
      const recipe = RECIPES[index];
      expect(row.template).toBe(`${recipe?.template.id}@${recipe?.template.version}`);
      expect(row.fixtureHash).toBe(loaded[index]?.fixtureHash);
      expect(row.templateHash).toBe(hashes[`${recipe?.template.id}@${recipe?.template.version}`]);
      for (const hash of [row.templateHash, row.requestsHash, row.fixtureHash]) {
        expect(hash).toMatch(SHA256);
      }
    }
  });

  it.each(RECIPES)(
    '$id: calibration sends the requests that the snapshot hashes',
    async ({ id }) => {
      const fixture = fixtureOf(id);
      const hashed = (await checkFixture(fixture)).map((request) => canonicalJson(request));
      const sent: string[] = [];
      const model = fakeModel((request) => {
        sent.push(canonicalJson(request));
        const [first] = recipeOf(id).template.labels ?? [];
        return first === undefined
          ? { json: { reason: 'r', pass: true } }
          : { json: { reason: 'r', label: first } };
      });
      const snapshot = await snapshotOf([{ fixture, fixtureHash: 'x' }], model, {});
      for (const split of ['development', 'holdout'] as const) {
        await calibrateRecipes([{ fixture, fixtureHash: 'x' }], model, snapshot, { mode: split });
      }
      expect(sent.sort()).toEqual(hashed.sort());
    },
  );

  it('changes with a rubric, a selected field and a temperature, and not with an unselected field', async () => {
    const original = loaded.find((item) => item.fixture.id === 'answer-relevance');
    if (!original) throw new Error('Missing fixture');
    const hashOf = async (change: (copy: RecipeFixture) => void, settings = {}) => {
      const fixture = structuredClone(original.fixture);
      change(fixture);
      const { recipes } = await snapshotOf([{ ...original, fixture }], fakeModel([]), settings);
      return recipes[0];
    };
    const base = await hashOf(() => undefined);
    const rubric = await hashOf((copy) => {
      copy.rubric += ' Be strict.';
    });
    const selected = await hashOf((copy) => {
      const [first] = copy.cases;
      if (first) first.output.answer = `${first.output.answer} (edited)`;
    });
    const unselected = await hashOf((copy) => {
      const [first] = copy.cases;
      if (first) first.rationale = 'Another rationale.';
    });
    const warm = await hashOf(() => undefined, { temperature: 0.2 });
    expect(unselected).toEqual(base);
    for (const changed of [rubric, selected, warm]) {
      expect(changed?.requestsHash).not.toBe(base?.requestsHash);
      expect(changed?.templateHash).toBe(base?.templateHash);
    }
  });

  it('is refused by a holdout run when what the judge sends changed, with the fixture bytes the same', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'evalmany-metric-freeze-'));
    try {
      const file = join(directory, 'freeze.json');
      const snapshot = await snapshotOf(loaded, fakeModel([]), {});
      await freezeSnapshot(snapshot, 'development', file);
      await freezeSnapshot(snapshot, 'holdout', file);
      const changedSelection = structuredClone(loaded);
      const changed = changedSelection.find((item) => item.fixture.id === 'answer-relevance');
      const first = changed?.fixture.cases[0];
      if (!first) throw new Error('Missing case');
      first.evalCase.input.question = `${first.evalCase.input.question} Why?`;
      const selection = await snapshotOf(changedSelection, fakeModel([]), {});
      await expect(freezeSnapshot(selection, 'holdout', file)).rejects.toThrow(
        'do not tune on holdout',
      );
      const warm = await snapshotOf(loaded, fakeModel([]), { temperature: 0.2 });
      await expect(freezeSnapshot(warm, 'holdout', file)).rejects.toThrow('do not tune on holdout');
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('requires a freeze before holdout and refuses a changed model, settings, template, requests or fixture', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'evalmany-metric-freeze-'));
    try {
      const file = join(directory, 'freeze.json');
      const snapshot = await snapshotOf(loaded, fakeModel([]), {});
      await expect(freezeSnapshot(snapshot, 'holdout', file)).rejects.toThrow();
      await freezeSnapshot(snapshot, 'development', file);
      await freezeSnapshot(snapshot, 'holdout', file);
      const changes: Snapshot[] = [
        { ...snapshot, model: 'different:model' },
        { ...snapshot, settings: { temperature: 0.2 } },
        ...(['template', 'templateHash', 'requestsHash', 'fixtureHash'] as const).map((field) => ({
          ...snapshot,
          recipes: snapshot.recipes.map((row, index) =>
            index === 0 ? { ...row, [field]: 'changed' } : row,
          ),
        })),
      ];
      for (const changed of changes) {
        await expect(freezeSnapshot(changed, 'holdout', file)).rejects.toThrow(
          'do not tune on holdout',
        );
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('is made from a check that never calls the supplied model', async () => {
    const model = fakeModel([]);
    const [first, ...rest] = loaded;
    if (!first) throw new Error('Missing fixture');
    const broken = structuredClone(first);
    const [item] = broken.fixture.cases;
    if (item) item.label = 'maybe';
    await expect(snapshotOf([broken, ...rest], model, {})).rejects.toThrow('needs a boolean label');
    expect(model.requests).toEqual([]);
  });
});

describe('settings', () => {
  it.each(RECIPES)(
    '$id sends settings.temperature to its judge, and a null as none',
    async ({ id }) => {
      const fixture = fixtureOf(id);
      for (const request of await checkFixture(fixture, { temperature: 0.2 })) {
        expect(request.temperature).toBe(0.2);
      }
      for (const settings of [{ temperature: null }, {}]) {
        for (const request of await checkFixture(fixture, settings)) {
          expect(request).not.toHaveProperty('temperature');
        }
      }
    },
  );

  it('keeps every kind of flat value, and copies them', () => {
    const settings = {
      text: 'fictional \u{1d11e}',
      count: 2,
      flag: false,
      bad: null,
      '\u{1d11e}': 'named',
    };
    const copy = settingsFrom(settings);
    expect(copy).toEqual(settings);
    expect(copy).not.toBe(settings);
  });

  it.each([
    { name: 'bigint', value: 1n },
    { name: 'set', value: new Set([1]) },
    { name: 'bytes', value: new Uint8Array([1, 2]) },
    { name: 'nested bigint', value: { nested: 1n } },
    { name: 'undefined', value: undefined },
    { name: 'function', value: () => 1 },
    { name: 'symbol', value: Symbol('setting') },
    { name: 'toJSON value', value: { toJSON: () => [] } },
    { name: 'nested object', value: { enabled: true } },
    { name: 'NaN', value: Number.NaN },
    { name: 'lone high surrogate', value: '\ud800' },
    { name: 'lone low surrogate', value: '\udfff' },
  ])('refuses the setting $name', ({ value }) => {
    expect(() => settingsFrom({ providerSetting: value })).toThrow(
      /^settings\.providerSetting must be a well-formed string, finite number, boolean or null, got /,
    );
    if (typeof value !== 'function') {
      expect(() => settingsFrom({ providerSetting: value })).toThrow(`got ${describeValue(value)}`);
    }
  });

  it.each([
    {
      name: 'symbol key',
      settings: () => ({ [Symbol('hidden')]: 'hidden' }),
      message: 'settings keys must be well-formed strings, got Symbol(hidden)',
    },
    {
      name: 'lone surrogate key',
      settings: () => ({ '\ud800': 'hidden' }),
      message: 'settings keys must be well-formed strings, got "\\ud800"',
    },
    {
      name: 'non-enumerable value',
      settings: () => Object.defineProperty({}, 'hidden', { value: 1 }),
      message: 'settings.hidden must be enumerable',
    },
    {
      name: 'toJSON that is not enumerable',
      settings: () => Object.defineProperty({}, 'toJSON', { value: () => [] }),
      message: 'settings.toJSON must be enumerable',
    },
    {
      name: 'toJSON hook',
      settings: () => ({ toJSON: () => [] }),
      message: 'settings.toJSON must be a well-formed string',
    },
    { name: 'array', settings: () => [], message: 'settings must be a JSON object' },
  ])('refuses a $name', ({ settings, message }) => {
    expect(() => settingsFrom(settings())).toThrow(message);
  });
});

describe('the request limit', () => {
  it.each(RECIPES)(
    '$id accepts a request of exactly 65,536 bytes, whole, and refuses one byte more',
    async ({ id }) => {
      const fixture = structuredClone(fixtureOf(id));
      const largest = Math.max(...(await checkFixture(fixture)).map(bytesOf));
      const padding = MAX_REQUEST_BYTES - largest;
      fixture.rubric += 'é'.repeat(Math.floor(padding / 2)) + 'x'.repeat(padding % 2);
      const requests = await checkFixture(fixture);
      expect(Math.max(...requests.map(bytesOf))).toBe(MAX_REQUEST_BYTES);
      for (const request of requests)
        expect(request.messages[0]?.content).toContain(fixture.rubric);
      fixture.rubric += 'x';
      await expect(checkFixture(fixture)).rejects.toThrow(
        new RegExp(
          `^${id}: ${id}-\\d+(::[\\w-]+)? request has 65537 UTF-8 bytes \\(limit 65536\\)$`,
        ),
      );
    },
  );
});

describe('calibrating the recipes', () => {
  it('saves a complete report, with the verdict of each target and the result of each case', async () => {
    const model = modelFor('development');
    const snapshot = await snapshotOf(loaded, model, {});
    const done: RecipeReport[] = [];
    const report = await calibrateRecipes(
      loaded,
      model,
      snapshot,
      { mode: 'development' },
      (item) => done.push(item),
    );
    expect(report.complete).toBe(true);
    expect(report.split).toBe('development');
    expect(report.recipes).toEqual(snapshot.recipes);
    expect(report.reports).toEqual(done);
    expect(report.reports.map(({ id }) => id)).toEqual(RECIPES.map(({ id }) => id));
    for (const item of report.reports) {
      const fixture = fixtureOf(item.id);
      const count = fixture.cases.filter((row) => row.split === 'development').length;
      expect(item).toMatchObject({
        n: count,
        agreement: 1,
        kappa: 1,
        disagreements: [],
        errors: [],
      });
      expect(item.results).toHaveLength(count);
      expect(item.replyModels).toEqual(['fake-model-1']);
      // The identity that the scores carry in `data.judge`: an eval can check that it ran this judge.
      const { template } = recipeOf(item.id);
      expect(item.judge).toEqual({
        template: `${template.id}@${template.version}`,
        model: 'fake:judge',
        promptHash: expect.stringMatching(SHA256),
        settingsHash: expect.stringMatching(SHA256),
        promptSource: 'built-in',
      });
      expect(item.agreementInterval).toEqual(wilson(count, count));
      const turns = RECIPES.find((recipe) => recipe.id === item.id)?.project !== undefined;
      expect(item.coverage !== undefined).toBe(turns);
      if (item.coverage) {
        expect(item.coverage.expected).toBe(count);
        expect(item.coverage.scored).toBe(count);
        expect(item.coverage.targets).toEqual(
          fixture.cases
            .filter((row) => row.split === 'development')
            .map((row) => ({
              parentCaseId: row.evalCase.id,
              turnId: row.evalCase.input.targetTurnId,
              caseId: `${row.evalCase.id}::${row.evalCase.input.targetTurnId}`,
              verdict: row.label,
            })),
        );
      }
    }
  });

  it('refuses an empty list of fixtures, which would give an empty report that counts as complete', async () => {
    const model = fakeModel([]);
    const snapshot: Snapshot = { model: model.id, settings: {}, recipes: [] };
    await expect(snapshotOf([], model, {})).rejects.toThrow('fixtures must be a nonempty array');
    await expect(calibrateRecipes([], model, snapshot, { mode: 'development' })).rejects.toThrow(
      'fixtures must be a nonempty array',
    );
    expect(model.requests).toEqual([]);
  });

  it('requires all n and zero errors, and does not turn an outage into disagreement', async () => {
    const model = fakeModel(() => ({ json: { reason: 'unreadable', pass: 'yes' } }));
    const snapshot = await snapshotOf(loaded, model, {});
    const report = await calibrateRecipes(loaded, model, snapshot, { mode: 'holdout' });
    expect(report.complete).toBe(false);
    expect(
      report.reports.every(
        (item) =>
          item.n === 0 &&
          item.errors.length ===
            fixtureOf(item.id).cases.filter((row) => row.split === 'holdout').length,
      ),
    ).toBe(true);
    expect(report.reports.every((item) => item.disagreements.length === 0)).toBe(true);
    expect(report.reports.every((item) => item.results.length === 0)).toBe(true);
    // No score, so no judge to name; the interval of no case is the whole range.
    expect(report.reports.every((item) => item.judge === null)).toBe(true);
    for (const item of report.reports) expect(item.agreementInterval).toEqual(wilson(0, 0));
    for (const item of report.reports.filter((entry) => entry.coverage)) {
      expect(item.coverage).toMatchObject({ expected: 6, scored: 0 });
      expect(item.coverage?.targets.every((target) => target.verdict === null)).toBe(true);
    }
  });

  it('reports the verdict of each target apart, without averaging decisions', async () => {
    const model = fakeModel((request) =>
      request.jsonSchema?.name === 'context-sufficiency' ? replyFor('sufficient') : replyFor(false),
    );
    const snapshot = await snapshotOf(loaded, model, {});
    const report = await calibrateRecipes(loaded, model, snapshot, { mode: 'development' });
    for (const item of report.reports.filter((entry) => entry.coverage)) {
      expect(item.coverage).toMatchObject({ expected: 6, scored: 6 });
      expect(item.coverage?.targets.every((target) => target.verdict === false)).toBe(true);
      expect(item.disagreements.length).toBe(3);
    }
  });

  it('has the same shape as the report that the shared fixture pins, with disagreements and an error', async () => {
    const picked = loaded.filter(({ fixture }) => expected.report.recipes.includes(fixture.id));
    const labels = picked.map(({ fixture }) =>
      fixture.cases.filter((item) => item.split === 'development').map((item) => item.label),
    );
    const classes = picked.map(({ fixture }) => recipeOf(fixture.id).template.labels ?? []);
    let calls = 0;
    const model = fakeModel(() => {
      const recipe = Math.floor(calls / 6);
      const position = calls % 6;
      calls += 1;
      if (position === 1) throw new Error('offline model exception');
      const human = labels[recipe]?.[position];
      if (human === undefined) throw new Error('Missing label');
      const choices = classes[recipe] ?? [];
      const next = choices[(choices.indexOf(String(human)) + 1) % choices.length];
      const other = typeof human === 'boolean' ? !human : next;
      return replyFor(position === 0 ? (other as boolean | string) : human);
    });
    const snapshot = await snapshotOf(picked, model, {});
    const report: RunReport = await calibrateRecipes(picked, model, snapshot, {
      mode: 'development',
    });
    expect(JSON.parse(JSON.stringify(report.reports))).toEqual(expected.report.reports);
  });
});
