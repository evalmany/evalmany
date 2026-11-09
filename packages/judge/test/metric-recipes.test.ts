import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ModelReply, Scorer } from '@trialkit/core';
import { describe, expect, it } from 'vitest';
import {
  calibrateRecipes,
  freezeSnapshot,
  type RecipeFixture,
  readFixtures,
  recipeJudge,
  snapshotOf,
} from '../../../examples/metric-recipes/calibrate.js';
import {
  calibrate,
  ragContextSufficiencyV1,
  rubricV2,
  trajectoryJudge,
  trajectoryV1,
} from '../src/index.js';
import { fakeModel } from './helpers.js';

const loaded = await readFixtures();
const fixtures = loaded.map(({ fixture }) => fixture);

function replyFor(label: boolean | string): Partial<ModelReply> {
  return {
    json:
      typeof label === 'boolean'
        ? { reason: 'Recorded evidence.', pass: label }
        : { reason: 'Recorded evidence.', label },
    usage: { inputTokens: 3, outputTokens: 2, cost: 0.01 },
  };
}

function opposite(label: boolean | string): boolean | string {
  return typeof label === 'boolean' ? !label : 'insufficient';
}

function expectSelectedEvidence(
  fixture: RecipeFixture,
  item: RecipeFixture['cases'][number],
  user: string,
) {
  if (fixture.id.startsWith('agent-')) {
    expect(user).not.toContain(item.output.answer);
    for (const span of item.spans ?? []) expect(user).toContain(`"spanId":"${span.spanId}"`);
    expect(user).toContain(JSON.stringify(item.evalCase.input).slice(1, -1));
  } else {
    expect(user).toContain(item.evalCase.input.question);
  }
  if (fixture.id === 'rag-context-sufficiency') {
    expect(user).toContain(item.output.sources);
    expect(user).not.toContain(item.output.answer);
    expect(user).not.toContain('<context>');
  }
  if (fixture.id === 'rag-faithfulness') expect(user).toContain(item.output.sources);
  if (fixture.id.startsWith('conversation-')) {
    for (const [turnIndex, turn] of (item.evalCase.input.history ?? []).entries()) {
      expect(user).toContain(`T${turnIndex + 1} (${turn.role}): ${turn.content}`);
    }
  }
}

