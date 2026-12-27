// Shared trial scripts exercise the real judges with fake models. No provider runs.
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fromDecisionFunction, wilson } from '@evalmany/core';
import { canonicalJson } from '@evalmany/core/util';
import { describe, expect, it } from 'vitest';
import {
  calibrateRecipes,
  freezeSnapshot,
  parseArguments,
  snapshotOf,
  summaryLines,
} from '../calibrate.ts';
import {
  calibrateRecipe,
  type RecipeFixture,
  type RecipeReport,
  readFixtures,
  recipeOf,
} from '../recipes.ts';
import { fakeModel, type Reply, readSpec, repliesFor, replyFor } from './support.ts';

type Label = boolean | string;
interface TrialRow {
  name: string;
  recipe: string;
  labels: (Label | null)[];
  human: Label;
  verdict: Label | null;
  unanimous: boolean;
  orderFlip?: number;
}
const shared = readSpec<{
  accepts: string[];
  refusals: string[];
  identityTrials: number[];
  freezeMismatches: [number, number][];
  rows: TrialRow[];
}>('metric-recipes/trials.json');
const loaded = await readFixtures();

function fixtureOf(id: string): RecipeFixture {
  const found = loaded.find(({ fixture }) => fixture.id === id);
  if (!found) throw new Error(`Missing fixture ${id}`);
  return structuredClone(found.fixture);
}

function oneCase(id: string, human?: Label): RecipeFixture {
  const fixture = fixtureOf(id);
  const item = fixture.cases.find(({ split }) => split === 'development');
  if (!item) throw new Error('Missing development case');
  if (human !== undefined) item.label = human;
  fixture.cases = [item];
  return fixture;
}

function modelFor(row: TrialRow) {
  const recipe = recipeOf(row.recipe);
  const replies: (Reply | Error)[] = row.labels.flatMap((label, index) => {
    if (label === null) {
      // A pairwise failure occurs after the first order, whose usage must still count.
      return recipe.calls === 2
        ? [replyFor('B'), new Error('offline trial')]
        : [new Error('offline trial')];
    }
    const trial = index + 1;
    const answers =
      row.orderFlip === trial ? [replyFor('A'), replyFor('A')] : repliesFor(recipe, label);
    return answers.map((answer) => ({
      ...answer,
      json: { ...(answer.json as Record<string, unknown>), reason: `Trial ${trial}.` },
    }));
  });
  let calls = 0;
  return fakeModel(() => {
    const reply = replies[calls++];
    if (reply instanceof Error) throw reply;
    if (reply === undefined) throw new Error('Missing scripted reply');
    return reply;
  });
}

async function checkOutcome(
  row: TrialRow,
  report: RecipeReport,
  fixture: RecipeFixture,
  caseId: string,
) {
  expect(report).not.toHaveProperty('unfoundQuotes');
  if (row.verdict === null) {
    expect(report.results).toEqual([]);
    expect(report.disagreements).toEqual([]);
    expect(report.confusion).toEqual({});
    expect(report.orderFlips).toEqual([]);
    expect(report.judge).toBeNull();
    expect(report.errors).toHaveLength(1);
    expect(report.errors[0]).toMatchObject({ caseId });
    expect(report.errors[0]?.message).toContain(`trial ${row.labels.indexOf(null) + 1}:`);
    expect(report.errors[0]?.message).toContain('offline trial');
  } else {
    expect(report.results).toEqual([{ caseId, human: row.human, judgeLabel: row.verdict }]);
    expect(report.errors).toEqual([]);
    expect(report.agreement).toBe(Number(row.human === row.verdict));
    expect(report.agreementInterval).toEqual(wilson(Number(row.human === row.verdict), 1));
    const labels = [...new Set([String(row.human), String(row.verdict)])];
    expect(report.confusion).toEqual(
      Object.fromEntries(
        labels.map((human) => [
          human,
          Object.fromEntries(
            labels.map((judge) => [
              judge,
              Number(human === String(row.human) && judge === String(row.verdict)),
            ]),
          ),
        ]),
      ),
    );
    if (row.human !== row.verdict) {
      expect(report.disagreements).toHaveLength(1);
      expect(report.disagreements[0]?.reason).toContain(
        `Trial ${row.labels.indexOf(row.verdict) + 1}.`,
      );
    }
    expect(report.orderFlips).toEqual(row.orderFlip ? [caseId] : []);
    const single = await calibrateRecipe(
      fixture,
      fakeModel(repliesFor(recipeOf(row.recipe), row.verdict)),
      {},
      { mode: 'development' },
    );
    expect(report.judge).toEqual(single.judge);
  }
}

