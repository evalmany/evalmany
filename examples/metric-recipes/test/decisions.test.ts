import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fromDecisionFunction } from '@trialkit/core';
import { describe, expect, it } from 'vitest';
import { calibrateRecipes, freezeSnapshot, type Snapshot, snapshotOf } from '../calibrate.ts';
import {
  checkDecisionFixture,
  type RecipeFixture,
  type RecipeReport,
  readFixtures,
} from '../recipes.ts';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const script = join(root, 'examples/metric-recipes/calibrate.ts');
const loaded = await readFixtures();

async function inFolder(body: (directory: string) => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), 'trialkit-decision-calibration-'));
  try {
    await body(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function fixturesAt(directory: string) {
  const folder = join(directory, 'fixtures');
  await mkdir(folder);
  for (const id of ['faithfulness', 'context-sufficiency']) {
    const original = loaded.find((entry) => entry.fixture.id === id)?.fixture as RecipeFixture;
    const fixture = { ...original, real: true, cases: [] as RecipeFixture['cases'] };
    for (const split of ['development', 'holdout'] as const) {
      const rows = original.cases.filter((row) => row.split === split);
      for (let index = 0; index < 20; index += 1) {
        const row = structuredClone(rows[index % rows.length]) as RecipeFixture['cases'][number];
        row.evalCase.id = `${id}-${split}-${index}`;
        row.evalCase.metadata = {
          dataset: 'fake',
          revision: '1',
          license: 'MIT',
          attribution: 'test',
          group: row.evalCase.id,
          mapping: 'test@1',
        };
        fixture.cases.push(row);
      }
    }
    await writeFile(join(folder, `${id}.v1.json`), `${JSON.stringify(fixture)}\n`);
  }
  return folder;
}

async function moduleAt(directory: string, cost = true) {
  const path = join(directory, 'decision.mjs');
  await writeFile(
    path,
    `
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
export const settings = {};
export const decisions = {
  id: 'fake:decision',
  async decide(request) {
    if (!existsSync(new URL('./freeze.json', import.meta.url))) throw new Error('freeze first');
    if (!['dev.json', 'holdout.json'].some(name => {
      const path = new URL(name, import.meta.url);
      return existsSync(path) && readFileSync(path, 'utf8') === '';
    })) throw new Error('reserve report first');
    appendFileSync(new URL('./calls.jsonl', import.meta.url), JSON.stringify(request) + '\\n');
    return {
      model: 'decision-snapshot',
      answers: request.questions.map(q => {
        if (q.kind === 'yesNo') return { kind: q.kind, name: q.name,
          probability: q.name === 'q1' ? 0.75 : 0.65 };
        if (q.kind === 'score') return { kind: q.kind, name: q.name, confidence: 0.6,
          probabilities: q.levels.map((_, i) => i === q.levels.length - 1 ? 0.75 : 0.25 / (q.levels.length - 1)) };
        return { kind: q.kind, name: q.name, confidence: 0.6,
          probabilities: Object.fromEntries(q.options.map((label, i) => [label, i === 1 ? 0.75 : 0.25 / (q.options.length - 1)])) };
      }),
      usage: { inputTokens: 10, outputTokens: 2, reasoningTokens: 1, ${cost ? 'cost: 0.001' : ''} },
    };
  },
};
`,
  );
  return path;
}

function runAt(
  directory: string,
  module: string,
  mode = 'development',
  report = 'dev.json',
  fixtures?: string,
) {
  const result = spawnSync(
    process.execPath,
    [
      script,
      module,
      mode,
      join(directory, 'freeze.json'),
      join(directory, report),
      ...(fixtures ? ['--fixtures', fixtures] : []),
      '--concurrency',
      '3',
    ],
    { cwd: root, encoding: 'utf8', timeout: 120_000 },
  );
  expect(result.error).toBeUndefined();
  return result;
}

async function callsAt(directory: string) {
  const path = join(directory, 'calls.jsonl');
  return existsSync(path)
    ? (await readFile(path, 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line))
    : [];
}

type SavedRecipe = Omit<RecipeReport, 'decisionResults'> & {
  decisionResults: {
    caseId: string;
    questions: { probabilities: Record<string, number>; confidence: number }[];
    confidence: number;
  }[];
};

function expectRecipeReport(row: SavedRecipe, freeze: Snapshot, priced: boolean) {
  expect(row.n).toBe(20);
  expect(row.errors).toEqual([]);
  expect(row.replyModels).toEqual(['decision-snapshot']);
  expect(row.judge).toMatchObject({
    model: 'fake:decision',
    replyModel: 'decision-snapshot',
    questionsHash: freeze.recipes.find((entry) => entry.id === row.id)?.questionsHash,
  });
  expect(row.decisionResults.map(({ caseId }) => caseId)).toEqual(
    row.results.map(({ caseId }) => caseId),
  );
  for (const item of row.decisionResults) {
    expect(item.questions[0]?.probabilities).toEqual(
      row.id === 'faithfulness'
        ? { yes: 0.75, no: 0.25 }
        : { conflicting: 0.125, insufficient: 0.75, sufficient: 0.125 },
    );
    expect(item.confidence).toBe(Math.min(...item.questions.map(({ confidence }) => confidence)));
  }
  // The fake client answers 0.75 and 0.65: the mean 0.7 passes at the default threshold of 0.5.
  const label = row.id === 'faithfulness' ? true : 'insufficient';
  expect(row.results.every(({ judgeLabel }) => judgeLabel === label)).toBe(true);
  expect(row.kappa).toBe(0);
  expect(row.usage).toMatchObject({ inputTokens: 200, outputTokens: 40, reasoningTokens: 20 });
  if (priced) expect(row.usage.cost).toBeCloseTo(0.02, 12);
  else expect(row.usage).not.toHaveProperty('cost');
}

describe('decision recipe calibration', () => {
  it('runs development and holdout, retaining identity, labels, probabilities, confidence and reported usage', async () => {
    await inFolder(async (directory) => {
      const fixtures = await fixturesAt(directory);
      const module = await moduleAt(directory);
      const development = runAt(directory, module, 'development', 'dev.json', fixtures);
      expect(development.status, development.stderr).toBe(0);
      const freeze = JSON.parse(await readFile(join(directory, 'freeze.json'), 'utf8'));
      expect(freeze.decisions).toBe('fake:decision');
      expect(freeze).not.toHaveProperty('model');
      for (const row of freeze.recipes) {
        expect(row.decisionSetVersion).toBe('1');
        expect(row.replyModels).toEqual(['decision-snapshot']);
        for (const field of ['decisionSetHash', 'questionsHash', 'requestsHash']) {
          expect(row[field]).toMatch(/^sha256:[a-f0-9]{64}$/);
        }
      }
      // Missing prices stay unknown, not a fabricated zero or a model price-table estimate.
      await moduleAt(directory, false);
      const holdout = runAt(directory, module, 'holdout', 'holdout.json', fixtures);
      expect(holdout.status, holdout.stderr).toBe(0);
      for (const [name, priced] of [
        ['dev.json', true],
        ['holdout.json', false],
      ] as const) {
        const report = JSON.parse(await readFile(join(directory, name), 'utf8'));
        expect(report.complete).toBe(true);
        expect(report.decisions).toBe('fake:decision');
        expect(report.reports.map((row: { id: string }) => row.id)).toEqual([
          'faithfulness',
          'context-sufficiency',
        ]);
        for (const row of report.reports) {
          expectRecipeReport(row, freeze, priced);
        }
      }
      const calls = await callsAt(directory);
      expect(calls).toHaveLength(80);
      expect(calls[0].state).toMatchObject({
        request: expect.any(String),
        sources: expect.any(Array),
        answer: expect.any(String),
      });
      expect(
        calls.every((request) => !('expected' in request.state || 'label' in request.state)),
      ).toBe(true);
      expect(holdout.stdout).toContain('TPR');
      expect(holdout.stdout).toContain('cost n/a');
    });
  });

  it.each(['decisionSetVersion', 'decisionSetHash', 'questionsHash', 'decisions'])(
    'refuses a changed frozen %s before reservation or calls',
    async (field) => {
      await inFolder(async (directory) => {
        const fixtures = await fixturesAt(directory);
        const module = await moduleAt(directory);
        const development = runAt(directory, module, 'development', 'dev.json', fixtures);
        expect(development.status, development.stderr).toBe(0);
        const path = join(directory, 'freeze.json');
        const frozen = JSON.parse(await readFile(path, 'utf8'));
        if (field === 'decisions') frozen.decisions = 'another:client';
        else frozen.recipes[0][field] = 'changed';
        await writeFile(path, JSON.stringify(frozen));
        const refused = runAt(directory, module, 'holdout', 'holdout.json', fixtures);
        expect(refused.status).not.toBe(0);
        expect(refused.stderr).toContain('do not tune on holdout');
        expect(existsSync(join(directory, 'holdout.json'))).toBe(false);
        expect(await callsAt(directory)).toHaveLength(40);
      });
    },
  );

  it('refuses a changed frozen threshold before reservation or calls', async () => {
    await inFolder(async (directory) => {
      const fixtures = await fixturesAt(directory);
      const module = await moduleAt(directory);
      const development = runAt(directory, module, 'development', 'dev.json', fixtures);
      expect(development.status, development.stderr).toBe(0);
      const path = join(directory, 'freeze.json');
      const frozen = JSON.parse(await readFile(path, 'utf8'));
      frozen.recipes.find((row: { id: string }) => row.id === 'faithfulness').threshold = 0.8;
      await writeFile(path, JSON.stringify(frozen));
      const refused = runAt(directory, module, 'holdout', 'holdout.json', fixtures);
      expect(refused.status).not.toBe(0);
      expect(refused.stderr).toContain(
        "faithfulness: frozen threshold is 0.8 and the judge's is 0.5; do not tune on holdout",
      );
      expect(existsSync(join(directory, 'holdout.json'))).toBe(false);
      expect(await callsAt(directory)).toHaveLength(40);
    });
  });

  it('passes settings.threshold to the verdict judges and pins it in the freeze', async () => {
    const identities: Record<string, { settingsHash: string; threshold: unknown }> = {};
    for (const [name, settings] of [
      ['default', '{}'],
      ['strict', '{ threshold: 0.8 }'],
    ] as const) {
      await inFolder(async (directory) => {
        const fixtures = await fixturesAt(directory);
        const module = await moduleAt(directory);
        await writeFile(
          module,
          (await readFile(module, 'utf8')).replace(
            'export const settings = {};',
            `export const settings = ${settings};`,
          ),
        );
        const run = runAt(directory, module, 'development', 'dev.json', fixtures);
        expect(run.status, run.stderr).toBe(0);
        const freeze = JSON.parse(await readFile(join(directory, 'freeze.json'), 'utf8'));
        const report = JSON.parse(await readFile(join(directory, 'dev.json'), 'utf8'));
        const [faithfulness, sufficiency] = report.reports;
        expect(freeze.settings).toEqual(name === 'default' ? {} : { threshold: 0.8 });
        expect(freeze.recipes.map((row: { threshold?: number }) => row.threshold)).toEqual([
          name === 'default' ? 0.5 : 0.8,
          undefined,
        ]);
        // The fake client answers 0.75 and 0.65: the mean 0.7 passes at 0.5 and fails at 0.8.
        expect(
          faithfulness.results.every(
            (row: { judgeLabel: boolean }) => row.judgeLabel === (name === 'default'),
          ),
        ).toBe(true);
        // A label metric has no threshold, and a module that sets one still runs.
        expect(sufficiency.complete ?? true).toBe(true);
        identities[name] = faithfulness.judge;
      });
    }
    expect(identities['default']?.settingsHash).not.toBe(identities['strict']?.settingsHash);
  });

  it.each(['both', 'neither'])('refuses %s exported ports before reservation', async (found) => {
    await inFolder(async (directory) => {
      const module = await moduleAt(directory);
      await writeFile(
        module,
        `export const settings = {};\n${found === 'both' ? 'export const model = {}; export const decisions = {};' : ''}`,
      );
      const refused = runAt(directory, module);
      expect(refused.status).not.toBe(0);
      expect(refused.stderr).toContain(
        `The supplied module must export exactly one of model or decisions; got ${found}`,
      );
      expect(existsSync(join(directory, 'dev.json'))).toBe(false);
      expect(existsSync(join(directory, 'freeze.json'))).toBe(false);
      expect(await callsAt(directory)).toEqual([]);
    });
  });

  it('refuses the default folder containing preference before reservation or supplied-client calls', async () => {
    await inFolder(async (directory) => {
      const refused = runAt(directory, await moduleAt(directory));
      expect(refused.status).not.toBe(0);
      expect(refused.stderr).toContain(
        'preference: no decision path; use --fixtures with only supported recipes',
      );
      expect(existsSync(join(directory, 'dev.json'))).toBe(false);
      expect(existsSync(join(directory, 'freeze.json'))).toBe(false);
      expect(await callsAt(directory)).toEqual([]);
    });
  });

  it('checks every supported recipe locally, including projections and spans', async () => {
    for (const { fixture } of loaded.filter((entry) => entry.fixture.id !== 'preference')) {
      const checked = await checkDecisionFixture(fixture);
      expect(checked.requests).toHaveLength(fixture.cases.length);
      expect(checked.decisionSet?.decisionSetVersion).toBe('1');
    }
  });

  it('refuses malformed evidence and oversized decision requests in preflight', async () => {
    const original = loaded.find(({ fixture }) => fixture.id === 'faithfulness')
      ?.fixture as RecipeFixture;
    const broken = structuredClone(original);
    const first = broken.cases[0];
    if (!first) throw new Error('missing case');
    delete first.output.answer;
    await expect(checkDecisionFixture(broken)).rejects.toThrow('evidence.answer');
    first.output.answer = 'x'.repeat(65_536);
    await expect(checkDecisionFixture(broken)).rejects.toThrow('UTF-8 bytes (limit 65536)');
  });
  it('refuses missing reply-model pins before holdout and a changed reply model after scoring', async () => {
    await inFolder(async (directory) => {
      const fixtures = await fixturesAt(directory);
      const module = await moduleAt(directory);
      const development = runAt(directory, module, 'development', 'dev.json', fixtures);
      expect(development.status, development.stderr).toBe(0);
      const path = join(directory, 'freeze.json');
      const frozen = JSON.parse(await readFile(path, 'utf8'));
      const missing = structuredClone(frozen);
      for (const row of missing.recipes) delete row.replyModels;
      await writeFile(path, JSON.stringify(missing));
      const refused = runAt(directory, module, 'holdout', 'holdout.json', fixtures);
      expect(refused.stderr).toContain(
        'Frozen decision reply models are missing; complete development before holdout',
      );
      expect(existsSync(join(directory, 'holdout.json'))).toBe(false);
      expect(await callsAt(directory)).toHaveLength(40);
      await writeFile(path, JSON.stringify(frozen));
      const source = await readFile(module, 'utf8');
      await writeFile(module, source.replace('decision-snapshot', 'another-snapshot'));
      const changed = runAt(directory, module, 'holdout', 'holdout.json', fixtures);
      expect(changed.status).not.toBe(0);
      const failure = JSON.parse(await readFile(join(directory, 'holdout.json'), 'utf8'));
      expect(failure.error).toContain(
        'frozen decision reply models changed; do not tune on holdout',
      );
      expect(failure.completed[0].replyModels).toEqual(['another-snapshot']);
    });
  });

  it('reports changed reply models and invalid answers together without changing the freeze', async () => {
    await inFolder(async (directory) => {
      const fixtures = await fixturesAt(directory);
      const module = await moduleAt(directory);
      const development = runAt(directory, module, 'development', 'dev.json', fixtures);
      expect(development.status, development.stderr).toBe(0);
      const frozen = await readFile(join(directory, 'freeze.json'), 'utf8');
      const source = await readFile(module, 'utf8');
      await writeFile(
        module,
        `${source}
const decide = decisions.decide.bind(decisions);
decisions.decide = async (...args) => ({
  ...await decide(...args),
  model: 'changed-snapshot',
  answers: [],
});
`,
      );
      const changed = runAt(directory, module, 'holdout', 'holdout.json', fixtures);
      expect(changed.status).not.toBe(0);
      const failure = JSON.parse(await readFile(join(directory, 'holdout.json'), 'utf8'));
      expect(failure.error).toBe(
        'Error: faithfulness: frozen decision reply models changed; do not tune on holdout; Calibration is incomplete: require every case scored and zero errors; inspect the saved report',
      );
      expect(failure.completed).toHaveLength(1);
      const report = failure.completed[0];
      expect(report.replyModels).toEqual(['changed-snapshot']);
      expect(report.complete).toBe(false);
      expect(report.n).toBe(0);
      expect(report.errors).toHaveLength(20);
      expect(
        report.errors.every((error: { message: string }) => error.message.includes('answer')),
      ).toBe(true);
      expect(report.decisionResults).toEqual([]);
      expect(await callsAt(directory)).toHaveLength(60);
      expect(await readFile(join(directory, 'freeze.json'), 'utf8')).toBe(frozen);
    });
  });

  it('reports incomplete calibration without a model change when every call fails before a reply', async () => {
    await inFolder(async (directory) => {
      const fixtures = await fixturesAt(directory);
      const module = await moduleAt(directory);
      const development = runAt(directory, module, 'development', 'dev.json', fixtures);
      expect(development.status, development.stderr).toBe(0);
      const frozen = await readFile(join(directory, 'freeze.json'), 'utf8');
      const source = await readFile(module, 'utf8');
      await writeFile(
        module,
        `${source}
decisions.decide = async () => { throw new Error('decision service unavailable'); };
`,
      );
      const outage = runAt(directory, module, 'holdout', 'holdout.json', fixtures);
      expect(outage.status).not.toBe(0);
      const failure = JSON.parse(await readFile(join(directory, 'holdout.json'), 'utf8'));
      expect(failure.error).toBe(
        'Error: Calibration is incomplete: require every case scored and zero errors; inspect the saved report',
      );
      expect(failure.completed).toHaveLength(2);
      for (const report of failure.completed) {
        expect(report.replyModels).toEqual([]);
        expect(report.complete).toBe(false);
        expect(report.n).toBe(0);
        expect(report.errors).toHaveLength(20);
        expect(
          report.errors.every((error: { message: string }) =>
            error.message.includes('decision service unavailable'),
          ),
        ).toBe(true);
        expect(report.decisionResults).toEqual([]);
      }
      expect(await callsAt(directory)).toHaveLength(40);
      expect(await readFile(join(directory, 'freeze.json'), 'utf8')).toBe(frozen);
    });
  });

  it('requires the exact frozen reply-model list after complete scoring', async () => {
    await inFolder(async (directory) => {
      const fixtures = await fixturesAt(directory);
      const module = await moduleAt(directory);
      const development = runAt(directory, module, 'development', 'dev.json', fixtures);
      expect(development.status, development.stderr).toBe(0);
      const path = join(directory, 'freeze.json');
      const snapshot = JSON.parse(await readFile(path, 'utf8'));
      snapshot.recipes[0].replyModels.push('unobserved-snapshot');
      const frozen = JSON.stringify(snapshot);
      await writeFile(path, frozen);
      const holdout = runAt(directory, module, 'holdout', 'holdout.json', fixtures);
      expect(holdout.status).not.toBe(0);
      const failure = JSON.parse(await readFile(join(directory, 'holdout.json'), 'utf8'));
      expect(failure.error).toBe(
        'Error: faithfulness: frozen decision reply models changed; do not tune on holdout',
      );
      expect(failure.completed).toHaveLength(1);
      expect(failure.completed[0]).toMatchObject({
        complete: true,
        replyModels: ['decision-snapshot'],
        n: 20,
        errors: [],
      });
      expect(await readFile(path, 'utf8')).toBe(frozen);
    });
  });

  it('keeps decision reply errors separate from verdicts and retains reported usage', async () => {
    const chosen = loaded.filter(({ fixture }) => fixture.id === 'faithfulness');
    const decisions = fromDecisionFunction('fake:invalid', () => ({
      model: 'invalid-snapshot',
      answers: [],
      usage: { inputTokens: 3, outputTokens: 1, cost: 0.001 },
    }));
    const snapshot = await snapshotOf(chosen, decisions, {});
    const pin = snapshot.recipes[0];
    if (!pin) throw new Error('missing recipe');
    pin.replyModels = ['invalid-snapshot', 'unobserved-snapshot'];
    const run = await calibrateRecipes(chosen, decisions, snapshot, { mode: 'holdout' });
    expect(run.complete).toBe(false);
    const report = run.reports[0];
    if (!report) throw new Error('missing report');
    expect(report.complete).toBe(false);
    expect(report.n).toBe(0);
    expect(report.errors).toHaveLength(6);
    expect(report.decisionResults).toEqual([]);
    expect(report.usage).toMatchObject({ inputTokens: 18, outputTokens: 6 });
    expect(report.usage.cost).toBeCloseTo(0.006);
  });

  describe('the effective threshold of a freeze', () => {
    const chosen = loaded.filter(({ fixture }) =>
      ['answer-correctness', 'context-sufficiency'].includes(fixture.id),
    );
    const decisions = fromDecisionFunction('fake:decision', () => ({ model: 'm', answers: [] }));

    /** Holdout under the current judge against a freeze whose answer-correctness threshold is `frozenThreshold`. */
    async function holdoutAgainst(frozenThreshold: number | null | undefined | 'same') {
      const snapshot = await snapshotOf(chosen, decisions, {});
      const frozen = structuredClone(snapshot);
      for (const row of frozen.recipes) row.replyModels = ['m'];
      const first = frozen.recipes.find(({ id }) => id === 'answer-correctness');
      if (frozenThreshold !== 'same' && first) {
        if (frozenThreshold === undefined) delete first.threshold;
        else Object.assign(first, { threshold: frozenThreshold });
      }
      let outcome: unknown = 'accepted';
      await inFolder(async (directory) => {
        const path = join(directory, 'freeze.json');
        await writeFile(path, JSON.stringify(frozen));
        await freezeSnapshot(snapshot, 'holdout', path).catch((error: unknown) => {
          outcome = (error as Error).message;
        });
      });
      return { snapshot, outcome };
    }

    it('pins the default of a verdict metric and none for a label metric', async () => {
      const { snapshot } = await holdoutAgainst('same');
      expect(
        Object.fromEntries(snapshot.recipes.map(({ id, threshold }) => [id, threshold])),
      ).toEqual({ 'answer-correctness': 0.55, 'context-sufficiency': undefined });
    });

    it('accepts a freeze with the same effective threshold', async () => {
      expect((await holdoutAgainst('same')).outcome).toBe('accepted');
    });

    it.each([
      ['a freeze from the old default of 0.5', 0.5, '0.5'],
      ['a freeze from before the threshold was recorded', undefined, 'none'],
      ['a freeze with a null threshold', null, 'null'],
    ])('refuses %s, naming both values', async (_name, frozen, shown) => {
      const { outcome } = await holdoutAgainst(frozen);
      expect(outcome).toBe(
        `answer-correctness: frozen threshold is ${shown} and the judge's is 0.55; do not tune on holdout`,
      );
    });
  });
});
