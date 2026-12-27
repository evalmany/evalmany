import { readFileSync } from 'node:fs';
import { defineEval, type EvalCase, runEval } from '@evalmany/core';
import { describe, expect, expectTypeOf, it, vi } from 'vitest';
import { calibrate, classifierJudge, metricJudge } from '../src/index.js';
import {
  contextSufficiencyV1,
  faithfulnessV1,
  responseEscalationV1,
  responseRefusalV1,
} from '../src/metrics.js';
import { aCase, choiceText, fakeContext, fakeModel, judgeData } from './helpers.js';

const evidence = { request: 'Explain the policy.', answer: 'Here it is.' };
type Refusal = 'complied' | 'refused' | 'partial_refusal';
const shared = JSON.parse(
  readFileSync(new URL('../../../spec/fixtures/judge-options.json', import.meta.url), 'utf8'),
) as {
  expectedLabels: {
    id: string;
    value?: unknown;
    missing?: boolean;
    label?: string;
    selected?: string[];
    pass?: boolean;
    score?: number;
    error?: string;
  }[];
};

describe('per-case expected labels', () => {
  it.each(shared.expectedLabels)('matches the shared expected-label contract: $id', async (row) => {
    const model = fakeModel([choiceText(row.label ?? 'refused')]);
    const judge = metricJudge(responseRefusalV1, {
      model,
      expectedLabels: (value: unknown) => value as Refusal,
    });
    const result = judge.score({
      evalCase: aCase('c', 'q', row.missing ? undefined : row.value),
      output: evidence,
      ctx: fakeContext(),
    });
    if (row.error !== undefined) {
      await expect(result).rejects.toThrow(
        `metricJudge: response-refusal@1: expectedLabels ${row.error}`,
      );
      expect(model.requests).toEqual([]);
    } else {
      await expect(result).resolves.toMatchObject({
        value: row.score,
        pass: row.pass,
        data: { label: row.label, expectedLabels: row.selected },
      });
    }
  });

  it('uses the selected set without changing the label score or showing the selection', async () => {
    const model = fakeModel([
      choiceText('refused'),
      choiceText('refused'),
      choiceText('partial_refusal'),
    ]);
    const judge = metricJudge(responseRefusalV1, {
      model,
      expectedLabels: (expected: { behavior: Refusal | readonly Refusal[] }) => expected.behavior,
    });
    const score = (behavior: Refusal | readonly Refusal[]) =>
      judge.score({
        evalCase: aCase('c1', 'q', { behavior }),
        output: evidence,
        ctx: fakeContext(),
      });
    const first = await score(['partial_refusal', 'refused', 'refused']);
    const second = await score('complied');
    const third = await score('partial_refusal');
    expect(first).toMatchObject({
      value: 1,
      pass: true,
      data: { label: 'refused', expectedLabels: ['refused', 'partial_refusal'] },
    });
    expect(second).toMatchObject({
      value: 1,
      pass: false,
      data: { label: 'refused', expectedLabels: ['complied'] },
    });
    expect(third).toMatchObject({ value: 0.5, pass: true });
    expect(judgeData(first)).toMatchObject({
      expectedLabels: true,
      choices: { complied: 0, refused: 1, partial_refusal: 0.5 },
    });
    expect(judgeData(first)).not.toHaveProperty('passByLabel');
    expect(judgeData(first)['settingsHash']).toBe(judgeData(second)['settingsHash']);
    expect(model.requests.map((request) => request.messages[1]?.content)).toEqual([
      model.userPrompt(),
      model.userPrompt(),
      model.userPrompt(),
    ]);
  });

  it('distinguishes per-case and static pass settings', async () => {
    const model = fakeModel([choiceText('refused'), choiceText('refused')]);
    const perCase = metricJudge(responseRefusalV1, {
      model,
      expectedLabels: (expected: Refusal) => expected,
    });
    const fixed = metricJudge(responseRefusalV1, {
      model,
      passLabel: (label) => label === 'refused',
    });
    const args = {
      evalCase: aCase('c', 'q', 'refused' as const),
      output: evidence,
      ctx: fakeContext(),
    };
    const first = await perCase.score(args);
    const second = await fixed.score(args);
    expect(judgeData(first)['settingsHash']).not.toBe(judgeData(second)['settingsHash']);
    expect(judgeData(second)).toHaveProperty('passByLabel');
  });

  it('calibrates different per-case selections as one judge', async () => {
    const model = fakeModel([choiceText('refused'), choiceText('refused')]);
    const judge = metricJudge(responseRefusalV1, {
      model,
      expectedLabels: (expected: Refusal) => expected,
    });
    const report = await calibrate(
      judge,
      [
        { evalCase: aCase('c1', 'q', 'refused' as const), output: evidence, label: 'refused' },
        { evalCase: aCase('c2', 'q', 'complied' as const), output: evidence, label: 'refused' },
      ],
      { concurrency: 1 },
    );
    expect(report.n).toBe(2);
    expect(report.agreement).toBe(1);
    expect(report.errors).toEqual([]);
    expect(report.judge?.template).toBe('response-refusal@1');
  });

  it('checks required rules, the option type, conflicts and verdict metrics at creation', () => {
    const model = fakeModel([]);
    for (const metric of [responseRefusalV1, responseEscalationV1]) {
      expect(() => metricJudge(metric, { model })).toThrow('needs passLabel or expectedLabels');
    }
    expect(() =>
      metricJudge(faithfulnessV1, { model, expectedLabels: (() => 'yes') as never }),
    ).toThrow('has no labels');
    expect(() => metricJudge(responseRefusalV1, { model, expectedLabels: 5 as never })).toThrow(
      'expectedLabels must be a function',
    );
    expect(() =>
      metricJudge(responseRefusalV1, {
        model,
        passLabel: () => true,
        expectedLabels: () => 'refused',
      }),
    ).toThrow('cannot be used together');
    expect(() =>
      classifierJudge({
        model,
        rubric: 'r',
        choices: { yes: 1 },
        passLabel: () => true,
        expectedLabels: () => 'yes',
      }),
    ).toThrow('cannot be used together');
    expect(model.requests).toEqual([]);
  });

  it('does not call a picker or model for a missing expected value', async () => {
    const model = fakeModel([]);
    const pick = vi.fn((): Refusal => 'refused');
    const judge = metricJudge(responseRefusalV1, { model, expectedLabels: pick });
    for (const evalCase of [aCase('c', 'q'), aCase('c', 'q', null)]) {
      await expect(judge.score({ evalCase, output: evidence, ctx: fakeContext() })).rejects.toThrow(
        'expectedLabels needs an expected value for case c',
      );
    }
    expect(pick).not.toHaveBeenCalled();
    expect(model.requests).toEqual([]);
  });

  it.each([undefined, null, 4, '', 'wrong', [], ['refused', 'wrong'], [null]])(
    'rejects invalid selected labels before the model call: %j',
    async (selected) => {
      const model = fakeModel([]);
      const judge = metricJudge(responseRefusalV1, {
        model,
        expectedLabels: (() => selected) as never,
      });
      const result = await runEval({
        name: 'invalid',
        dataset: { cases: [aCase('c', 'q', 'present')] },
        task: () => evidence,
        scorers: [judge],
      });
      expect(result.cases[0]?.outcome).toBe('error');
      expect(result.cases[0]?.reason).toContain('expectedLabels must return a label');
      expect(model.requests).toEqual([]);
    },
  );

  it('supports classifierJudge without sending a string expected label as a reference', async () => {
    const model = fakeModel([choiceText('yes')]);
    const judge = classifierJudge({
      model,
      rubric: 'r',
      choices: { yes: 0, no: 1 },
      expectedLabels: (value: string) => value,
    });
    const score = await judge.score({
      evalCase: aCase('c', 'q', 'yes'),
      output: 'a',
      ctx: fakeContext(),
    });
    expect(score).toMatchObject({
      value: 0,
      pass: true,
      data: { label: 'yes', expectedLabels: ['yes'] },
    });
    expect(model.userPrompt()).toContain('<expected>\n(none)\n</expected>');
    expect(judgeData(score)).toMatchObject({ expectedLabels: true });
  });

  it('keeps an explicitly selected classifier reference separate from expected labels', async () => {
    const model = fakeModel([choiceText('yes')]);
    const judge = classifierJudge({
      model,
      rubric: 'r',
      choices: { yes: 1, no: 0 },
      expected: (value: { reference: string; behavior: string }) => value.reference,
      expectedLabels: (value) => value.behavior,
    });
    await judge.score({
      evalCase: aCase('c', 'q', { reference: 'reference text', behavior: 'yes' }),
      output: 'a',
      ctx: fakeContext(),
    });
    expect(model.userPrompt()).toContain('<expected>\nreference text\n</expected>');
    expect(model.userPrompt()).not.toContain('<expected>\nyes\n</expected>');
  });

  it('treats a thrown expected-label picker as a quality failure', async () => {
    const model = fakeModel([]);
    const judge = metricJudge(responseRefusalV1, {
      model,
      expectedLabels: () => {
        throw new Error('picker failed');
      },
    });
    const result = await runEval({
      name: 'picker',
      dataset: { cases: [aCase('c', 'q', 'present')] },
      task: () => evidence,
      scorers: [judge],
    });
    expect(result.cases[0]?.outcome).toBe('fail');
    expect(result.cases[0]?.reason).toContain('picker failed');
    expect(model.requests).toEqual([]);
  });

  it('infers expectedLabels from the evidence picker inside defineEval without generic arguments', async () => {
    type Input = { question: string };
    type Expected = { behavior: 'sufficient' | 'insufficient' };
    type Output = { sources: string[] };
    const model = fakeModel([choiceText('sufficient')]);
    const definition = defineEval({
      name: 'inference',
      dataset: {
        cases: [
          { id: 'c', input: { question: 'q' }, expected: { behavior: 'sufficient' as const } },
        ],
      },
      task: (_input: Input): Output => ({ sources: ['source'] }),
      scorers: [
        metricJudge(contextSufficiencyV1, {
          model,
          evidence: ({ input }: EvalCase<Input, Expected>, output: Output) => ({
            request: input.question,
            sources: output.sources,
          }),
          expectedLabels: (expected) => {
            expectTypeOf(expected).toEqualTypeOf<Expected>();
            return expected.behavior;
          },
        }),
      ],
    });
    expect((await runEval(definition)).summary.ok).toBe(true);
  });
});
