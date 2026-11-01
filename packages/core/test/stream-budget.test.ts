import { describe, expect, it } from 'vitest';
import { type EvalDefinition, fromStream, runEval } from '../src/index.js';
import { equals, memoryReporter } from './helpers.js';

function definition(
  subject: EvalDefinition<string, string, string>['subject'],
  ids = ['a'],
  overrides: Partial<EvalDefinition<string, string, string>> = {},
): EvalDefinition<string, string, string> {
  return {
    name: 'stream',
    dataset: { id: 'd', cases: ids.map((id) => ({ id, input: id, expected: 'right' })) },
    subject,
    scorers: [equals],
    ...overrides,
  };
}

describe('fromStream', () => {
  it('collects the chunks and records the time to the first chunk', async () => {
    const reporter = memoryReporter();
    async function* chunks() {
      yield 'ri';
      yield 'ght';
    }
    const result = await runEval(definition(fromStream(chunks, (parts) => parts.join(''))), {
      reporters: [reporter],
    });
    const [trial] = result.cases[0]?.trials ?? [];
    expect(trial?.outcome).toBe('pass');
    expect(trial?.metrics?.firstChunkMs).toBeGreaterThanOrEqual(0);
    expect(reporter.events.find((e) => e.type === 'TrialCompleted')).toHaveProperty('metrics');
  });

  it('stops reading and closes the source when the trial aborts', async () => {
    let closed = false;
    let read = 0;
    const controller = new AbortController();
    const source = (): AsyncIterable<string> => ({
      [Symbol.asyncIterator]: () => ({
        next: async () => {
          read++;
          if (read === 2) controller.abort();
          return { value: 'x', done: false };
        },
        return: async () => {
          closed = true;
          return { value: undefined, done: true };
        },
      }),
    });
    const result = await runEval(definition(fromStream(source, (parts) => parts.join(''))), {
      signal: controller.signal,
    });
    expect(result.cases[0]?.outcome).toBe('error');
    expect(read).toBe(2);
    expect(closed).toBe(true);
  });
});

describe('ctx.metric', () => {
  it('rejects a number that is not finite, as a subject bug', async () => {
    const result = await runEval(
      definition(async (_, ctx) => {
        ctx.metric('latency', Number.NaN);
        return 'right';
      }),
    );
    expect(result.cases[0]?.reason).toContain('metric "latency"');
  });
});

describe('tokenBudget', () => {
  const spending = (tokens: number) =>
    definition(
      async (_, ctx) => {
        ctx.addUsage({ inputTokens: tokens });
        return 'right';
      },
      ['a', 'b', 'c', 'd'],
      { policy: { attempts: 2, verdict: 'all', earlyStop: false } },
    );

  it('stops starting trials at the budget, skips the rest, and makes the run not ok', async () => {
    const reporter = memoryReporter();
    const result = await runEval(spending(10), { tokenBudget: 30, reporters: [reporter] });
    expect(result.cases.map((c) => [c.caseId, c.outcome, c.trials.length])).toEqual([
      ['a', 'pass', 2],
      ['b', 'skip', 1],
      ['c', 'skip', 0],
      ['d', 'skip', 0],
    ]);
    expect(result.cases[1]?.reason).toBe('token budget of 30 reached before the verdict');
    expect(result.cases[2]?.reason).toBe('token budget of 30 reached');
    expect(result.summary).toMatchObject({
      ok: false,
      stoppedBy: 'tokenBudget',
      usage: { inputTokens: 30, outputTokens: 0 },
    });
  });
  it('stays ok when the last trial uses the budget up exactly', async () => {
    const result = await runEval(spending(1), { tokenBudget: 8 });
    expect(result.cases.every((c) => c.outcome === 'pass')).toBe(true);
    expect(result.summary).toMatchObject({ ok: true, usage: { inputTokens: 8, outputTokens: 0 } });
    expect(result.summary.stoppedBy).toBeUndefined();
  });

  it('records usage and stays ok under the budget', async () => {
    const result = await runEval(spending(1), { tokenBudget: 100 });
    expect(result.summary).toMatchObject({ ok: true, usage: { inputTokens: 8, outputTokens: 0 } });
    expect(result.summary.stoppedBy).toBeUndefined();
  });

  it.each([0, 1.5, Number.NaN])('rejects a budget of %s', async (tokenBudget) => {
    await expect(runEval(spending(1), { tokenBudget })).rejects.toThrow('tokenBudget');
  });
});