describe('the shared --trials option cases', () => {
  it.each(shared.accepts)('accepts %j', (text) => {
    const { run } = parseArguments(['m', 'pilot', 'r', '--trials', text]);
    expect(run.trials ?? 1).toBe(Number(text));
  });

  it.each(shared.refusals)('refuses %j with the option and value', (text) => {
    expect(() => parseArguments(['m', 'pilot', 'r', '--trials', text])).toThrow(
      `--trials must be an odd integer from 1 to 9, got ${JSON.stringify(text)}`,
    );
  });

  it.each([
    [['m', 'pilot', 'r', '--trials'], '--trials needs a value'],
    [['m', 'pilot', 'r', '--trials', '--fixtures', 'x'], '--trials needs a value'],
    [['m', 'pilot', 'r', '--trials', '3', '--trials', '5'], '--trials is given twice'],
    [['m', 'pilot', 'r', '--trials=3'], 'Unknown option "--trials=3"'],
  ])('refuses %j', (argv, message) => {
    expect(() => parseArguments(argv)).toThrow(message);
  });
});

describe('the shared repeated judge scripts', () => {
  it.each(shared.rows)('$name', async (row) => {
    const fixture = oneCase(row.recipe, row.human);
    const recipe = recipeOf(row.recipe);
    const model = modelFor(row);
    const trials = row.labels.length;
    const report = await calibrateRecipe(fixture, model, {}, { mode: 'development', trials });
    const caseId = report.trialResults?.[0]?.caseId as string;
    expect(report.trials).toBe(trials);
    expect(report.trialResults).toEqual([{ caseId, human: row.human, judgeLabels: row.labels }]);
    expect(model.requests).toHaveLength(trials * recipe.calls);
    const successfulCalls =
      trials * recipe.calls - row.labels.filter((label) => label === null).length;
    expect(report.usage).toMatchObject({
      inputTokens: 3 * successfulCalls,
      outputTokens: 2 * successfulCalls,
      ...(successfulCalls > 0 && { cost: 0.25 * successfulCalls }),
    });
    const n = row.verdict === null ? 0 : 1;
    expect(report.n).toBe(n);
    expect(report.complete).toBe(n === 1);
    expect(report.trialAgreement).toEqual({
      n,
      unanimous: row.unanimous ? 1 : 0,
      rate: n === 0 ? null : Number(row.unanimous),
    });
    const agreement = row.unanimous ? '1.000' : '0.000';
    expect(summaryLines(report).at(-1)).toBe(
      `${row.recipe}: trials ${trials}, unanimous ${n === 0 ? 'n/a' : agreement} (${Number(row.unanimous)}/${n})`,
    );
    await checkOutcome(row, report, fixture, caseId);
    if (recipe.project) {
      expect(report.coverage).toMatchObject({ expected: 1, scored: n });
      expect(report.coverage?.targets[0]).toMatchObject({ caseId, verdict: row.verdict });
    }
    // Requests repeat byte for byte, with preference retaining its two distinct orders.
    const requests = model.requests.map((request) => canonicalJson(request));
    for (let index = 0; index < requests.length; index += 1) {
      expect(requests[index]).toBe(requests[index % recipe.calls]);
    }
  });

  it('counts unanimous cases once and excludes any errored case from both denominators', async () => {
    const fixture = fixtureOf('faithfulness');
    fixture.cases = fixture.cases.filter(({ split }) => split === 'development').slice(0, 3);
    const script = [true, true, true, false, true, true, true, null, true];
    let calls = 0;
    const model = fakeModel(() => {
      const label = script[calls++];
      if (label === null) throw new Error('offline');
      return replyFor(label as boolean);
    });
    const report = await calibrateRecipe(fixture, model, {}, { mode: 'development', trials: 3 });
    expect(report.trialAgreement).toEqual({ n: 2, unanimous: 1, rate: 0.5 });
    expect(report.results.map(({ caseId }) => caseId)).toEqual(
      fixture.cases.slice(0, 2).map(({ evalCase }) => evalCase.id),
    );
    expect(report.errors.map(({ caseId }) => caseId)).toEqual([fixture.cases[2]?.evalCase.id]);
    expect(report.usage).toMatchObject({ inputTokens: 24, outputTokens: 16, cost: 2 });
    expect(report.complete).toBe(false);
    expect(summaryLines(report).at(-1)).toBe('faithfulness: trials 3, unanimous 0.500 (1/2)');
  });

  it.each(['faithfulness', 'preference'])(
    'bounds individual calls for %s, including all trials',
    async (id) => {
      const fixture = fixtureOf(id);
      const runAt = async (concurrency: number) => {
        let open = 0;
        let peak = 0;
        const model = fakeModel(async () => {
          open += 1;
          peak = Math.max(peak, open);
          const { promise, resolve } = Promise.withResolvers<void>();
          setImmediate(resolve);
          await promise;
          open -= 1;
          return replyFor(id === 'preference' ? 'tie' : true);
        });
        const report = await calibrateRecipe(
          fixture,
          model,
          {},
          { mode: 'development', concurrency, trials: 3 },
        );
        expect(model.requests).toHaveLength(report.n * 3 * recipeOf(id).calls);
        expect(peak).toBe(concurrency);
        return report;
      };
      expect(await runAt(4)).toEqual(await runAt(1));
    },
  );

  it('does not estimate missing cost or reasoning usage', async () => {
    let calls = 0;
    const model = fakeModel(() => ({
      ...replyFor(true),
      usage: {
        inputTokens: 3,
        outputTokens: 2,
        ...(calls++ === 1 ? {} : { cost: 1, reasoningTokens: 1 }),
      },
    }));
    const report = await calibrateRecipe(
      oneCase('faithfulness'),
      model,
      {},
      { mode: 'development', trials: 3 },
    );
    expect(report.usage).toEqual({ inputTokens: 9, outputTokens: 6 });
  });
});

