import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { createTestSuite } from '../src/adapter.js';
import { defineEval, type EvalmanyEvent, runEval, type TokenUsage } from '../src/index.js';
import { isolatedTests } from './adapter-support.js';
import { readSpec } from './helpers.js';

const fixture = JSON.parse(
  readFileSync(new URL('../../../spec/fixtures/usage-aggregation.json', import.meta.url), 'utf8'),
) as { task: TokenUsage; scorers: TokenUsage; total: TokenUsage };
const pass = { name: 'pass', version: '1', score: () => ({ value: 1, pass: true }) };

describe('usage and cost', () => {
  it('records task and scorer usage separately and totals both in the trial and run', async () => {
    const events: EvalmanyEvent[] = [];
    const result = await runEval(
      defineEval({
        name: 'usage',
        dataset: { cases: [{ id: 'one', input: 'a' }] },
        task: (input, ctx) => {
          ctx.addUsage(fixture.task);
          return input;
        },
        scorers: [
          {
            name: 'judge',
            version: '1',
            score: ({ ctx }) => {
              ctx.addUsage(fixture.scorers);
              return { value: 1, pass: true };
            },
          },
        ],
      }),
      {
        reporters: [
          {
            onEvent: (event) => {
              events.push(event);
            },
          },
        ],
      },
    );
    expect(result.cases[0]?.trials[0]?.usage).toEqual(fixture.total);
    expect(result.cases[0]?.trials[0]?.usageBy).toEqual({
      task: fixture.task,
      scorers: fixture.scorers,
    });
    expect(result.summary.usage).toEqual(fixture.total);
    expect(result.summary.usageBy).toEqual({ task: fixture.task, scorers: fixture.scorers });
    expect(events.find((e) => e.type === 'TrialCompleted')).toMatchObject({
      usage: fixture.total,
      usageBy: { task: fixture.task, scorers: fixture.scorers },
    });
  });

  it('keeps scorer usage separate from overlapping test-body usage', async () => {
    const events: EvalmanyEvent[] = [];
    const gate = Promise.withResolvers<void>();
    const suite = createTestSuite(
      'usage attribution',
      {
        task: (input: string, ctx) => {
          ctx.addUsage(fixture.task);
          return input;
        },
        reporters: [
          {
            onEvent: (event) => {
              events.push(event);
            },
          },
        ],
      },
      (evalIt) => {
        evalIt('one', async (ctx) => {
          const output = await ctx.run('a');
          const scored = ctx.score(
            {
              name: 'judge',
              version: '1',
              score: async ({ ctx: scorerCtx }) => {
                scorerCtx.addUsage(fixture.scorers);
                await gate.promise;
                return { value: 1, pass: true };
              },
            },
            output,
          );
          ctx.addUsage({
            inputTokens: 1,
            outputTokens: 0,
            cachedInputTokens: 0,
            reasoningTokens: 0,
            cost: 0,
          });
          gate.resolve();
          await scored;
        });
      },
    );
    await isolatedTests(suite)[0]?.run();
    await suite.close();
    expect(events.find((event) => event.type === 'TrialCompleted')).toMatchObject({
      usageBy: { task: { ...fixture.task, inputTokens: 101 }, scorers: fixture.scorers },
    });
  });

  it('records metric names that are object prototype keys', async () => {
    const result = await runEval(
      defineEval({
        name: 'metric names',
        dataset: { cases: [{ id: 'one', input: 1 }] },
        task: (input, ctx) => {
          ctx.metric('__proto__', 2);
          ctx.metric('constructor', 3);
          return input;
        },
        scorers: [pass],
      }),
    );
    expect(Object.entries(result.cases[0]?.trials[0]?.metrics ?? {})).toEqual([
      ['__proto__', 2],
      ['constructor', 3],
    ]);
  });

  it.each(['cachedInputTokens', 'reasoningTokens', 'cost'] as const)(
    'rejects invalid %s',
    async (field) => {
      const result = await runEval(
        defineEval({
          name: 'invalid',
          dataset: { cases: [{ id: 'one', input: 1 }] },
          task: (input, ctx) => {
            ctx.addUsage({ [field]: -1 });
            return input;
          },
          scorers: [pass],
        }),
      );
      expect(result.cases[0]?.outcome).toBe('error');
      expect(result.cases[0]?.reason).toContain('finite and >= 0');
    },
  );

  it('does not invent a cost when one usage call has no cost', async () => {
    const result = await runEval(
      defineEval({
        name: 'unknown',
        dataset: { cases: [{ id: 'one', input: 1 }] },
        task: (input, ctx) => {
          ctx.addUsage({ inputTokens: 1, cost: 0.01 });
          ctx.addUsage({ outputTokens: 2 });
          return input;
        },
        scorers: [pass],
      }),
    );
    expect(result.cases[0]?.trials[0]?.usage?.cost).toBeUndefined();
    expect(result.summary.usage.cost).toBeUndefined();
  });
});

it.each(['task', 'scorers'] as const)('does not merge unknown cost from %s', async (source) => {
  const { unknownTrialCost: row } = readSpec<{
    unknownTrialCost: { trials: number; calls: TokenUsage[]; total: TokenUsage };
  }>('fixtures/usage-overflow.json');
  const result = await runEval({
    name: 'unknown trial cost',
    dataset: { cases: [{ id: 'a', input: 'a' }] },
    trials: row.trials,
    earlyStop: false,
    task: (input, ctx) => {
      if (source === 'task') for (const usage of row.calls) ctx.addUsage(usage);
      return input;
    },
    scorers: [
      {
        ...pass,
        score: ({ ctx }) => {
          if (source === 'scorers') for (const usage of row.calls) ctx.addUsage(usage);
          return pass.score();
        },
      },
    ],
  });
  expect(result.cases[0]?.trials.map((trial) => trial.outcome)).toEqual(['pass', 'pass']);
  expect(result.summary.usage).toEqual(row.total);
  const by = source === 'scorers' ? { scorers: row.total } : undefined;
  expect(result.summary.usageBy).toEqual(by);
});
