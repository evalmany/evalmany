import { expect, it } from 'vitest';
import { runEval, type UsageInput } from '../src/index.js';
import { readSpec } from './helpers.js';

const fixture = readSpec<{
  known: UsageInput;
  rows: { steps: string[]; cost: number | null; taskCost: number | null; scorerCost?: number }[];
}>('fixtures/usage-presence.json');
it.each(fixture.rows)('keeps contribution presence for $steps', async (row) => {
  let step = '';
  const result = await runEval({
    name: 'presence',
    dataset: { cases: row.steps.map((input, i) => ({ id: String(i), input })) },
    task: (input, ctx) => {
      step = input;
      if (input === 'task') ctx.addUsage(fixture.known);
      if (input === 'zero') ctx.addUsage({ inputTokens: 0 });
      if (input === 'skip') ctx.skip('before a call');
      return 'ok';
    },
    scorers: [
      {
        name: 'pass',
        version: '1',
        score: ({ ctx }) => {
          if (step === 'scorer') ctx.addUsage(fixture.known);
          return { value: 1, pass: true };
        },
      },
    ],
  });
  expect(result.summary.usage?.cost ?? null).toBe(row.cost);
  expect(result.summary.usage?.cachedInputTokens ?? null).toBe(
    row.cost === null ? null : row.steps.filter((s) => s === 'task' || s === 'scorer').length,
  );
  if (row.scorerCost !== undefined) {
    expect(result.summary.usageBy?.task?.cost).toBe(row.taskCost);
    expect(result.summary.usageBy?.scorers?.cost).toBe(row.scorerCost);
    expect(result.summary.usageBy?.task?.cachedInputTokens).toBe(1);
    expect(result.summary.usageBy?.task?.reasoningTokens).toBe(1);
  }
});

it('refuses a run attribution overflow without committing any total', async () => {
  const mixed = readSpec<{
    mixedKnownCost: {
      task: UsageInput;
      scorer: UsageInput;
      accepted: UsageInput;
      taskCost: number;
    };
  }>('fixtures/usage-overflow.json').mixedKnownCost;
  const result = await runEval(
    {
      name: 'atomic attribution',
      dataset: { cases: ['a', 'b'].map((id) => ({ id, input: id })) },
      task: (_, ctx) => {
        ctx.addUsage(mixed.task);
        return 'ok';
      },
      scorers: [
        {
          name: 'usage',
          version: '1',
          score: ({ ctx }) => {
            ctx.addUsage(mixed.scorer);
            return { value: 1, pass: true };
          },
        },
      ],
    },
    { tokenBudget: 100 },
  );
  expect(result.cases.map((c) => c.outcome)).toEqual(['pass', 'error']);
  expect(result.cases[1]?.trials[0]?.usage).toBeUndefined();
  expect(result.summary.usage).toEqual(mixed.accepted);
  expect(result.summary.usageBy?.task).toEqual({ ...mixed.task, outputTokens: 0 });
  expect(result.summary.usageBy?.scorers).toEqual({ ...mixed.scorer, inputTokens: 0 });
});