describe('the frozen trial count', () => {
  const fixtures = loaded.filter(({ fixture }) => fixture.id === 'faithfulness');

  it.each(shared.freezeMismatches)(
    'refuses a freeze of %s trials with %s',
    async (saved, current) => {
      const directory = await mkdtemp(join(tmpdir(), 'evalmany-trials-freeze-'));
      try {
        const file = join(directory, 'freeze.json');
        const model = fakeModel([]);
        const snapshot = await snapshotOf(fixtures, model, {}, saved);
        await freezeSnapshot(snapshot, 'development', file);
        const bytes = await readFile(file, 'utf8');
        expect(JSON.parse(bytes).trials).toBe(saved === 1 ? undefined : saved);
        await freezeSnapshot(await snapshotOf(fixtures, model, {}, saved), 'holdout', file);
        const changed = await snapshotOf(fixtures, model, {}, current);
        expect(changed.recipes).toEqual(snapshot.recipes);
        await expect(freezeSnapshot(changed, 'holdout', file)).rejects.toThrow(
          'do not tune on holdout',
        );
        expect(await readFile(file, 'utf8')).toBe(bytes);
        expect(model.requests).toEqual([]);
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
  );

  it('keeps default and explicit one-trial bytes and identities equal', async () => {
    const model = () => fakeModel(() => replyFor(true));
    const snapshot = await snapshotOf(fixtures, model(), {});
    const explicit = await snapshotOf(fixtures, model(), {}, 1);
    expect(JSON.stringify(explicit)).toBe(JSON.stringify(snapshot));
    const before = await calibrateRecipes(fixtures, model(), snapshot, { mode: 'development' });
    const after = await calibrateRecipes(fixtures, model(), explicit, {
      mode: 'development',
      trials: 1,
    });
    expect(JSON.stringify(after)).toBe(JSON.stringify(before));
    expect(after.reports[0]).not.toHaveProperty('trials');
    expect(after.reports[0]).not.toHaveProperty('trialResults');
    const firstAfter = after.reports[0];
    const firstBefore = before.reports[0];
    if (!(firstAfter && firstBefore)) throw new Error('Missing report');
    expect(summaryLines(firstAfter)).toEqual(summaryLines(firstBefore));
  });

  it('refuses a programmatic run with a different trial count before calls', async () => {
    const model = fakeModel([]);
    const snapshot = await snapshotOf(fixtures, model, {}, 3);
    await expect(
      calibrateRecipes(fixtures, model, snapshot, { mode: 'development', trials: 5 }),
    ).rejects.toThrow('trials must match the frozen trial count');
    expect(model.requests).toEqual([]);
  });
});

describe('repeated decision trials', () => {
  it.each([false, true])(
    'keeps each question breakdown and detects a changed losing-trial identity (%s)',
    async (changed) => {
      let calls = 0;
      const decisions = fromDecisionFunction('fake:decision', async (request) => {
        const trial = calls++;
        return {
          model: changed && trial === 0 ? 'other-snapshot' : 'snapshot',
          answers: request.questions.map((question) => {
            if (question.kind !== 'yesNo') throw new Error('Expected yes/no question');
            return {
              name: question.name,
              kind: question.kind,
              probability: trial === 0 ? 0.1 : 0.9,
            };
          }),
          usage: { inputTokens: 3, outputTokens: 2, cost: 0.25 },
        };
      });
      const report = await calibrateRecipe(
        oneCase('faithfulness'),
        decisions,
        {},
        { mode: 'development', trials: 3 },
      );
      expect(calls).toBe(3);
      expect(report.trialResults?.[0]?.judgeLabels).toEqual([false, true, true]);
      expect(report.complete).toBe(!changed);
      expect(report.usage).toMatchObject({ inputTokens: 9, outputTokens: 6, cost: 0.75 });
      if (changed) {
        expect(report.errors[0]?.message).toContain('the judge changed between trials');
        expect(report.decisionResults).toEqual([]);
        expect(report.trialAgreement).toEqual({ n: 0, unanimous: 0, rate: null });
        expect(report.replyModels).toEqual(['other-snapshot', 'snapshot']);
      } else {
        const result = report.decisionResults?.[0];
        expect(report.results[0]?.judgeLabel).toBe(true);
        expect(result?.trials).toHaveLength(3);
        expect(result?.questions).toEqual(result?.trials?.[1]?.questions);
        expect(result?.confidence).toBe(result?.trials?.[1]?.confidence);
        expect(result?.trials?.[0]?.questions).not.toEqual(result?.questions);
        const single = await calibrateRecipe(
          oneCase('faithfulness'),
          decisions,
          {},
          { mode: 'development' },
        );
        expect(report.judge).toEqual(single.judge);
      }
    },
  );
});

describe('the judge identity across calibration trial counts', () => {
  it.each(shared.identityTrials)(
    'keeps the single-trial judge identity at %s trials',
    async (trials) => {
      const settings = { temperature: 0.25 };
      for (const id of [
        'faithfulness',
        'context-sufficiency',
        'preference',
        'conversation-turn-faithfulness',
      ]) {
        const recipe = recipeOf(id);
        const fixture = oneCase(id);
        const label = recipe.labels[0] ?? true;
        const single = await calibrateRecipe(
          fixture,
          fakeModel(repliesFor(recipe, label)),
          settings,
          { mode: 'development' },
        );
        const repeated = await calibrateRecipe(
          fixture,
          fakeModel(Array.from({ length: trials }, () => repliesFor(recipe, label)).flat()),
          settings,
          { mode: 'development', trials },
        );
        expect(single.judge).not.toBeNull();
        expect(repeated.judge).toEqual(single.judge);
      }
    },
  );
});
