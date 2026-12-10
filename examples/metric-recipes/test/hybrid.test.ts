// Hybrid calibration end to end, with fake clients only and no network.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { snapshotOf } from '../calibrate.ts';
import {
  checkHybridFixture,
  dryItems,
  type RecipeFixture,
  type RecipeReport,
  readFixtures,
} from '../recipes.ts';
import { readSpec } from './support.ts';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const script = join(root, 'examples/metric-recipes/calibrate.ts');
const loaded = await readFixtures();
const HYBRID = ['faithfulness', 'answer-relevance'];
/** The recipe version of each hybrid scorer. */
const HYBRID_VERSION: Record<string, number> = { faithfulness: 1, 'answer-relevance': 1 };

/** The shipped fixtures hold a blank answer, which hybrid refuses as misuse: give it text. */
function withAnswers(fixture: RecipeFixture): RecipeFixture {
  const copy = structuredClone(fixture);
  for (const row of copy.cases) {
    if (!row.output.answer?.trim()) row.output.answer = 'An answer.';
  }
  return copy;
}

async function inFolder(body: (directory: string) => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), 'trialkit-hybrid-calibration-'));
  try {
    await body(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/** A folder of real-form fixtures: 20 cases in each split, made from the shipped ones. */
async function fixturesAt(directory: string, ids = HYBRID) {
  const folder = join(directory, 'fixtures');
  await mkdir(folder);
  for (const id of ids) {
    const original = withAnswers(
      loaded.find((entry) => entry.fixture.id === id)?.fixture as RecipeFixture,
    );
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

/**
 * A module with a fake extractor and a fake decision client. It records every call. The extractor
 * always reports a cost; the decision client does so when `priced`.
 */
async function moduleAt(
  directory: string,
  exports = 'hybrid',
  {
    priced = true,
    decisionId = 'fake:decision',
    fallback = false,
    down = false,
    probability = 1,
    // Faithfulness judges sentences by default: these runs ask for claims, to call the extractor.
    settings = { temperature: 0, items: 'claims' } as Record<string, unknown>,
  } = {},
) {
  const path = join(directory, 'hybrid.mjs');
  const usageOf = (cost: boolean) =>
    `usage: { inputTokens: 10, outputTokens: 2, reasoningTokens: 1, ${cost ? 'cost: 0.001' : ''} }`;
  const extractor = `
export const extractor = {
  id: 'fake:extractor',
  async generate(request) {
    log('extractor', request);
    const { answer } = JSON.parse(request.messages[1].content);
    return { text: JSON.stringify({ items: [answer] }), model: 'extractor-snapshot', ${usageOf(true)} };
  },
};`;
  const fallbackClient = `
export const fallback = {
  id: 'fake:fallback',
  async generate(request) {
    log('fallback', request);
    const { questions } = JSON.parse(request.messages[1].content);
    const answers = questions.map(({ name }) => ({ name, answer: 'yes' }));
    return { text: JSON.stringify({ answers }), model: 'fallback-snapshot', ${usageOf(true)} };
  },
};`;
  const decisions = `
export const decisions = {
  id: '${decisionId}',
  async decide(request) {
    log('decisions', request);
    if (${down}) throw new Error('decision service down');
    return {
      model: 'decision-snapshot',
      answers: request.questions.map(q => ({
        kind: q.kind,
        name: q.name,
        probability: ${probability},
      })),
      ${usageOf(priced)},
    };
  },
};`;
  await writeFile(
    path,
    `
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
export const settings = ${JSON.stringify(settings)};
function log(stage, request) {
  if (!existsSync(new URL('./freeze.json', import.meta.url))) throw new Error('freeze first');
  if (!['dev.json', 'holdout.json'].some(name => {
    const path = new URL(name, import.meta.url);
    return existsSync(path) && readFileSync(path, 'utf8') === '';
  })) throw new Error('reserve report first');
  appendFileSync(new URL('./calls.jsonl', import.meta.url), JSON.stringify({ stage, request }) + '\\n');
}
${exports.includes('hybrid') || exports.includes('extractor') ? extractor : ''}
${exports.includes('hybrid') || exports.includes('decisions') ? decisions : ''}
${fallback ? fallbackClient : ''}
${exports.includes('model') ? 'export const model = { id: "fake:model", async generate() { throw new Error("no call"); } };' : ''}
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
  extra: string[] = [],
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
      ...extra,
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

/**
 * A complete run of the fake clients: 20 cases, one request per stage and case with 10 input
 * tokens per call. Faithfulness has no extractor stage with `items: 'sentences'`.
 */
function expectCompleteRecipe(row: RecipeReport, extracts = true) {
  const stages = extracts ? 2 : 1;
  expect(row.n).toBe(20);
  expect(row.errors).toEqual([]);
  expect(row.judge).toMatchObject({
    template: `${row.id}-hybrid@${HYBRID_VERSION[row.id]}`,
    model: extracts ? 'fake:extractor' : 'fake:decision',
  });
  expect(row.replyModels).toEqual(['decision-snapshot']);
  expect(row.extractorReplyModels).toEqual(extracts ? ['extractor-snapshot'] : []);
  expect(row.decisionResults?.map(({ caseId }) => caseId)).toEqual(
    row.results.map(({ caseId }) => caseId),
  );
  expect(row.usage).toMatchObject({
    inputTokens: 200 * stages,
    outputTokens: 40 * stages,
    reasoningTokens: 20 * stages,
  });
  expect(row.usage.cost).toBeCloseTo(0.02 * stages, 12);
}

/** The pins of one recipe after a complete development run. */
function expectFrozenRow(row: Record<string, unknown>, extracts = true) {
  expect(row['hybridTemplate']).toBe(`${row['id']}-hybrid@${HYBRID_VERSION[String(row['id'])]}`);
  expect(row['replyModels']).toEqual(['decision-snapshot']);
  expect(row['extractorReplyModels']).toEqual(extracts ? ['extractor-snapshot'] : []);
  for (const field of ['hybridPromptHash', 'requestsHash', 'templateHash']) {
    expect(row[field]).toMatch(/^sha256:[a-f0-9]{64}$/);
  }
}

describe('hybrid recipe calibration', () => {
  it('runs development and holdout with both clients, retaining identity, usage and both reply models', async () => {
    await inFolder(async (directory) => {
      const fixtures = await fixturesAt(directory);
      const module = await moduleAt(directory);
      const development = runAt(directory, module, 'development', 'dev.json', fixtures);
      expect(development.status, development.stderr).toBe(0);
      const freeze = JSON.parse(await readFile(join(directory, 'freeze.json'), 'utf8'));
      expect(freeze).toMatchObject({ extractor: 'fake:extractor', decisions: 'fake:decision' });
      expect(freeze).not.toHaveProperty('model');
      // The module's `settings.temperature` reaches neither client, and the run still passes.
      expect(freeze.settings).toEqual({ temperature: 0, items: 'claims' });
      for (const row of freeze.recipes) expectFrozenRow(row);
      const holdout = runAt(directory, module, 'holdout', 'holdout.json', fixtures);
      expect(holdout.status, holdout.stderr).toBe(0);
      for (const name of ['dev.json', 'holdout.json']) {
        const report = JSON.parse(await readFile(join(directory, name), 'utf8'));
        expect(report.complete).toBe(true);
        expect(report).toMatchObject({ extractor: 'fake:extractor', decisions: 'fake:decision' });
        expect(report.reports.map((row: { id: string }) => row.id)).toEqual(HYBRID);
        for (const row of report.reports as RecipeReport[]) expectCompleteRecipe(row);
      }
      const calls = await callsAt(directory);
      expect(calls).toHaveLength(160);
      // Calls overlap at concurrency 3, so find the first of each stage.
      const extraction = calls.find((call) => call.stage === 'extractor');
      const decision = calls.find((call) => call.stage === 'decisions');
      expect(extraction.stage).toBe('extractor');
      expect(extraction.request).not.toHaveProperty('temperature');
      expect(Object.keys(JSON.parse(extraction.request.messages[1].content))).toEqual(['answer']);
      expect(decision.stage).toBe('decisions');
      expect(decision.request.state).toMatchObject({
        request: expect.any(String),
        items: [{ id: 1 }],
      });
      // The decision client is not a text-model one, so the caveat does not apply.
      expect(holdout.stdout).not.toContain('Hybrid wiring');
    });
  });

  it('prints the caveat only for a decision client whose id says that a text model decides', async () => {
    await inFolder(async (directory) => {
      const fixtures = await fixturesAt(directory);
      const module = await moduleAt(directory, 'hybrid', { decisionId: 'text-decisions:fake' });
      const development = runAt(directory, module, 'development', 'dev.json', fixtures);
      expect(development.status, development.stderr).toBe(0);
      expect(development.stdout).toContain(
        'Hybrid wiring: extractor fake:extractor, decisions text-decisions:fake. A text-model decision step gives probabilities of 1, 0 or 0.5; it is not a probability-calibrated decision model.',
      );
    });
  });

  it('reports a cost only when both stages report one', async () => {
    await inFolder(async (directory) => {
      const fixtures = await fixturesAt(directory);
      const module = await moduleAt(directory, 'hybrid', { priced: false });
      const development = runAt(directory, module, 'development', 'dev.json', fixtures);
      expect(development.status, development.stderr).toBe(0);
      const report = JSON.parse(await readFile(join(directory, 'dev.json'), 'utf8'));
      for (const row of report.reports) {
        expect(row.usage).toMatchObject({
          inputTokens: 400,
          outputTokens: 80,
        });
        expect(row.usage).not.toHaveProperty('cost');
      }
      expect(development.stdout).toContain('cost n/a');
    });
  });

  it.each(['extractor', 'decisions', 'hybridTemplate', 'hybridPromptHash'])(
    'refuses a changed frozen %s before reservation or calls',
    async (field) => {
      await inFolder(async (directory) => {
        const fixtures = await fixturesAt(directory);
        const module = await moduleAt(directory);
        expect(runAt(directory, module, 'development', 'dev.json', fixtures).status).toBe(0);
        const path = join(directory, 'freeze.json');
        const frozen = JSON.parse(await readFile(path, 'utf8'));
        if (field === 'extractor' || field === 'decisions') frozen[field] = 'another:client';
        else frozen.recipes[0][field] = 'changed';
        await writeFile(path, JSON.stringify(frozen));
        const refused = runAt(directory, module, 'holdout', 'holdout.json', fixtures);
        expect(refused.status).not.toBe(0);
        expect(refused.stderr).toContain('do not tune on holdout');
        expect(existsSync(join(directory, 'holdout.json'))).toBe(false);
        expect(await callsAt(directory)).toHaveLength(80);
      });
    },
  );

  it('gives each decision client its own freeze', async () => {
    const chosen = loaded
      .filter(({ fixture }) => fixture.id === 'faithfulness')
      .map((entry) => ({ ...entry, fixture: withAnswers(entry.fixture) }));
    const extractor = { id: 'fake:extractor', generate: async () => ({ text: '', model: 'x' }) };
    const decide = async () => ({ model: 'x', answers: [] });
    const first = await snapshotOf(
      chosen,
      { extractor, decisions: { id: 'typesafe:one', decide } },
      {},
    );
    const second = await snapshotOf(
      chosen,
      { extractor, decisions: { id: 'openrouter:two', decide } },
      {},
    );
    expect(first.decisions).toBe('typesafe:one');
    expect(second.decisions).toBe('openrouter:two');
    expect(first.recipes).toEqual(second.recipes);
  });

  it('applies settings.threshold to every item and pins it in the freeze', async () => {
    await inFolder(async (directory) => {
      const fixtures = await fixturesAt(directory, ['faithfulness']);
      const verdicts = async (settings: Record<string, unknown>) => {
        const name = 'dev.json';
        await rm(join(directory, name), { force: true });
        await rm(join(directory, 'freeze.json'), { force: true });
        const module = await moduleAt(directory, 'hybrid', { probability: 0.4, settings });
        const run = runAt(directory, module, 'development', name, fixtures);
        expect(run.status, run.stderr).toBe(0);
        const body = JSON.parse(await readFile(join(directory, name), 'utf8'));
        return (body.reports[0] as RecipeReport).results.map(({ judgeLabel }) => judgeLabel);
      };
      // A yes probability of 0.4 fails the default threshold of 0.5 and passes 0.3.
      const sentences = { items: 'sentences' };
      expect(new Set(await verdicts(sentences))).toEqual(new Set([false]));
      expect(new Set(await verdicts({ ...sentences, threshold: 0.3 }))).toEqual(new Set([true]));
      const freeze = JSON.parse(await readFile(join(directory, 'freeze.json'), 'utf8'));
      expect(freeze.settings).toEqual({ items: 'sentences', threshold: 0.3 });
      // A holdout with another threshold is another freeze.
      const module = await moduleAt(directory, 'hybrid', {
        probability: 0.4,
        settings: { items: 'sentences', threshold: 0.9 },
      });
      const refused = runAt(directory, module, 'holdout', 'holdout.json', fixtures);
      expect(refused.status).not.toBe(0);
      expect(refused.stderr).toContain('do not tune on holdout');
      expect(existsSync(join(directory, 'holdout.json'))).toBe(false);
    });
  });

  it('judges claims by the band, and settings.penalizeAmbiguousClaims fails an idk claim', async () => {
    await inFolder(async (directory) => {
      const fixtures = await fixturesAt(directory, ['faithfulness']);
      const verdicts = async (settings: Record<string, unknown>) => {
        await rm(join(directory, 'dev.json'), { force: true });
        await rm(join(directory, 'freeze.json'), { force: true });
        // A yes probability of 0.5 is between 0.35 and 0.65: the verdict idk.
        const module = await moduleAt(directory, 'hybrid', { probability: 0.5, settings });
        const run = runAt(directory, module, 'development', 'dev.json', fixtures);
        expect(run.status, run.stderr).toBe(0);
        const body = JSON.parse(await readFile(join(directory, 'dev.json'), 'utf8'));
        const [report] = body.reports as RecipeReport[];
        expect(report?.decisionResults?.[0]?.questions[0]).toMatchObject({ verdict: 'idk' });
        return new Set(report?.results.map(({ judgeLabel }) => judgeLabel));
      };
      expect(await verdicts({ items: 'claims' })).toEqual(new Set([true]));
      expect(await verdicts({ items: 'claims', penalizeAmbiguousClaims: true })).toEqual(
        new Set([false]),
      );
      const freeze = JSON.parse(await readFile(join(directory, 'freeze.json'), 'utf8'));
      expect(freeze.settings).toEqual({ items: 'claims', penalizeAmbiguousClaims: true });
    });
  });

  it('refuses settings.threshold for claims, before any call', async () => {
    await inFolder(async (directory) => {
      const fixtures = await fixturesAt(directory, ['faithfulness']);
      const module = await moduleAt(directory, 'hybrid', {
        settings: { items: 'claims', threshold: 0.5 },
      });
      const refused = runAt(directory, module, 'development', 'dev.json', fixtures);
      expect(refused.status).not.toBe(0);
      expect(refused.stderr).toContain('hybrid.threshold is not available');
      expect(await callsAt(directory)).toEqual([]);
    });
  });

  it('refuses settings.threshold in a text-model run, before reservation', async () => {
    await inFolder(async (directory) => {
      const fixtures = await fixturesAt(directory, ['faithfulness']);
      const module = await moduleAt(directory, 'model', { settings: { threshold: 0.5 } });
      const refused = runAt(directory, module, 'development', 'dev.json', fixtures);
      expect(refused.status).not.toBe(0);
      expect(refused.stderr).toContain('settings.threshold is for decision and hybrid runs only');
      expect(existsSync(join(directory, 'dev.json'))).toBe(false);
      expect(existsSync(join(directory, 'freeze.json'))).toBe(false);
    });
  });

  it.each([
    ['extractor and model', 'extractor-model', 'exports extractor with model'],
    ['extractor alone', 'extractor', 'got neither'],
    ['all three', 'hybrid-model', 'got both'],
  ])('refuses %s exports before reservation', async (_name, exports, message) => {
    await inFolder(async (directory) => {
      const module = await moduleAt(directory, exports);
      const refused = runAt(directory, module);
      expect(refused.status).not.toBe(0);
      expect(refused.stderr).toContain(message);
      expect(existsSync(join(directory, 'dev.json'))).toBe(false);
      expect(existsSync(join(directory, 'freeze.json'))).toBe(false);
      expect(await callsAt(directory)).toEqual([]);
    });
  });

  const unsupported: [string, string[]][] = [
    ['context-sufficiency', ['faithfulness', 'context-sufficiency']],
    ['preference', ['faithfulness', 'preference']],
  ];
  it.each(unsupported)(
    'refuses %s before reservation or calls: it has no hybrid path',
    async (id, ids) => {
      await inFolder(async (directory) => {
        const module = await moduleAt(directory);
        const fixtures = await fixturesAt(directory, ids);
        const refused = runAt(directory, module, 'development', 'dev.json', fixtures);
        expect(refused.status).not.toBe(0);
        expect(refused.stderr).toContain(
          'no hybrid path; use --fixtures with only supported recipes',
        );
        expect(refused.stderr).toContain(`${id}: no hybrid path`);
        expect(existsSync(join(directory, 'dev.json'))).toBe(false);
        expect(existsSync(join(directory, 'freeze.json'))).toBe(false);
        expect(await callsAt(directory)).toEqual([]);
      });
    },
  );

  it('refuses a freeze without both reply-model pins before holdout', async () => {
    await inFolder(async (directory) => {
      const fixtures = await fixturesAt(directory);
      const module = await moduleAt(directory);
      expect(runAt(directory, module, 'development', 'dev.json', fixtures).status).toBe(0);
      const path = join(directory, 'freeze.json');
      const frozen = JSON.parse(await readFile(path, 'utf8'));
      delete frozen.recipes[1].extractorReplyModels;
      await writeFile(path, JSON.stringify(frozen));
      const refused = runAt(directory, module, 'holdout', 'holdout.json', fixtures);
      expect(refused.status).not.toBe(0);
      expect(refused.stderr).toContain(
        'Frozen decision reply models are missing; complete development before holdout',
      );
      expect(existsSync(join(directory, 'holdout.json'))).toBe(false);
    });
  });

  it.each([
    ['extractor', 'extractor-snapshot', 'extractor'],
    ['decision', 'decision-snapshot', 'decision'],
  ])('stops on a changed %s reply model after scoring', async (_name, snapshot, kind) => {
    await inFolder(async (directory) => {
      const fixtures = await fixturesAt(directory);
      const module = await moduleAt(directory);
      expect(runAt(directory, module, 'development', 'dev.json', fixtures).status).toBe(0);
      const source = await readFile(module, 'utf8');
      await writeFile(module, source.replace(`'${snapshot}'`, "'another-snapshot'"));
      const changed = runAt(directory, module, 'holdout', 'holdout.json', fixtures);
      expect(changed.status).not.toBe(0);
      const failure = JSON.parse(await readFile(join(directory, 'holdout.json'), 'utf8'));
      expect(failure.error).toBe(
        `Error: faithfulness: frozen ${kind} reply models changed; do not tune on holdout`,
      );
      const report = failure.completed.at(-1);
      expect(kind === 'extractor' ? report.extractorReplyModels : report.replyModels).toEqual([
        'another-snapshot',
      ]);
    });
  });

  it('checks every shipped hybrid recipe locally with the fake extractor', async () => {
    for (const { fixture } of loaded.filter((entry) => HYBRID.includes(entry.fixture.id))) {
      const checked = await checkHybridFixture(withAnswers(fixture), { items: 'claims' });
      // One decision request and one extractor request for each case.
      expect(checked.requests).toHaveLength(fixture.cases.length * 2);
      expect(checked.hybrid).toEqual({
        hybridTemplate: `${fixture.id}-hybrid@${HYBRID_VERSION[fixture.id]}`,
        hybridPromptHash: expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
      });
    }
  });

  it("checks faithfulness without an extractor request by default and with items 'sentences'", async () => {
    const { fixture } = loaded.find(
      (entry) => entry.fixture.id === 'faithfulness',
    ) as (typeof loaded)[number];
    for (const settings of [undefined, { items: 'sentences' }]) {
      const checked = await checkHybridFixture(withAnswers(fixture), settings);
      expect(checked.requests).toHaveLength(fixture.cases.length);
    }
  });

  it('refuses an oversized decision request in preflight', async () => {
    const broken = withAnswers(
      loaded.find(({ fixture }) => fixture.id === 'answer-relevance')?.fixture as RecipeFixture,
    );
    const first = broken.cases[0];
    if (!first) throw new Error('missing case');
    first.evalCase.input.question = 'x'.repeat(65_536);
    await expect(checkHybridFixture(broken)).rejects.toThrow('UTF-8 bytes (limit 65536)');
  });
});

describe('hybrid items and fallback', () => {
  const callsOf = async (directory: string, stage: string) =>
    (await callsAt(directory)).filter((call) => call.stage === stage);

  it("makes no extractor call for faithfulness with items 'sentences' and pins the setting", async () => {
    await inFolder(async (directory) => {
      const fixtures = await fixturesAt(directory, ['faithfulness']);
      const module = await moduleAt(directory, 'hybrid', { settings: { items: 'sentences' } });
      const run = runAt(directory, module, 'development', 'dev.json', fixtures);
      expect(run.status, run.stderr).toBe(0);
      expect(await callsOf(directory, 'extractor')).toEqual([]);
      expect(await callsOf(directory, 'decisions')).toHaveLength(20);
      const freeze = JSON.parse(await readFile(join(directory, 'freeze.json'), 'utf8'));
      expect(freeze.settings).toEqual({ items: 'sentences' });
      expectFrozenRow(freeze.recipes[0], false);
      const body = JSON.parse(await readFile(join(directory, 'dev.json'), 'utf8'));
      expectCompleteRecipe(body.reports[0], false);
      // Another item rule is another freeze.
      const claims = await moduleAt(directory, 'hybrid', { settings: { items: 'claims' } });
      const refused = runAt(directory, claims, 'holdout', 'holdout.json', fixtures);
      expect(refused.status).not.toBe(0);
      expect(refused.stderr).toContain('do not tune on holdout');
    });
  });

  it('makes no extractor call for faithfulness when the module sets no items, the default', async () => {
    await inFolder(async (directory) => {
      const fixtures = await fixturesAt(directory, ['faithfulness']);
      const module = await moduleAt(directory, 'hybrid', { settings: { temperature: 0 } });
      const run = runAt(directory, module, 'development', 'dev.json', fixtures);
      expect(run.status, run.stderr).toBe(0);
      expect(await callsOf(directory, 'extractor')).toEqual([]);
      expect(await callsOf(directory, 'decisions')).toHaveLength(20);
      const freeze = JSON.parse(await readFile(join(directory, 'freeze.json'), 'utf8'));
      expect(freeze.settings).toEqual({ temperature: 0 });
    });
  });

  it('refuses settings.items in a run that is not hybrid, before reservation', async () => {
    await inFolder(async (directory) => {
      const fixtures = await fixturesAt(directory, ['faithfulness']);
      const module = await moduleAt(directory, 'model', { settings: { items: 'claims' } });
      const refused = runAt(directory, module, 'development', 'dev.json', fixtures);
      expect(refused.status).not.toBe(0);
      expect(refused.stderr).toContain('settings.items is for hybrid runs only');
      expect(existsSync(join(directory, 'dev.json'))).toBe(false);
    });
  });

  it('records the fallback in the freeze and the identity, and calls it only when decisions fail', async () => {
    await inFolder(async (directory) => {
      const fixtures = await fixturesAt(directory, ['faithfulness']);
      const plain = await moduleAt(directory);
      expect(runAt(directory, plain, 'development', 'dev.json', fixtures).status).toBe(0);
      const without = JSON.parse(await readFile(join(directory, 'freeze.json'), 'utf8'));
      expect(without).not.toHaveProperty('fallback');
      await rm(join(directory, 'freeze.json'));
      await rm(join(directory, 'dev.json'));
      await rm(join(directory, 'calls.jsonl'));
      const module = await moduleAt(directory, 'hybrid', { fallback: true });
      const run = runAt(directory, module, 'development', 'dev.json', fixtures);
      expect(run.status, run.stderr).toBe(0);
      const freeze = JSON.parse(await readFile(join(directory, 'freeze.json'), 'utf8'));
      expect(freeze.fallback).toBe('fake:fallback');
      // The fallback prompt is part of the judge identity, so another prompt hash is another freeze.
      expect(freeze.recipes[0].hybridPromptHash).not.toBe(without.recipes[0].hybridPromptHash);
      expect(await callsOf(directory, 'fallback')).toEqual([]);
      const body = JSON.parse(await readFile(join(directory, 'dev.json'), 'utf8'));
      expect(body).toMatchObject({ fallback: 'fake:fallback' });
    });
  });

  it('calibrates with the fallback deciding, pins its reply model and refuses a changed one', async () => {
    await inFolder(async (directory) => {
      const fixtures = await fixturesAt(directory, ['faithfulness']);
      const module = await moduleAt(directory, 'hybrid', { fallback: true, down: true });
      const run = runAt(directory, module, 'development', 'dev.json', fixtures);
      expect(run.status, run.stderr).toBe(0);
      const body = JSON.parse(await readFile(join(directory, 'dev.json'), 'utf8'));
      const [report] = body.reports as RecipeReport[];
      expect(report).toMatchObject({ complete: true, n: 20, replyModels: ['fallback-snapshot'] });
      expect(report?.errors).toEqual([]);
      for (const result of report?.decisionResults ?? []) {
        expect(result.fallback).toEqual({
          model: 'fallback-snapshot',
          error: {
            name: 'InfrastructureError',
            message: 'hybrid decisions: judge model call failed: decision service down',
          },
        });
      }
      // Each case: one extractor call and one fallback call, 10 input tokens each.
      expect(report?.usage).toMatchObject({ inputTokens: 400, outputTokens: 80 });
      expect(await callsOf(directory, 'fallback')).toHaveLength(20);
      expect(run.stdout).toContain('faithfulness: fallback decided 20 of 20 cases');
      expect(run.stdout).toContain('faithfulness: fallback cases: faithfulness-development-0,');
      const freeze = JSON.parse(await readFile(join(directory, 'freeze.json'), 'utf8'));
      expect(freeze.recipes[0].replyModels).toEqual(['fallback-snapshot']);
      // A holdout whose fallback answers as another model is refused.
      const source = await readFile(module, 'utf8');
      await writeFile(module, source.replace("'fallback-snapshot'", "'another-snapshot'"));
      const changed = runAt(directory, module, 'holdout', 'holdout.json', fixtures);
      expect(changed.status).not.toBe(0);
      const failure = JSON.parse(await readFile(join(directory, 'holdout.json'), 'utf8'));
      expect(failure.error).toBe(
        'Error: faithfulness: frozen decision reply models changed; do not tune on holdout',
      );
    });
  });

  it('refuses a fallback without an extractor, before reservation', async () => {
    await inFolder(async (directory) => {
      const fixtures = await fixturesAt(directory, ['faithfulness']);
      const module = await moduleAt(directory, 'decisions', { fallback: true });
      const refused = runAt(directory, module, 'development', 'dev.json', fixtures);
      expect(refused.status).not.toBe(0);
      expect(refused.stderr).toContain('exports fallback without extractor');
      expect(existsSync(join(directory, 'dev.json'))).toBe(false);
    });
  });
});

describe('the items of the fake extractor', () => {
  const { cases } = readSpec<{ cases: { answer: string; items: string[] }[] }>(
    'metric-recipes/hybrid-items.json',
  );
  it.each(cases.map((row) => [JSON.stringify(row.answer).slice(0, 40), row] as const))(
    'splits %s as the shared fixture says',
    (_name, row) => {
      expect(dryItems(row.answer)).toEqual(row.items);
    },
  );
});