describe('metric recipe fixtures and fake calibration (not judge accuracy)', () => {
  it('has original MIT cases, rationales and a balanced development/holdout split', () => {
    expect(fixtures).toHaveLength(7);
    for (const fixture of fixtures) {
      expect(fixture.provenance.license).toBe('MIT');
      expect(fixture.provenance.source).toContain('Original fictional');
      expect(fixture.cases).toHaveLength(12);
      expect(new Set(fixture.cases.map(({ evalCase }) => evalCase.id)).size).toBe(12);
      for (const split of ['development', 'holdout']) {
        const cases = fixture.cases.filter((item) => item.split === split);
        expect(cases).toHaveLength(6);
        const counts = new Map<boolean | string, number>();
        for (const item of cases) {
          counts.set(item.label, (counts.get(item.label) ?? 0) + 1);
          expect(item.rationale.length).toBeGreaterThan(0);
        }
        const expected = fixture.choices
          ? { sufficient: 2, insufficient: 2, conflicting: 2 }
          : { true: 3, false: 3 };
        expect(Object.fromEntries(counts)).toEqual(expected);
      }
    }
  });

  it.each(fixtures)('$id replays every label, selected evidence and usage', async (fixture) => {
    const model = fakeModel(fixture.cases.map(({ label }) => replyFor(label)));
    const judge = recipeJudge(fixture, model);
    const labeled = fixture.cases.map((item) => ({
      ...item,
      evalCase: { ...item.evalCase, expected: 'PRIVATE REFERENCE MUST NOT BE SENT' },
    }));
    const report = await calibrate(judge, labeled, { concurrency: 1 });
    expect(judge.version).toBe(`${fixture.id}@1`);
    expect(report).toMatchObject({ n: 12, agreement: 1, kappa: 1, disagreements: [], errors: [] });
    expect(report.usage).toMatchObject({ inputTokens: 36, outputTokens: 24 });
    expect(report.usage.cost).toBeCloseTo(0.12);
    expect(model.requests).toHaveLength(12);
    for (const [index, request] of model.requests.entries()) {
      const item = fixture.cases[index];
      if (!item) throw new Error('Missing fixture case');
      const user = request.messages[1]?.content ?? '';
      expect(user).not.toContain('PRIVATE REFERENCE MUST NOT BE SENT');
      expect(request).not.toHaveProperty('temperature');
      expectSelectedEvidence(fixture, item, user);
    }
  });

  it.each(fixtures)(
    '$id keeps disagreements apart from malformed replies and model errors',
    async (fixture) => {
      let calls = 0;
      const model = fakeModel(() => {
        const index = calls++;
        const item = fixture.cases[index];
        if (!item) throw new Error('Missing fixture case');
        if (index === 2) throw new Error('offline model exception');
        if (index === 1)
          return { ...replyFor(item.label), json: { reason: 'unreadable', extra: true } };
        return replyFor(index === 0 ? opposite(item.label) : item.label);
      });
      const report = await calibrate(recipeJudge(fixture, model), fixture.cases, {
        concurrency: 1,
      });
      const first = fixture.cases[0];
      if (!first) throw new Error('Missing fixture case');
      expect(report.n).toBe(10);
      expect(report.agreement).toBe(0.9);
      expect(report.disagreements).toEqual([
        {
          caseId: first.evalCase.id,
          human: first.label,
          judge: opposite(first.label),
          reason: 'Recorded evidence.',
        },
      ]);
      expect(report.errors.map(({ caseId }) => caseId)).toEqual(
        fixture.cases.slice(1, 3).map(({ evalCase }) => evalCase.id),
      );
      expect(report.errors[0]?.message).toContain('judge reply unreadable');
      expect(report.errors[1]?.message).toContain(
        'judge model call failed: offline model exception',
      );
      expect(report.usage).toMatchObject({ inputTokens: 33, outputTokens: 22 });
      expect(
        Object.values(report.confusion)
          .flatMap(Object.values)
          .reduce((sum, count) => sum + count, 0),
      ).toBe(10);
    },
  );

  it.each(fixtures.filter((fixture) => fixture.id.startsWith('agent-')))(
    '$id rejects absent, empty and invalid spans before calling the model',
    async (fixture) => {
      const item = fixture.cases[0];
      if (!item) throw new Error('Missing fixture case');
      for (const spans of [undefined, [], [item.spans?.[0], item.spans?.[0]]]) {
        const model = fakeModel([]);
        const labeled = {
          evalCase: item.evalCase,
          output: item.output,
          label: item.label,
          ...(spans && { spans }),
        };
        const report = await calibrate(recipeJudge(fixture, model), [
          labeled,
        ] as typeof fixture.cases);
        expect(report.n).toBe(0);
        expect(report.errors).toHaveLength(1);
        expect(report.errors[0]?.message).toMatch(
          /recorded spans are required|spanId must be unique/,
        );
        expect(report.disagreements).toEqual([]);
        expect(model.requests).toEqual([]);
      }
    },
  );

  it('replays case-local spans once, in order, through core validation without changing the input', async () => {
    const fixture = fixtures.find((item) => item.id === 'agent-task-completion');
    if (!fixture) throw new Error('Missing completion fixture');
    const labeled = fixture.cases.slice(0, 2);
    const before = JSON.stringify(labeled);
    const seen: string[][] = [];
    const judge: Scorer<unknown, unknown> = {
      name: 'span-evidence',
      version: '1',
      score({ spans, ctx, evalCase }) {
        expect(spans).toEqual(labeled.find((item) => item.evalCase.id === evalCase.id)?.spans);
        expect(ctx.spans).toEqual(spans);
        expect(Object.isFrozen(spans?.[0])).toBe(true);
        seen.push((spans ?? []).map(({ spanId }) => spanId));
        return { value: 1, pass: true };
      },
    };
    for (let repeat = 0; repeat < 2; repeat += 1) {
      const report = await calibrate(judge, labeled, { concurrency: 1 });
      expect(report.errors).toEqual([]);
      expect(report.n).toBe(2);
    }
    expect(seen).toEqual([['tool-1', 'final'], ['final'], ['tool-1', 'final'], ['final']]);
    expect(JSON.stringify(labeled)).toBe(before);
  });

  it('validates trajectory templates eagerly and preserves its explicit undefined default', () => {
    const common = { model: fakeModel([]), rubric: 'Assess recorded evidence.' };
    expect(() => trajectoryJudge({ ...common, template: ragContextSufficiencyV1 })).toThrow(
      'needs "verdict"',
    );
    expect(() => trajectoryJudge({ ...common, template: rubricV2 })).toThrow(
      'set the context option',
    );
    expect(
      trajectoryJudge({ ...common, template: undefined } as unknown as Parameters<
        typeof trajectoryJudge
      >[0]).version,
    ).toBe(`${trajectoryV1.id}@1`);
  });

  it('the person-run example saves complete metadata and rejects an empty calibration', async () => {
    let index = 0;
    const labels = fixtures.flatMap((fixture) =>
      fixture.cases.filter((item) => item.split === 'development').map(({ label }) => label),
    );
    const model = fakeModel(() => {
      const label = labels[index++];
      if (label === undefined) throw new Error('Missing scripted label');
      return replyFor(label);
    });
    const report = await calibrateRecipes(loaded, model, {}, 'development');
    expect(report.complete).toBe(true);
    expect(report.reports).toHaveLength(7);
    expect(report.reports.every((item) => item.n === 6 && item.errors.length === 0)).toBe(true);
    expect(
      report.recipes.every(
        (item) => item.promptHash.startsWith('sha256:') && item.fixtureRevision === '1',
      ),
    ).toBe(true);
    expect(await snapshotOf(loaded, model, { temperature: 0.2 })).not.toEqual(
      await snapshotOf(loaded, model, {}),
    );
    await expect(calibrateRecipes([], model, {}, 'development')).rejects.toThrow('all seven');
  });

  it('requires all n and zero errors without turning an outage into disagreement', async () => {
    const model = fakeModel(() => ({ json: { reason: 'unreadable', pass: 'yes' } }));
    const report = await calibrateRecipes(loaded, model, {}, 'holdout');
    expect(report.complete).toBe(false);
    expect(report.reports.every((item) => item.n === 0 && item.errors.length === 6)).toBe(true);
    expect(report.reports.every((item) => item.disagreements.length === 0)).toBe(true);
  });

  it('requires a freeze before holdout and refuses changed models, settings, prompts or fixtures', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'trialkit-metric-freeze-'));
    try {
      const file = join(directory, 'freeze.json');
      const snapshot = await snapshotOf(loaded, fakeModel([]), {});
      await expect(freezeSnapshot(snapshot, 'holdout', file)).rejects.toThrow();
      await freezeSnapshot(snapshot, 'development', file);
      await freezeSnapshot(snapshot, 'holdout', file);
      for (const changed of [
        { ...snapshot, model: 'different:model' },
        { ...snapshot, settings: { temperature: 0.2 } },
        ...['template', 'templateHash', 'promptHash', 'fixtureHash', 'fixtureRevision'].map(
          (field) => ({
            ...snapshot,
            recipes: snapshot.recipes.map((item, index) =>
              index === 0 ? { ...item, [field]: 'changed' } : item,
            ),
          }),
        ),
      ]) {
        await expect(freezeSnapshot(changed, 'holdout', file)).rejects.toThrow(
          'do not tune on holdout',
        );
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
