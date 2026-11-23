import { describe, expect, it } from 'vitest';
import { type EvalDefinition, fromStream, runEval } from '../src/index.js';
import { equals, memoryReporter } from './helpers.js';

function definition(
  task: EvalDefinition<string, string, string>['task'],
  ids = ['a'],
  overrides: Partial<EvalDefinition<string, string, string>> = {},
): EvalDefinition<string, string, string> {
  return {
    name: 'stream',
    dataset: { id: 'd', cases: ids.map((id) => ({ id, input: id, expected: 'right' })) },
    task,
    scorers: [equals],
    ...overrides,
  };
}

describe('fromStream', () => {
  it.each([
    ['synchronous iterable', ['a', 'b']],
    ['undefined', undefined],
    ['bad iterator', { [Symbol.asyncIterator]: () => ({ next: 1 }) }],
  ])('reports a %s as a fromStream misuse error', async (_, value) => {
    const task = fromStream(
      () => value as never,
      (parts) => parts.join(''),
    );
    const result = await runEval(definition(task));
    expect(result.cases[0]?.outcome).toBe('error');
    expect(result.cases[0]?.reason).toContain('fromStream');
  });

  it.each([
    ['a number', 42],
    ['null', null],
  ])('reports %s from next() as a stream misuse and closes the iterator', async (_, value) => {
    let calls = 0;
    let closed = false;
    let collected = false;
    const source = () => ({
      [Symbol.asyncIterator]: () => ({
        next: async () => (++calls === 1 ? value : { done: true, value: undefined }),
        return: async () => {
          closed = true;
          return { done: true, value: undefined };
        },
      }),
    });
    const task = fromStream(source as never, (parts: string[]) => {
      collected = true;
      return parts.join('');
    });
    const result = await runEval(definition(task));
    expect(result.cases[0]?.outcome).toBe('error');
    expect(result.cases[0]?.reason).toContain('fromStream: stream next() must return an object');
    expect(calls).toBe(1);
    expect(closed).toBe(true);
    expect(collected).toBe(false);
  });

  it('accepts a callable object as an iterator result', async () => {
    const resultObject = Object.assign(() => {}, { done: false, value: 'right' });
    let sent = false;
    const source = () => ({
      [Symbol.asyncIterator]: () => ({
        next: async () => {
          if (sent) return { done: true, value: undefined };
          sent = true;
          return resultObject;
        },
      }),
    });
    const task = fromStream(source as never, (parts: string[]) => parts.join(''));
    const result = await runEval(definition(task));
    expect(result.cases[0]?.outcome).toBe('pass');
  });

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
    const { firstChunkMs } = trial?.metrics ?? {};
    expect(firstChunkMs).toBeGreaterThanOrEqual(0);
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

  it('stops and closes a source that is stuck in next()', async () => {
    const closed = Promise.withResolvers<void>();
    const controller = new AbortController();
    const source = (): AsyncIterable<string> => ({
      [Symbol.asyncIterator]: () => ({
        next: () => {
          // The run aborts while the source waits for its next chunk.
          queueMicrotask(() => controller.abort());
          return new Promise<IteratorResult<string>>(() => {});
        },
        return: async () => {
          closed.resolve();
          return { value: undefined, done: true };
        },
      }),
    });
    const result = await runEval(definition(fromStream(source, (parts) => parts.join(''))), {
      signal: controller.signal,
    });
    expect(result.cases[0]?.outcome).toBe('error');
    await closed.promise;
  });

  it('does not close a source that ended on its own, and passes the error of a failing source', async () => {
    let closes = 0;
    const source = (fail: boolean) => (): AsyncIterable<string> => ({
      [Symbol.asyncIterator]: () => {
        let sent = false;
        return {
          next: async () => {
            if (sent && fail) {
              // The connection of the stream reset: an error about infrastructure.
              throw Object.assign(new Error('stream broke'), { code: 'ECONNRESET' });
            }
            const done = sent;
            sent = true;
            return done ? { value: undefined, done: true } : { value: 'right', done: false };
          },
          return: async () => {
            closes++;
            return { value: undefined, done: true };
          },
        };
      },
    });
    const ended = await runEval(definition(fromStream(source(false), (parts) => parts.join(''))));
    expect(ended.cases[0]?.outcome).toBe('pass');
    expect(closes).toBe(0);
    const broken = await runEval(definition(fromStream(source(true), (parts) => parts.join(''))));
    expect(broken.cases[0]).toMatchObject({ outcome: 'error', reason: 'Error: stream broke' });
  });
});

describe('ctx.metric', () => {
  it('rejects a number that is not finite, as a task bug', async () => {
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
      { trials: 2, verdict: 'all', earlyStop: false },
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

  it.each([
    { tokenBudget: 3, outcomes: ['pass', 'skip'], trials: 1, stoppedBy: 'tokenBudget' },
    { tokenBudget: 6, outcomes: ['pass', 'pass'], trials: 2, stoppedBy: undefined },
  ])('uses rounded task and scorer tokens at budget $tokenBudget', async (expected) => {
    const reporter = memoryReporter();
    let calls = 0;
    const result = await runEval(
      definition(
        (_, ctx) => {
          calls++;
          ctx.addUsage({ inputTokens: 1.5, cost: 0.01 });
          return 'right';
        },
        ['a', 'b'],
        {
          scorers: [
            {
              name: 'spending',
              version: '1',
              score: ({ ctx }) => {
                ctx.addUsage({ outputTokens: 0.5 });
                return { value: 1, pass: true };
              },
            },
          ],
        },
      ),
      { tokenBudget: expected.tokenBudget, reporters: [reporter] },
    );
    expect(calls).toBe(expected.trials);
    expect(result.cases.map(({ outcome }) => outcome)).toEqual(expected.outcomes);
    expect(result.summary.usage).toEqual({
      inputTokens: expected.trials * 2,
      outputTokens: expected.trials,
    });
    expect(result.summary.usageBy).toEqual({
      task: { inputTokens: expected.trials * 2, outputTokens: 0, cost: expected.trials * 0.01 },
      scorers: { inputTokens: 0, outputTokens: expected.trials },
    });
    expect(result.summary.stoppedBy).toBe(expected.stoppedBy);
    expect(result.summary.ok).toBe(expected.stoppedBy === undefined);
    expect(reporter.events.find((event) => event.type === 'RunCompleted')).toMatchObject({
      summary: { usage: result.summary.usage },
    });
  });

  it.each([0, 1.5, Number.NaN])('rejects a budget of %s', async (tokenBudget) => {
    await expect(runEval(spending(1), { tokenBudget })).rejects.toThrow('tokenBudget');
  });
});
