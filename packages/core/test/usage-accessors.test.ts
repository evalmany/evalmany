import { expect, it } from 'vitest';
import { isMisuse } from '../src/errors.js';
import { runEval, type UsageInput } from '../src/index.js';
import { UsageTotals } from '../src/usage.js';
import { memoryReporter } from './helpers.js';

it.each(['task', 'scorers'] as const)('reads prototype usage fields once for %s', (source) => {
  const reads: Record<string, number> = {};
  const field = (name: string, value: unknown) => ({
    get: () => {
      reads[name] = (reads[name] ?? 0) + 1;
      return value;
    },
  });
  const inputDetails = Object.create(null, { cacheReadTokens: field('cacheReadTokens', 2.4) });
  const outputDetails = Object.create(null, { reasoningTokens: field('nestedReasoning', 3.4) });
  const usage: UsageInput = Object.create(
    Object.create(null, {
      inputTokens: field('inputTokens', 1.4),
      outputTokens: field('outputTokens', 0.4),
      cachedInputTokens: field('cachedInputTokens', undefined),
      reasoningTokens: field('reasoningTokens', undefined),
      inputTokenDetails: field('inputTokenDetails', inputDetails),
      outputTokenDetails: field('outputTokenDetails', outputDetails),
      cost: field('cost', 0.5),
    }),
  );
  const totals = new UsageTotals();
  if (source === 'task') totals.addTask(usage);
  else totals.addScorer(usage);
  const expected = {
    inputTokens: 1,
    outputTokens: 0,
    cachedInputTokens: 2,
    reasoningTokens: 3,
    cost: 0.5,
  };
  expect(totals.all.snapshot()).toEqual(expected);
  expect(totals[source].snapshot()).toEqual(expected);
  expect(Object.keys(reads)).toHaveLength(9);
  expect(Object.values(reads)).toEqual(Array(9).fill(1));
});

it('uses one stateful getter contribution for total, attribution and the next-case budget', async () => {
  let reads = 0;
  const tasks: string[] = [];
  let scorerEntries = 0;
  const result = await runEval(
    {
      name: 'getter budget',
      dataset: {
        cases: [
          { id: 'a', input: 'a' },
          { id: 'b', input: 'b' },
        ],
      },
      task: (input) => {
        tasks.push(input);
        return input;
      },
      scorers: [
        {
          name: 'usage',
          version: '1',
          score: ({ ctx }) => {
            scorerEntries++;
            ctx.addUsage({
              get inputTokens() {
                return ++reads;
              },
            });
            return { value: 1, pass: true };
          },
        },
      ],
    },
    { tokenBudget: 1 },
  );
  expect(reads).toBe(1);
  expect(tasks).toEqual(['a']);
  expect(scorerEntries).toBe(1);
  expect(result.cases.map((row) => row.outcome)).toEqual(['pass', 'skip']);
  expect(result.summary.usage.inputTokens).toBe(1);
  expect(result.summary.usageBy?.scorers?.inputTokens).toBe(1);
  expect(result.summary.stoppedBy).toBe('tokenBudget');
});

it('decides absence from the first and only field read', () => {
  let reads = 0;
  const totals = new UsageTotals();
  totals.addScorer({
    get inputTokens() {
      return reads++ === 0 ? undefined : 1;
    },
  });
  expect(reads).toBe(1);
  expect(totals.all.recorded).toBe(false);
  expect(totals.scorers.recorded).toBe(false);
  expect(totals.by()).toBeUndefined();
});

it.each(['error', 'usage'] as const)('reads a throwing getter once (%s)', async (source) => {
  let inputReads = 0;
  let outputReads = 0;
  const tasks: string[] = [];
  let entries = 0;
  const reporter = memoryReporter();
  const original = new Error('unreadable outputTokens');
  const usage = {
    get inputTokens() {
      inputReads++;
      return 100;
    },
    get outputTokens(): number {
      outputReads++;
      throw source === 'usage' ? usage : original;
    },
    get status(): number {
      return this.outputTokens;
    },
  };
  const result = await runEval(
    {
      name: 'throwing usage getter',
      dataset: {
        cases: [
          { id: 'a', input: 'a' },
          { id: 'b', input: 'b' },
        ],
      },
      task: (input) => {
        tasks.push(input);
        return input;
      },
      scorers: [
        {
          name: 'usage',
          version: '1',
          score: ({ ctx }) => {
            entries++;
            ctx.addUsage({ inputTokens: 1, cost: 2 });
            try {
              ctx.addUsage(usage);
            } catch (error) {
              expect((error as Error).cause).toBe(source === 'usage' ? usage : original);
              throw error;
            }
            return { value: 1, pass: true };
          },
        },
      ],
    },
    { tokenBudget: 1, reporters: [reporter] },
  );
  const trial = result.cases[0]?.trials[0];
  expect(trial?.outcome).toBe('error');
  expect(trial?.errorClass).toBe('misuse');
  expect(trial?.error?.message).toContain('addUsage');
  const completed = reporter.events.find((event) => event.type === 'TrialCompleted');
  expect(completed?.error).toEqual(trial?.error);
  if (source === 'error') {
    expect(trial?.error?.message).toContain('unreadable outputTokens');
    expect(trial?.error?.cause?.message).toBe('unreadable outputTokens');
  }
  expect(inputReads).toBe(1);
  expect(outputReads).toBe(1);
  expect(entries).toBe(1);
  expect(tasks).toEqual(['a']);
  expect(result.cases[1]?.outcome).toBe('skip');
  expect(result.summary.usage).toEqual({ inputTokens: 1, outputTokens: 0, cost: 2 });
  expect(result.summary.usageBy?.scorers).toEqual(result.summary.usage);
  expect(result.summary.stoppedBy).toBe('tokenBudget');
  expect(result.summary.ok).toBe(false);
});

it('leaves contribution presence unset after a throwing prototype detail getter', () => {
  const totals = new UsageTotals();
  const usage = Object.create({
    get inputTokenDetails() {
      throw new Error('unreadable details');
    },
  });
  let caught: unknown;
  try {
    totals.addScorer(usage);
  } catch (error) {
    caught = error;
  }
  expect(isMisuse(caught)).toBe(true);
  expect(totals.all.recorded).toBe(false);
  expect(totals.scorers.recorded).toBe(false);
  expect(totals.by()).toBeUndefined();
});
