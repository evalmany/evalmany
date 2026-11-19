import { AssertionError } from 'node:assert';
import { createHash } from 'node:crypto';
import { setImmediate as nextMacrotask } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type Run, startRun } from '../src/adapter.js';
import {
  type CasePredicate,
  type EvalDefinition,
  type Reporter,
  type RunOptions,
  type RunResult,
  rate,
  runEval,
  type Scorer,
  type ScoreValue,
  type SetCheck,
  type StartRunOptions,
  type TrialContext,
  type TrialkitEvent,
} from '../src/index.js';
import { canonicalJson } from '../src/util.js';
import { equals, memoryReporter, type Step, scriptedEval } from './helpers.js';

const single = (
  task: EvalDefinition<string, string, string>['task'],
  overrides: Partial<EvalDefinition<string, string, string>> = {},
): EvalDefinition<string, string, string> => ({
  name: 'single',
  dataset: { id: 'single', cases: [{ id: 'only', input: 'in', expected: 'right' }] },
  task,
  scorers: [equals],
  ...overrides,
});

describe('runEval outcomes', () => {
  it('reports pass, fail and error, and the summary', async () => {
    const result = await runEval(
      scriptedEval({ good: ['pass'], bad: ['fail'], broken: ['error'], parse: ['throw'] }),
    );
    expect(result.cases.map((c) => [c.caseId, c.outcome])).toEqual([
      ['good', 'pass'],
      ['bad', 'fail'],
      ['broken', 'error'],
      ['parse', 'fail'],
    ]);
    expect(result.cases[1]?.reason).toBe(
      '0 of 1 trials passed, needs 1; equals: expected right, got wrong',
    );
    expect(result.cases[2]?.reason).toBe('Error: scripted error in broken trial 1');
    // The task threw a value that is not about infrastructure: no scorer ran, and the trial keeps
    // the error.
    expect(result.cases[3]?.reason).toBe(
      '0 of 1 trials passed, needs 1; TypeError: scripted throw in parse trial 1',
    );
    expect(result.cases[3]?.trials[0]).toMatchObject({
      outcome: 'fail',
      scores: [],
      error: { name: 'TypeError', message: 'scripted throw in parse trial 1' },
    });
    expect(result.summary).toMatchObject({ cases: { pass: 1, fail: 2, error: 1 }, ok: false });
  });

  it('ends a trial in error when the trial signal aborted, whatever the task then threw', async () => {
    const controller = new AbortController();
    const result = await runEval(
      single(async (_, ctx) => {
        controller.abort();
        // The app catches the abort and throws an error of its own, which is no failure.
        await Promise.resolve();
        throw new TypeError(`stopped: ${ctx.signal.aborted}`);
      }),
      { signal: controller.signal },
    );
    expect(result.cases[0]?.outcome).toBe('error');
    expect(result.cases[0]?.reason).toMatch(/^AbortError/);
  });

  it('maps marked cases to xfail and xpass', async () => {
    const definition = scriptedEval({ known: ['fail'], fixed: ['pass'] });
    const cases = definition.dataset.cases.map((c) => ({ ...c, xfail: 'bug 42' }));
    const result = await runEval({ ...definition, dataset: { id: 'x', cases } });
    expect(result.cases.map((c) => c.outcome)).toEqual(['xfail', 'xpass']);
    expect(result.cases[1]?.reason).toContain('remove the mark');
    expect(result.summary.ok).toBe(true);
  });

  it('skips marked and filtered cases without calling the task', async () => {
    const definition = scriptedEval({ a: ['pass'], b: ['pass'], c: ['pass'] });
    const cases = definition.dataset.cases.map((c) =>
      c.id === 'a' ? { ...c, skip: 'setup missing' } : c,
    );
    const result = await runEval(
      { ...definition, dataset: { id: 'x', cases } },
      { filter: (c) => c.id !== 'b' },
    );
    expect(result.cases.map((c) => [c.outcome, c.reason])).toEqual([
      ['skip', 'setup missing'],
      ['skip', 'filtered out'],
      ['pass', undefined],
    ]);
    expect([...definition.calls.keys()]).toEqual(['c']);
  });

  it('skips the case when the task calls ctx.skip', async () => {
    const result = await runEval(single(async (_, ctx) => ctx.skip('login failed')));
    expect(result.cases[0]).toMatchObject({ outcome: 'skip', reason: 'login failed' });
  });

  it('ends a slow trial in error, even if the task ignores the signal', async () => {
    // A real 20 ms wait: the trial timer is a real setTimeout, and this test is about it firing.
    const result = await runEval(
      single(() => new Promise<string>(() => {})),
      { trialTimeoutMs: 20 },
    );
    expect(result.cases[0]).toMatchObject({
      outcome: 'error',
      reason: 'TimeoutError: trial timed out after 20 ms',
    });
  });

  describe('without trialTimeoutMs', () => {
    // A failing test can time out before it restores the timers, so restore them after each test.
    afterEach(() => {
      vi.useRealTimers();
    });

    it('ends a trial after 2 minutes', async () => {
      // Fake timers, so the test does not wait 2 minutes. Only the trial timer is faked.
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const entered = Promise.withResolvers<void>();
      let settled = false;
      const running = runEval(
        single(() => {
          entered.resolve();
          return new Promise<string>(() => {});
        }),
      ).then((result) => {
        settled = true;
        return result;
      });
      await entered.promise;
      await vi.advanceTimersByTimeAsync(119_999);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect((await running).cases[0]).toMatchObject({
        outcome: 'error',
        reason: 'TimeoutError: trial timed out after 120000 ms',
      });
    });

    it('clears the timer of every trial: no timer is left after a run, whatever its trials did', async () => {
      // A timer that is never cleared keeps a plain Node.js process alive for two minutes.
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      await runEval(
        scriptedEval(
          { good: ['pass', 'pass'], bad: ['fail'], broken: ['error', 'error'], parse: ['throw'] },
          { trials: 2, errorRetries: 1 },
        ),
      );
      await runEval(single(async (_, ctx) => ctx.skip('no account')));
      expect(vi.getTimerCount()).toBe(0);
      // A trial that times out.
      const entered = Promise.withResolvers<void>();
      const timingOut = runEval(
        single(() => {
          entered.resolve();
          return new Promise<string>(() => {});
        }),
        { trialTimeoutMs: 50 },
      );
      await entered.promise;
      await vi.advanceTimersByTimeAsync(50);
      expect((await timingOut).cases[0]?.reason).toBe('TimeoutError: trial timed out after 50 ms');
      expect(vi.getTimerCount()).toBe(0);
      // A trial whose run was aborted.
      const started = Promise.withResolvers<void>();
      const controller = new AbortController();
      const aborting = runEval(
        single(() => {
          started.resolve();
          return new Promise<string>(() => {});
        }),
        { signal: controller.signal },
      );
      await started.promise;
      controller.abort();
      expect((await aborting).cases[0]?.outcome).toBe('error');
      expect(vi.getTimerCount()).toBe(0);
    });

    it('keeps the fake timers of a test of runEval: only the suites of a runner adapter refuse them', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const result = await runEval(scriptedEval({ good: ['pass'] }));
      expect(result.cases[0]?.outcome).toBe('pass');
    });
  });

  it('accepts a task that returns its output without a promise', async () => {
    const result = await runEval(single(() => 'right'));
    expect(result.cases[0]?.outcome).toBe('pass');
  });

  it('treats an invalid score as an error, not a fail', async () => {
    const result = await runEval(
      single(async () => 'right', {
        scorers: [{ name: 'broken', version: '1', score: () => ({ value: 2, pass: true }) }],
      }),
    );
    expect(result.cases[0]).toMatchObject({ outcome: 'error' });
    expect(result.cases[0]?.reason).toContain('scorer "broken" returned value 2');
  });

  it.each([
    [42, 'reason 42; it must be a string'],
    [{ text: 'x' }, 'reason {"text":"x"}; it must be a string'],
  ])(
    'treats the scorer reason %j as an error, because the event would not match the schema',
    async (reason, problem) => {
      const wordy: Scorer<string, string, string> = {
        name: 'wordy',
        version: '1',
        // TypeScript forbids a reason that is not a string, so cast, as a JavaScript caller would not.
        score: () => ({ value: 1, pass: true, reason }) as unknown as ScoreValue,
      };
      const reporter = memoryReporter();
      const result = await runEval(
        single(async () => 'right', { scorers: [wordy] }),
        {
          reporters: [reporter],
        },
      );
      expect(result.cases[0]).toMatchObject({
        outcome: 'error',
        reason: `TypeError: scorer "wordy" returned ${problem}`,
      });
      expect(result.reporterErrors).toEqual([]);
    },
  );

  it('treats a scorer result that is not an object as an error', async () => {
    const empty: Scorer<string, string, string> = {
      name: 'empty',
      version: '1',
      score: () => undefined as unknown as ScoreValue,
    };
    const result = await runEval(single(async () => 'right', { scorers: [empty] }));
    expect(result.cases[0]).toMatchObject({
      outcome: 'error',
      reason:
        'TypeError: scorer "empty" returned undefined; it must be an object with value and pass',
    });
  });

  it('records attachments, usage and the trace id on the trial', async () => {
    const result = await runEval(
      single(async (_, ctx) => {
        ctx.attach('request', { prompt: 'p' });
        ctx.addUsage({ inputTokens: 10, outputTokens: 2 });
        ctx.addUsage({ inputTokens: 5 });
        ctx.traceId = 'trace-1';
        return 'right';
      }),
    );
    expect(result.cases[0]?.trials[0]).toMatchObject({
      // The task's own attachment, then the one of the task call, when the task returned.
      attachments: [
        { name: 'request', value: { prompt: 'p' } },
        { name: 'run', value: { input: 'in', output: 'right' } },
      ],
      usage: { inputTokens: 15, outputTokens: 2 },
      traceId: 'trace-1',
    });
  });

  it('aborts: the running trial errors and later cases are skipped', async () => {
    const controller = new AbortController();
    const definition = scriptedEval(
      { first: ['pass'], second: ['pass'] },
      {
        task: async (_, ctx) => {
          controller.abort();
          ctx.signal.throwIfAborted();
          return 'right';
        },
      },
    );
    const result = await runEval(definition, { signal: controller.signal });
    expect(result.cases.map((c) => c.outcome)).toEqual(['error', 'skip']);
    expect(result.cases[0]?.reason).toMatch(/^AbortError/);
    expect(result.cases[1]?.reason).toBe('run aborted');
    expect(result.summary).toMatchObject({ ok: false, stoppedBy: 'signal' });
  });

  it('runs up to `concurrency` cases at a time', async () => {
    let running = 0;
    let peak = 0;
    const gate = Promise.withResolvers<void>();
    const definition = scriptedEval(
      Object.fromEntries(['a', 'b', 'c', 'd', 'e'].map((id) => [id, ['pass']])),
      {
        task: async () => {
          peak = Math.max(peak, ++running);
          if (running === 2) gate.resolve();
          await gate.promise;
          running--;
          return 'right';
        },
      },
    );
    await runEval(definition, { concurrency: 2 });
    expect(peak).toBe(2);
  });

  it('runs every case at once for an infinite concurrency', async () => {
    // One worker per case: an unbounded worker count would throw for the length of the array.
    let running = 0;
    let peak = 0;
    const gate = Promise.withResolvers<void>();
    const definition = scriptedEval(
      Object.fromEntries(['a', 'b', 'c', 'd', 'e'].map((id) => [id, ['pass']])),
      {
        task: async () => {
          peak = Math.max(peak, ++running);
          if (running === 5) gate.resolve();
          await gate.promise;
          running--;
          return 'right';
        },
      },
    );
    const result = await runEval(definition, { concurrency: Number.POSITIVE_INFINITY });
    expect(peak).toBe(5);
    expect(result.summary.cases.pass).toBe(5);
  });

  it('rejects an eval without scorers or with duplicate case ids', async () => {
    await expect(runEval(single(async () => 'x', { scorers: [] }))).rejects.toThrow(
      'at least one scorer',
    );
    const duplicate = {
      id: 'd',
      cases: [
        { id: 'a', input: '' },
        { id: 'a', input: '' },
      ],
    };
    await expect(runEval(single(async () => 'x', { dataset: duplicate }))).rejects.toThrow(
      'two cases with id "a"',
    );
  });

  it('rejects an empty dataset, because an eval that ran nothing must not pass', async () => {
    await expect(
      runEval(single(async () => 'x', { dataset: { id: 'empty', cases: [] } })),
    ).rejects.toThrow('dataset "empty" has no cases');
  });

  const scorer = (name: string, version = '1'): Scorer<string, string, string> => ({
    name,
    version,
    score: () => ({ value: 1, pass: true }),
  });
  it.each([
    [[scorer('')], 'scorers[0].name must be a non-empty string, got ""'],
    [[scorer('a'), scorer('b', '')], 'scorers[1].version must be a non-empty string, got ""'],
    [[scorer('a'), scorer('b'), scorer('a')], 'two scorers are named "a"; give each a name'],
  ])('rejects the scorers %#', async (scorers, message) => {
    await expect(runEval(single(async () => 'x', { scorers }))).rejects.toThrow(message);
  });

  const check = (name: string): SetCheck => ({ name, evaluate: () => ({ value: 1, pass: true }) });
  it.each([
    [[check('')], 'checks[0].name must be a non-empty string, got ""'],
    [[check('a'), check('a')], 'two checks are named "a"; give each a name'],
  ])('rejects the set checks %#', async (checks, message) => {
    await expect(runEval(single(async () => 'x', { checks }))).rejects.toThrow(message);
  });

  it.each([{ partialChecks: 'fial' }, { partialChecks: 1 }])(
    'rejects options %j',
    async (options) => {
      await expect(
        runEval(scriptedEval({ a: ['pass'] }), options as unknown as RunOptions),
      ).rejects.toThrow("partialChecks must be 'skip' or 'fail'");
    },
  );

  const named = (id: string, extra: Record<string, unknown> = {}) => ({ id, input: '', ...extra });
  it.each([
    ['an empty eval name', { name: '' }, 'name must be a non-empty string, got ""'],
    ['an eval name that is not text', { name: 3 }, 'name must be a non-empty string, got 3'],
    [
      'an empty dataset id',
      { dataset: { id: '', cases: [named('a')] } },
      'dataset.id must be a non-empty string, got ""',
    ],
    [
      'an empty case id',
      { dataset: { id: 'd', cases: [named('a'), named('')] } },
      'dataset.cases[1].id must be a non-empty string, got ""',
    ],
    [
      'tags that are not an array',
      { dataset: { id: 'd', cases: [named('a', { tags: 'abc' })] } },
      'dataset.cases[0].tags must be an array of strings, got "abc"',
    ],
    [
      'a tag that is not text',
      { dataset: { id: 'd', cases: [named('a'), named('b', { tags: ['x', 1] })] } },
      'dataset.cases[1].tags must be an array of strings, got ["x",1]',
    ],
  ])('rejects %s before the run starts', async (_, overrides, message) => {
    const reporter = memoryReporter();
    const definition = single(
      async () => 'x',
      overrides as Partial<EvalDefinition<string, string, string>>,
    );
    await expect(runEval(definition, { reporters: [reporter] })).rejects.toThrow(message);
    expect(reporter.events).toEqual([]);
  });

  it.each([
    [{ n: 1 }, 'labels.n must be a string, got 1'],
    [{ model: 'm', commit: null }, 'labels.commit must be a string, got null'],
    ['abc', 'labels must be an object of strings, got "abc"'],
    [['a', 'b'], 'labels must be an object of strings, got ["a","b"]'],
  ])('rejects the labels %j', async (labels, message) => {
    const options = { labels } as unknown as RunOptions;
    await expect(runEval(scriptedEval({ a: ['pass'] }), options)).rejects.toThrow(message);
  });

  it('accepts labels that are empty, or made in another realm', async () => {
    const foreign = runInNewContext('({ model: "m", commit: "" })') as Record<string, string>;
    for (const labels of [{}, { commit: '' }, foreign]) {
      const reporter = memoryReporter();
      await runEval(scriptedEval({ a: ['pass'] }), { labels, reporters: [reporter] });
      expect(reporter.events[0]).toHaveProperty('labels', labels);
    }
  });
});

describe('ctx.attach', () => {
  /** The error that `ctx.attach` threw to the task, and the result of the run. */
  async function attachWith(name: unknown, value: unknown) {
    let thrown: unknown;
    const reporter = memoryReporter();
    const result = await runEval(
      single(
        async (_, ctx) => {
          try {
            ctx.attach(name as string, value);
          } catch (error) {
            thrown = error;
            throw error;
          }
          return 'right';
        },
        { name: 'attach' },
      ),
      { reporters: [reporter] },
    );
    return { thrown, result, events: reporter.events };
  }

  const selfHolder: unknown[] = [];
  selfHolder.push(selfHolder);

  it.each([
    ['a bigint', 1n, 'a bigint is not a JSON value'],
    ['a Map', new Map([['a', 1]]), 'a Map is not a JSON value'],
    ['a Set', new Set([1]), 'a Set is not a JSON value'],
    ['an Error', new Error('x'), 'an Error is not a JSON value'],
    ['a class instance', new (class Reply {})(), 'a Reply is not a JSON value'],
    ['a function', () => 1, 'a function is not a JSON value'],
    ['a symbol', Symbol('s'), 'a symbol is not a JSON value'],
    ['a NaN', Number.NaN, 'NaN is not valid JSON'],
    ['a NaN in an object', { a: [Number.NaN] }, 'NaN is not valid JSON'],
    ['an array that holds itself', selfHolder, 'a value contains a cycle'],
  ])('throws a TypeError for %s, where the task calls it', async (_, value, reason) => {
    const { thrown, result, events } = await attachWith('reply', value);

    expect(thrown).toBeInstanceOf(TypeError);
    expect((thrown as TypeError).message).toBe(
      `ctx.attach: the value of "reply" must be JSON: ${reason}`,
    );
    // The line of the task is in the stack of the error.
    expect((thrown as TypeError).stack).toContain('run.test');
    expect(result.cases[0]?.outcome).toBe('error');
    // The task threw, so its call records the input alone.
    expect(result.cases[0]?.trials[0]?.attachments).toEqual([
      { name: 'run', value: { input: 'in' } },
    ]);
    // No event has the value, so a reporter has nothing that it cannot write.
    expect(
      events.flatMap((event) => (event.type === 'AttachmentAdded' ? [event.name] : [])),
    ).toEqual(['run']);
    expect(events.at(-1)?.type).toBe('RunCompleted');
  });

  it('lets the task handle the error and record a value that it converted', async () => {
    const result = await runEval(
      single(async (_, ctx) => {
        const reply = new Map([['text', 'hi']]);
        try {
          ctx.attach('reply', reply);
        } catch {
          ctx.attach('reply', Object.fromEntries(reply));
        }
        return 'right';
      }),
    );

    expect(result.cases[0]?.outcome).toBe('pass');
    expect(result.cases[0]?.trials[0]?.attachments).toEqual([
      { name: 'reply', value: { text: 'hi' } },
      { name: 'run', value: { input: 'in', output: 'right' } },
    ]);
  });

  it('takes a Date as its JSON text, a lone surrogate as an escape, and undefined as null', async () => {
    const reporter = memoryReporter();
    await runEval(
      single(async (_, ctx) => {
        ctx.attach('when', new Date(0));
        ctx.attach('cut', 'reply \ud83d');
        ctx.attach('nothing', undefined);
        return 'right';
      }),
      { reporters: [reporter] },
    );

    const values = reporter.events.flatMap((event) =>
      event.type === 'AttachmentAdded' ? [event.value] : [],
    );
    expect(values).toEqual([
      '1970-01-01T00:00:00.000Z',
      'reply \ud83d',
      null,
      { input: 'in', output: 'right' },
    ]);
  });

  it('records the run attachment as a snapshot of the input and the output of the call', async () => {
    const reporter = memoryReporter();
    const result = await runEval(
      {
        name: 'snapshot',
        dataset: { cases: [{ id: 'a', input: { messages: ['hi'] } }] },
        task: (input: { messages: string[] }) => ({ reply: input.messages.slice() }),
        // A scorer runs after the call and changes both values that the call recorded.
        scorers: [
          {
            name: 'mutates',
            version: '1',
            score: ({ evalCase, output }) => {
              evalCase.input.messages.push('later');
              output.reply.push('later');
              return { value: 1, pass: true };
            },
          },
        ],
      },
      { reporters: [reporter] },
    );

    const recorded = { input: { messages: ['hi'] }, output: { reply: ['hi'] } };
    expect(result.cases[0]?.trials[0]?.attachments).toEqual([{ name: 'run', value: recorded }]);
    const event = reporter.events.find((item) => item.type === 'AttachmentAdded');
    expect(event).toMatchObject({ name: 'run', value: recorded });
  });

  it('ends the trial in error when the task makes its input something that JSON cannot hold', async () => {
    const result = await runEval({
      name: 'cyclic input',
      dataset: { cases: [{ id: 'a', input: {} as { self?: unknown } }] },
      task: (input) => {
        input.self = input;
        return 'right';
      },
      scorers: [equals],
    });

    expect(result.cases[0]?.outcome).toBe('error');
    expect(result.cases[0]?.reason).toBe(
      'TypeError: run: the input must be JSON: a value contains a cycle',
    );
  });

  it.each([
    ['an Error', () => new Error('the task broke')],
    ['an AssertionError', () => new AssertionError({ message: 'the task broke' })],
  ])('keeps %s of a task that also made its input a cycle, as a fail', async (_, make) => {
    const result = await runEval({
      name: 'cyclic input then throw',
      dataset: { cases: [{ id: 'a', input: {} as { self?: unknown } }] },
      task: (input) => {
        input.self = input;
        throw make();
      },
      scorers: [equals],
    });

    expect(result.cases[0]?.outcome).toBe('fail');
    expect(result.cases[0]?.trials[0]?.error?.message).toBe('the task broke');
    // The call still records its input, as the reason that JSON cannot hold it.
    expect(result.cases[0]?.trials[0]?.attachments).toEqual([
      { name: 'run', value: { input: 'not JSON: a value contains a cycle' } },
    ]);
  });

  it.each([
    [
      'a task that threw records the fixed reason, not the message of the user',
      true,
      'fail',
      { name: 'run', value: { input: 'not JSON: the value could not be read' } },
    ],
    ['a task that returned is misuse with the fixed reason', false, 'error', undefined],
  ])('names an input whose toJSON throws: %s', async (_, throws, outcome, attachment) => {
    const result = await runEval({
      name: 'unreadable input',
      dataset: { cases: [{ id: 'a', input: {} as { toJSON?: () => never } }] },
      task: (input) => {
        input.toJSON = () => {
          throw new Error('secret message');
        };
        if (throws) throw new Error('the task broke');
        return 'right';
      },
      scorers: [equals],
    });

    expect(result.cases[0]?.outcome).toBe(outcome);
    expect(result.cases[0]?.trials[0]?.attachments ?? []).toEqual(attachment ? [attachment] : []);
    if (!throws) {
      expect(result.cases[0]?.reason).toBe(
        'TypeError: run: the input must be JSON: the value could not be read',
      );
    }
  });

  it('refuses a name that is not a string, and a value only after the name', async () => {
    const { thrown } = await attachWith(5, Number.NaN);

    expect(thrown).toBeInstanceOf(TypeError);
    expect((thrown as TypeError).message).toBe('ctx.attach: name must be a string, got 5');
  });

  it('does nothing after the trial ended, also for a value that is not JSON', async () => {
    const release = Promise.withResolvers<void>();
    const late = Promise.withResolvers<unknown>();
    await runEval(
      single(async (_, ctx) => {
        await release.promise;
        try {
          ctx.attach('late', 1n);
          late.resolve(undefined);
        } catch (error) {
          late.resolve(error);
        }
        return 'right';
      }),
      { trialTimeoutMs: 10 },
    );
    release.resolve();

    expect(await late.promise).toBeUndefined();
  });
});

describe('an option that is undefined', () => {
  // TypeScript with `exactOptionalPropertyTypes` (this repository sets it) forbids `undefined` for
  // an optional property. A JavaScript caller and most TypeScript projects can write it, so cast.
  // The record names every option: a new option needs an entry here, or tsc fails.
  const unset: Record<keyof RunOptions, undefined> = {
    trialTimeoutMs: undefined,
    runTimeoutMs: undefined,
    maxErrors: undefined,
    reporters: undefined,
    filter: undefined,
    signal: undefined,
    labels: undefined,
    config: undefined,
    partialChecks: undefined,
    tokenBudget: undefined,
    concurrency: undefined,
  };
  const definition = () =>
    scriptedEval(
      { good: ['pass'], bad: ['fail'] },
      { checks: [rate({ name: 'all' }).atLeast(0.5)] },
    );
  const outcomes = (result: RunResult) =>
    result.cases.map(({ caseId, outcome, reason }) => [caseId, outcome, reason]);

  it.each(Object.keys(unset))('is the same as an option that is not given: %s', async (option) => {
    const plain = await runEval(definition());
    const result = await runEval(definition(), { [option]: undefined } as unknown as RunOptions);
    expect(outcomes(result)).toEqual(outcomes(plain));
    expect(result.checks).toEqual(plain.checks);
    expect(result.summary.ok).toBe(plain.summary.ok);
    expect(result.summary.stoppedBy).toBeUndefined();
    expect(result.reporterErrors).toEqual([]);
  });

  it('leaves the events of a run valid when every option is undefined', async () => {
    const reporter = memoryReporter(); // It checks each event against the schema.
    const options = { ...unset, reporters: [reporter] } as unknown as RunOptions;
    const result = await runEval(definition(), options);
    expect(result.reporterErrors).toEqual([]);
    expect(reporter.events[0]).toMatchObject({ type: 'RunStarted', labels: {} });
    expect(reporter.events.at(-1)?.type).toBe('RunCompleted');
  });

  it('is not given for startRun either', async () => {
    // `concurrency` is an option of runEval only: startRun refuses the key, also with `undefined`.
    const { concurrency: _, ...startOptions } = unset;
    const options = startOptions as unknown as StartRunOptions;
    const scripted = definition();
    const run = await startRun(scripted, options);
    for (const evalCase of scripted.dataset.cases) await run.runCase(evalCase);
    expect((await run.finish()).summary.cases).toMatchObject({ pass: 1, fail: 1 });
  });

  it('is not given for an optional field of the definition or of a case', async () => {
    const reporter = memoryReporter();
    const scripted = scriptedEval({ a: ['pass'] });
    const cases = scripted.dataset.cases.map((c) => ({
      ...c,
      tags: undefined,
      metadata: undefined,
      skip: undefined,
      xfail: undefined,
    }));
    const given = {
      ...scripted,
      dataset: { id: 'd', cases },
      trials: undefined,
      verdict: undefined,
      earlyStop: undefined,
      errorRetries: undefined,
      checks: undefined,
    };
    const result = await runEval(given as unknown as EvalDefinition<string, string, string>, {
      reporters: [reporter],
    });
    expect(result.reporterErrors).toEqual([]);
    expect(result.cases.map((c) => c.outcome)).toEqual(['pass']);
  });
});

describe('the dataset id', () => {
  // TypeScript with `exactOptionalPropertyTypes` (this repository sets it) forbids `undefined` for
  // an optional property, and `null` is no string. A JavaScript caller can write both, and so can a
  // definition that a program reads from JSON, so cast.
  const cases = [{ id: 'a', input: 'in', expected: 'right' }];
  const withDataset = (dataset: unknown) =>
    single(async () => 'right', {
      name: 'tickets',
      dataset: dataset as EvalDefinition<string, string, string>['dataset'],
    });

  /** The dataset id that the `RunStarted` event and the result record. */
  async function recorded(definition: EvalDefinition<string, string, string>) {
    const reporter = memoryReporter(); // It checks each event against the schema.
    const result = await runEval(definition, { reporters: [reporter] });
    expect(result.reporterErrors).toEqual([]);
    const [started] = reporter.events;
    if (started?.type !== 'RunStarted') throw new Error('the first event is not RunStarted');
    return { event: started.dataset.id, result: result.datasetId };
  }

  it('is the eval name when the dataset has no id', async () => {
    // No cast: the type of a dataset has no required id.
    const definition = single(async () => 'right', { name: 'tickets', dataset: { cases } });
    expect(await recorded(definition)).toEqual({ event: 'tickets', result: 'tickets' });
  });

  it.each([
    ['undefined', undefined],
    ['null', null],
  ])('is the eval name when the id is %s', async (_, id) => {
    expect(await recorded(withDataset({ id, cases }))).toEqual({
      event: 'tickets',
      result: 'tickets',
    });
  });

  it('is the id that the dataset has, not the eval name', async () => {
    expect(await recorded(withDataset({ id: 'tickets-v1', cases }))).toEqual({
      event: 'tickets-v1',
      result: 'tickets-v1',
    });
  });

  it('is the same for startRun and a run that a runner adapter finishes', async () => {
    const run = await startRun(withDataset({ cases }));
    const [evalCase] = cases;
    if (!evalCase) throw new Error('no case');
    await run.runCase(evalCase);
    expect((await run.finish()).datasetId).toBe('tickets');
  });

  it('names the dataset by the eval name in the errors about its cases', async () => {
    await expect(runEval(withDataset({ cases: [] }))).rejects.toThrow(
      'dataset "tickets" has no cases',
    );
    await expect(runEval(withDataset({ cases: [...cases, ...cases] }))).rejects.toThrow(
      'dataset "tickets" has two cases with id "a"',
    );
  });

  it.each([
    ['an empty string', ''],
    ['a number', 5],
  ])('does not take the eval name for %s', async (_, id) => {
    await expect(runEval(withDataset({ id, cases }))).rejects.toThrow(
      `dataset.id must be a non-empty string, got ${JSON.stringify(id)}`,
    );
  });
});

describe('the marks of a case', () => {
  // TypeScript refuses these values, so cast, as a definition from JavaScript or JSON would not.
  const withCases = (
    definition: EvalDefinition<string, string, string>,
    cases: readonly object[],
  ) =>
    ({ ...definition, dataset: { id: 'marked', cases } }) as unknown as EvalDefinition<
      string,
      string,
      string
    >;

  it.each([
    ['skip', false],
    ['skip', 0],
    ['skip', ''],
    ['xfail', false],
    ['xfail', 0],
    ['xfail', ''],
  ])(
    'refuses the %s mark %j before any trial: it would skip the case or hide its failure',
    async (mark, value) => {
      const definition = scriptedEval({ good: ['pass'], bad: ['fail'] });
      const cases = definition.dataset.cases.map((c) =>
        c.id === 'bad' ? { ...c, [mark]: value } : c,
      );
      const thrown = await runEval(withCases(definition, cases)).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(thrown).toBeInstanceOf(TypeError);
      expect((thrown as TypeError).message).toBe(
        `dataset.cases[1].${mark} must be a non-empty string, got ${JSON.stringify(value)}`,
      );
      expect(definition.calls.size).toBe(0);
    },
  );

  it('keeps the tags of a case in its result, for a case that ran and for one that skipped', async () => {
    const definition = scriptedEval({ ran: ['pass'], marked: ['pass'] });
    const cases = definition.dataset.cases.map((c) => ({
      ...c,
      tags: [`tag of ${c.id}`],
      ...(c.id === 'marked' && { skip: 'later' }),
    }));
    const result = await runEval(withCases(definition, cases));
    expect(result.cases.map(({ caseId, outcome, tags }) => [caseId, outcome, tags])).toEqual([
      ['ran', 'pass', ['tag of ran']],
      ['marked', 'skip', ['tag of marked']],
    ]);
  });
});

describe('durations', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('measures a trial and a run with the clock, in milliseconds', async () => {
    // A fake `performance` only: the timer of the trial stays real.
    vi.useFakeTimers({ toFake: ['performance'] });
    // The clock does not start at 0, so a sum of two readings is not their difference.
    vi.advanceTimersByTime(1_000);
    const reporter = memoryReporter();
    const result = await runEval(
      single(async () => {
        vi.advanceTimersByTime(250);
        return 'right';
      }),
      { reporters: [reporter] },
    );
    expect(result.cases[0]?.trials[0]?.durationMs).toBe(250);
    expect(result.summary.durationMs).toBe(250);
    expect(reporter.events.find((event) => event.type === 'TrialCompleted')).toMatchObject({
      durationMs: 250,
    });
  });
});

describe('token usage and metrics of a trial', () => {
  const recording = (record: (ctx: TrialContext) => void) =>
    single(async (_, ctx) => {
      record(ctx);
      return 'right';
    });

  it.each([[{ outputTokens: 5 }], [{ inputTokens: 5 }]])(
    'records the usage of a trial that reports one kind of token only: %j',
    async (usage) => {
      const result = await runEval(recording((ctx) => ctx.addUsage(usage)));
      const counted = { inputTokens: 0, outputTokens: 0, ...usage };
      expect(result.cases[0]?.trials[0]?.usage).toEqual(counted);
      expect(result.summary.usage).toEqual(counted);
    },
  );

  it.each([
    [{ inputTokens: 1, outputTokens: -1 }, '1, -1'],
    [
      { inputTokens: Number.MAX_VALUE, outputTokens: Number.MAX_VALUE },
      '1.7976931348623157e+308, 1.7976931348623157e+308',
    ],
  ])(
    'refuses counts whose output is negative, or whose sum is not finite: %j',
    async (usage, shown) => {
      const result = await runEval(recording((ctx) => ctx.addUsage(usage)));
      expect(result.cases[0]).toMatchObject({
        outcome: 'error',
        reason: `RangeError: addUsage: token counts must be finite and >= 0, got ${shown}`,
      });
    },
  );

  it('accepts zero counts, and records no usage and no metrics for a trial that has none', async () => {
    // The events as core made them: a JSON round trip would drop a key whose value is undefined.
    const events: TrialkitEvent[] = [];
    const result = await runEval(
      recording((ctx) => ctx.addUsage({ inputTokens: 0, outputTokens: 0 })),
      { reporters: [{ onEvent: (event) => void events.push(event) }] },
    );
    const trial = result.cases[0]?.trials[0] ?? {};
    const completed = events.find((event) => event.type === 'TrialCompleted') ?? {};
    expect(result.cases[0]?.outcome).toBe('pass');
    for (const field of ['usage', 'metrics']) {
      expect([field, Object.hasOwn(trial, field), Object.hasOwn(completed, field)]).toEqual([
        field,
        false,
        false,
      ]);
    }
  });

  it('replaces the value of a metric that the trial records again', async () => {
    const reporter = memoryReporter();
    const result = await runEval(
      recording((ctx) => {
        ctx.metric('latencyMs', 12.5);
        ctx.metric('latencyMs', 13);
      }),
      { reporters: [reporter] },
    );
    expect(result.cases[0]?.trials[0]?.metrics).toEqual({ latencyMs: 13 });
    const completed = reporter.events.find((event) => event.type === 'TrialCompleted');
    expect(completed?.type === 'TrialCompleted' && completed.metrics).toEqual({ latencyMs: 13 });
  });
});

describe('startRun', () => {
  it('runs each case once and finishes once', async () => {
    const definition = scriptedEval({ a: ['pass'] });
    const run = await startRun(definition);
    const [first] = definition.dataset.cases;
    if (!first) throw new Error('no case');
    await run.runCase(first);
    await expect(run.runCase(first)).rejects.toThrow('already started');
    const [one, two] = await Promise.all([run.finish(), run.finish()]);
    expect(one).toBe(two);
    await expect(run.runCase(first)).rejects.toThrow('is finished');
  });

  it('starts no new trial after finish()', async () => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let calls = 0;
    const definition = single(
      async () => {
        calls++;
        entered.resolve();
        await release.promise;
        return 'right';
      },
      { trials: 5, verdict: 'all', earlyStop: false },
    );
    const [evalCase] = definition.dataset.cases;
    if (!evalCase) throw new Error('no case');
    const run = await startRun(definition);
    const running = run.runCase(evalCase);
    await entered.promise;
    await run.finish();
    release.resolve();
    await running;
    expect(calls).toBe(1);
  });

  it('rejects a second call for a case that still runs, and keeps the first call intact', async () => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let calls = 0;
    const definition = single(async () => {
      calls++;
      entered.resolve();
      await release.promise;
      return 'right';
    });
    const [evalCase] = definition.dataset.cases;
    if (!evalCase) throw new Error('no case');
    const run = await startRun(definition);
    const first = run.runCase(evalCase);
    await entered.promise;
    await expect(run.runCase(evalCase)).rejects.toThrow('already started');
    release.resolve();
    expect((await first).outcome).toBe('pass');
    expect(calls).toBe(1);
    // The refused call is a mistake of the caller: it does not stop the run.
    const { cases, summary } = await run.finish();
    expect(cases.map((c) => c.caseId)).toEqual(['only']);
    expect(summary.ok).toBe(true);
    expect(summary.stoppedBy).toBeUndefined();
  });
});

describe('a trial that skips after it used tokens', () => {
  it('counts the tokens in summary.usage, although the trial has no result', async () => {
    const result = await runEval(
      single(async (_, ctx) => {
        ctx.addUsage({ inputTokens: 7, outputTokens: 3 });
        return ctx.skip('login failed');
      }),
    );
    expect(result.cases[0]).toMatchObject({ outcome: 'skip', reason: 'login failed', trials: [] });
    expect(result.summary.usage).toEqual({ inputTokens: 7, outputTokens: 3 });
  });

  it('counts the tokens of a trial that a scorer skipped', async () => {
    const skipping: Scorer<string, string, string> = {
      name: 'skipping',
      version: '1',
      score: ({ ctx }) => ctx.skip('no reference answer'),
    };
    const result = await runEval(
      single(
        async (_, ctx) => {
          ctx.addUsage({ inputTokens: 4 });
          return 'right';
        },
        { scorers: [skipping] },
      ),
    );
    expect(result.cases[0]).toMatchObject({ outcome: 'skip', reason: 'no reference answer' });
    expect(result.summary.usage).toEqual({ inputTokens: 4, outputTokens: 0 });
  });

  it('counts the tokens toward the budget, so the next case does not start', async () => {
    const definition = scriptedEval(
      { a: ['pass'], b: ['pass'] },
      {
        task: async (_, ctx) => {
          ctx.addUsage({ inputTokens: 10 });
          return ctx.skip('setup failed');
        },
      },
    );
    const result = await runEval(definition, { tokenBudget: 10 });
    expect(result.cases.map((c) => [c.outcome, c.reason])).toEqual([
      ['skip', 'setup failed'],
      ['skip', 'token budget of 10 reached'],
    ]);
    expect(result.summary).toMatchObject({ ok: false, stoppedBy: 'tokenBudget' });
  });

  it('adds no tokens when the task skips without any', async () => {
    const result = await runEval(single(async (_, ctx) => ctx.skip('login failed')));
    expect(result.summary.usage).toEqual({ inputTokens: 0, outputTokens: 0 });
  });
});

describe('ctx.traceId', () => {
  const settingTraceId = (value: unknown) =>
    single(async (_, ctx) => {
      // TypeScript forbids a value that is not a string, so cast, as JavaScript code would not.
      ctx.traceId = value as string;
      return 'right';
    });

  it.each([
    [42, '42'],
    [null, 'null'],
    [true, 'true'],
    [{ id: 'x' }, '{"id":"x"}'],
  ])(
    'ends the trial in error when the task sets %j, so no event is invalid',
    async (value, text) => {
      const reporter = memoryReporter(); // It checks each event against the schema.
      const result = await runEval(settingTraceId(value), { reporters: [reporter] });
      expect(result.cases[0]).toMatchObject({
        outcome: 'error',
        reason: `TypeError: ctx.traceId must be a string, got ${text}`,
      });
      expect(result.cases[0]?.trials[0]).not.toHaveProperty('traceId');
      expect(result.reporterErrors).toEqual([]);
    },
  );

  it('lets the task handle the error: the refused value does not replace the earlier one', async () => {
    const seen: unknown[] = [];
    const result = await runEval(
      single(async (_, ctx) => {
        ctx.traceId = 'first';
        try {
          ctx.traceId = 5 as unknown as string;
        } catch (error) {
          seen.push(error);
        }
        seen.push(ctx.traceId);
        return 'right';
      }),
    );
    expect(seen[0]).toBeInstanceOf(TypeError);
    expect(seen[1]).toBe('first');
    expect(result.cases[0]?.trials[0]).toMatchObject({ outcome: 'pass', traceId: 'first' });
  });

  it('is cleared by undefined', async () => {
    const result = await runEval(
      single(async (_, ctx) => {
        ctx.traceId = 'first';
        ctx.traceId = undefined as unknown as string;
        return 'right';
      }),
    );
    expect(result.cases[0]?.trials[0]).not.toHaveProperty('traceId');
  });

  it('accepts an empty string, which is a string', async () => {
    const result = await runEval(settingTraceId(''));
    expect(result.cases[0]?.trials[0]).toMatchObject({ outcome: 'pass', traceId: '' });
  });
});

describe('scorers of one trial', () => {
  it('run at the same time, and stop when one of them throws an error about infrastructure', async () => {
    let signal: AbortSignal | undefined;
    const stuck: Scorer<string, string, string> = {
      name: 'stuck',
      version: '1',
      score: ({ ctx }) => {
        signal = ctx.signal;
        return new Promise<never>(() => {}); // A model call that waits for its reply.
      },
    };
    const throws: Scorer<string, string, string> = {
      name: 'throws',
      version: '1',
      score: () => {
        throw Object.assign(new Error('judge returned 503'), { status: 503 });
      },
    };
    const result = await runEval(single(async () => 'right', { scorers: [stuck, throws] }));
    expect(result.cases[0]).toMatchObject({
      outcome: 'error',
      reason: 'Error: judge returned 503',
    });
    expect(signal?.aborted).toBe(true);
  });

  it('give a score that does not pass for a scorer that throws another error, and the others run to their end', async () => {
    const parse: Scorer<string, string, string> = {
      name: 'total',
      version: '2',
      score: ({ output }) => {
        throw new TypeError(`total: output must be a finite number, got "${output}"`);
      },
    };
    const result = await runEval(single(async () => 'right', { scorers: [parse, equals] }));
    const [evalCase] = result.cases;
    expect(evalCase).toMatchObject({
      outcome: 'fail',
      reason:
        '0 of 1 trials passed, needs 1; total: total: output must be a finite number, got "right"',
    });
    expect(evalCase?.trials[0]).toMatchObject({
      outcome: 'fail',
      scores: [
        {
          name: 'total',
          version: '2',
          value: 0,
          pass: false,
          reason: 'total: output must be a finite number, got "right"',
        },
        { name: 'equals', version: '1', value: 1, pass: true },
      ],
    });
    expect(evalCase?.trials[0]).not.toHaveProperty('error');
  });

  it('see ctx.signal aborted when the trial ends, also after a pass', async () => {
    let signal: AbortSignal | undefined;
    const result = await runEval(
      single(async (_, ctx) => {
        signal = ctx.signal;
        return 'right';
      }),
    );
    expect(result.cases[0]?.outcome).toBe('pass');
    expect(signal?.aborted).toBe(true);
  });
});

describe('an aborted run', () => {
  it('is not ok, and says why, when the signal kept a case from starting', async () => {
    const definition = scriptedEval({ a: ['pass'], b: ['pass'] });
    const reporter = memoryReporter(); // It checks each event against the schema.
    const result = await runEval(definition, {
      signal: AbortSignal.abort(),
      reporters: [reporter],
    });
    expect(result.cases.map((c) => [c.outcome, c.reason])).toEqual([
      ['skip', 'run aborted'],
      ['skip', 'run aborted'],
    ]);
    expect(result.summary).toMatchObject({ ok: false, stoppedBy: 'signal' });
    expect(reporter.events.at(-1)).toMatchObject({
      type: 'RunCompleted',
      summary: { ok: false, stoppedBy: 'signal' },
    });
    expect(result.reporterErrors).toEqual([]);
    expect(definition.calls.size).toBe(0);
  });

  it('says why when the signal kept a retry from starting', async () => {
    const controller = new AbortController();
    let calls = 0;
    const result = await runEval(
      single(
        async (_, ctx) => {
          calls++;
          controller.abort();
          ctx.signal.throwIfAborted();
          return 'right';
        },
        { trials: 1, verdict: 'all', errorRetries: 1 },
      ),
      { signal: controller.signal },
    );
    expect(calls).toBe(1);
    expect(result.summary).toMatchObject({ ok: false, stoppedBy: 'signal' });
  });

  it('is ok when the signal aborted after every case had its verdict', async () => {
    const controller = new AbortController();
    const definition = scriptedEval({ a: ['pass'] });
    const run = await startRun(definition, { signal: controller.signal });
    for (const evalCase of definition.dataset.cases) await run.runCase(evalCase);
    controller.abort();
    const { summary } = await run.finish();
    expect(summary.ok).toBe(true);
    expect(summary.stoppedBy).toBeUndefined();
  });

  it('does not blame the signal for a case that a mark or a filter skips anyway', async () => {
    const definition = scriptedEval({ a: ['pass'], b: ['pass'] });
    const cases = definition.dataset.cases.map((c) => (c.id === 'a' ? { ...c, skip: 'later' } : c));
    const result = await runEval(
      { ...definition, dataset: { id: 'x', cases } },
      { signal: AbortSignal.abort(), filter: (c) => c.id !== 'b' },
    );
    expect(result.cases.map((c) => c.reason)).toEqual(['later', 'filtered out']);
    expect(result.summary.stoppedBy).toBeUndefined();
    // Not `ok` all the same: no case ran to a verdict.
    expect(result.summary.ok).toBe(false);
  });

  it('names the first cause when the budget and the signal both kept work from starting', async () => {
    const controller = new AbortController();
    const definition = scriptedEval(
      { a: ['pass'], b: ['pass'], c: ['pass'] },
      {
        task: async (_, ctx) => {
          ctx.addUsage({ inputTokens: 10 });
          return 'right';
        },
      },
    );
    const run = await startRun(definition, { tokenBudget: 10, signal: controller.signal });
    for (const [index, evalCase] of definition.dataset.cases.entries()) {
      if (index === 2) controller.abort(); // Case `a` used the budget up, and case `b` skipped.
      await run.runCase(evalCase);
    }
    const { cases, summary } = await run.finish();
    expect(cases.map((c) => c.reason)).toEqual([
      undefined,
      'token budget of 10 reached',
      'run aborted',
    ]);
    expect(summary.stoppedBy).toBe('tokenBudget');
  });
});

describe('runCase with a signal', () => {
  const a = { id: 'a', input: 'a', expected: 'right' };
  const b = { id: 'b', input: 'b', expected: 'right' };
  const twoCases = (
    task: EvalDefinition<string, string, string>['task'],
  ): EvalDefinition<string, string, string> =>
    single(task, {
      dataset: { id: 'two', cases: [a, b] },
      trials: 1,
      verdict: 'all',
      errorRetries: 2,
    });

  it('ends the running trial of that case in error, and starts no retry of it', async () => {
    const controller = new AbortController();
    const calls: string[] = [];
    const run = await startRun(
      twoCases(async (input, ctx) => {
        calls.push(input);
        if (input === 'a') {
          controller.abort();
          ctx.signal.throwIfAborted();
        }
        return 'right';
      }),
    );
    const first = await run.runCase(a, { signal: controller.signal });
    const second = await run.runCase(b);
    expect(first).toMatchObject({ outcome: 'error', errors: 1 });
    // The case had retries left, so the abort kept a wanted trial from starting: the reason names
    // the abort and then the error that the abort caused.
    expect(first.reason).toMatch(/^case aborted before the verdict; last error: AbortError/);
    expect(second.outcome).toBe('pass');
    expect(calls).toEqual(['a', 'b']);
    // The signal of one case is not the signal of the run.
    expect((await run.finish()).summary.stoppedBy).toBeUndefined();
  });

  it('skips a case whose signal is already aborted', async () => {
    const calls: string[] = [];
    const run = await startRun(
      twoCases(async (input) => {
        calls.push(input);
        return 'right';
      }),
    );
    const result = await run.runCase(a, { signal: AbortSignal.abort() });
    expect(result).toMatchObject({ outcome: 'skip', reason: 'case aborted' });
    expect(calls).toEqual([]);
  });

  it('still stops when the run signal aborts', async () => {
    const controller = new AbortController();
    const run = await startRun(
      twoCases(async (_, ctx) => {
        controller.abort();
        ctx.signal.throwIfAborted();
        return 'right';
      }),
      { signal: controller.signal },
    );
    const result = await run.runCase(a, { signal: new AbortController().signal });
    expect(result.outcome).toBe('error');
    // The run signal also kept the retry from starting.
    expect((await run.finish()).summary.stoppedBy).toBe('signal');
  });
});

describe('a case that an abort or finish() kept from its verdict', () => {
  const only = { id: 'only', input: 'in', expected: 'right' };
  // The signal of a trial aborts when the trial ends, so `abort` runs between two trials: the
  // first trial passed, and the policy wants two more.
  const abortingWhenTheTrialEnds = (abort: () => void, overrides = {}) =>
    single(
      async (_, ctx) => {
        ctx.signal.addEventListener('abort', abort, { once: true });
        return 'right';
      },
      { trials: 3, ...overrides },
    );

  it('names the run when its signal aborted after a trial that passed', async () => {
    const controller = new AbortController();
    const result = await runEval(
      abortingWhenTheTrialEnds(() => controller.abort()),
      {
        signal: controller.signal,
      },
    );
    expect(result.cases[0]).toMatchObject({
      outcome: 'error',
      reason: 'run aborted before the verdict',
      passes: 1,
      failures: 0,
      errors: 0,
    });
    expect(result.cases[0]?.trials).toHaveLength(1);
    expect(result.summary).toMatchObject({ ok: false, stoppedBy: 'signal' });
  });

  it('names the run when its signal aborted after a trial that failed', async () => {
    const controller = new AbortController();
    const result = await runEval(
      single(
        async (_, ctx) => {
          ctx.signal.addEventListener('abort', () => controller.abort(), { once: true });
          return 'wrong';
        },
        // `majority` of 3 needs a second failure to decide: one failure leaves the verdict open.
        { trials: 3, verdict: 'majority' },
      ),
      { signal: controller.signal },
    );
    expect(result.cases[0]).toMatchObject({
      outcome: 'error',
      reason: 'run aborted before the verdict',
      passes: 0,
      failures: 1,
    });
  });

  it('names the case, and not the run, when only its own signal aborted', async () => {
    const controller = new AbortController();
    const run = await startRun(abortingWhenTheTrialEnds(() => controller.abort()));
    const result = await run.runCase(only, { signal: controller.signal });
    expect(result).toMatchObject({
      outcome: 'error',
      reason: 'case aborted before the verdict',
      passes: 1,
    });
    // The signal of one case is no cause of the run: it stops that case only.
    const { summary } = await run.finish();
    expect(summary.stoppedBy).toBeUndefined();
    expect(summary.ok).toBe(false);
  });

  it('names the run when its signal and the signal of the case both aborted', async () => {
    const runController = new AbortController();
    const caseController = new AbortController();
    const run = await startRun(
      abortingWhenTheTrialEnds(() => {
        caseController.abort();
        runController.abort();
      }),
      { signal: runController.signal },
    );
    const result = await run.runCase(only, { signal: caseController.signal });
    expect(result).toMatchObject({ outcome: 'error', reason: 'run aborted before the verdict' });
    expect((await run.finish()).summary.stoppedBy).toBe('signal');
  });

  it('names finish() when it ended the run while the case ran, and does not record the case', async () => {
    const reporter = memoryReporter();
    let run: Run<string, string> | undefined;
    run = await startRun(
      abortingWhenTheTrialEnds(() => {
        void run?.finish();
      }),
      { reporters: [reporter] },
    );
    const result = await run.runCase(only);
    expect(result).toMatchObject({
      outcome: 'error',
      reason: 'run finished before the verdict',
      passes: 1,
    });
    const finished = await run.finish();
    expect(finished.cases).toEqual([]);
    expect(reporter.events.map((event) => event.type)).not.toContain('CaseCompleted');
  });

  it('does not show an error that a later trial superseded', async () => {
    const controller = new AbortController();
    let calls = 0;
    const result = await runEval(
      single(
        async (_, ctx) => {
          if (++calls === 1) throw Object.assign(new Error('boom'), { status: 503 });
          ctx.signal.addEventListener('abort', () => controller.abort(), { once: true });
          return 'right';
        },
        { trials: 3, errorRetries: 1 },
      ),
      { signal: controller.signal },
    );
    // Trial 1 erred and trial 2 passed: the abort came after the pass, so the reason names it alone.
    expect(result.cases[0]).toMatchObject({
      outcome: 'error',
      reason: 'run aborted before the verdict',
      passes: 1,
      errors: 1,
    });
  });

  it('adds the error of the trial that the abort followed', async () => {
    const controller = new AbortController();
    const result = await runEval(
      single(
        async (_, ctx) => {
          ctx.signal.addEventListener('abort', () => controller.abort(), { once: true });
          throw Object.assign(new Error('boom'), { status: 503 });
        },
        { trials: 3, errorRetries: 1 },
      ),
      { signal: controller.signal },
    );
    // The error is about infrastructure, so the trial ended in `error`, and a retry was left.
    expect(result.cases[0]).toMatchObject({
      outcome: 'error',
      reason: 'run aborted before the verdict; last error: Error: boom',
      passes: 0,
      errors: 1,
    });
    expect(result.summary).toMatchObject({ ok: false, stoppedBy: 'signal' });
  });

  it('adds the abort error when the abort ended a trial that had a retry left', async () => {
    const controller = new AbortController();
    const result = await runEval(
      single(
        async (_, ctx) => {
          controller.abort();
          ctx.signal.throwIfAborted();
          return 'right';
        },
        { trials: 3, errorRetries: 1 },
      ),
      { signal: controller.signal },
    );
    expect(result.cases[0]).toMatchObject({ outcome: 'error', passes: 0, errors: 1 });
    expect(result.cases[0]?.reason).toMatch(
      /^run aborted before the verdict; last error: AbortError/,
    );
  });

  it('shows the error alone when the errors used up the retries, also the error of an abort', async () => {
    const controller = new AbortController();
    const result = await runEval(
      single(
        async (_, ctx) => {
          controller.abort();
          ctx.signal.throwIfAborted();
          return 'right';
        },
        { trials: 3 },
      ),
      { signal: controller.signal },
    );
    // No retry was left: the trial ended the case, not the abort.
    expect(result.cases[0]).toMatchObject({ outcome: 'error', passes: 0, errors: 1 });
    expect(result.cases[0]?.reason).toMatch(/^AbortError/);
    expect(result.cases[0]?.reason).not.toContain('before the verdict');
  });

  it('adds no error for a trial that failed, even when the task threw: only a trial in error counts', async () => {
    const controller = new AbortController();
    const result = await runEval(
      single(
        async (_, ctx) => {
          ctx.signal.addEventListener('abort', () => controller.abort(), { once: true });
          // A parser of the reply throws: no infrastructure problem, so the trial fails, with its error.
          throw new TypeError('bad json');
        },
        // A majority of 3 needs a second failure to decide: one failure leaves the verdict open.
        { trials: 3, verdict: 'majority' },
      ),
      { signal: controller.signal },
    );
    expect(result.cases[0]).toMatchObject({
      outcome: 'error',
      reason: 'run aborted before the verdict',
      failures: 1,
      errors: 0,
    });
    expect(result.cases[0]?.trials[0]?.error).toMatchObject({ name: 'TypeError' });
  });
});

describe('summary.stoppedBy', () => {
  // Each case adds 10 tokens in each trial; `thrower` makes the filter throw.
  const spending = (scripts: Record<string, Step[]>, overrides = {}) =>
    scriptedEval(scripts, {
      ...overrides,
      task: async (_, ctx) => {
        ctx.addUsage({ inputTokens: 10 });
        return 'right';
      },
    });
  const filter = ({ id }: { id: string }) => {
    if (id === 'thrower') throw new Error('bad filter');
    return true;
  };

  it('keeps a filter error when the budget later stops a case before its verdict', async () => {
    const definition = spending(
      { thrower: ['pass'], spender: ['pass', 'pass', 'pass'] },
      { trials: 3, earlyStop: false },
    );
    const run = await startRun(definition, { tokenBudget: 10, filter });
    const [thrower, spender] = definition.dataset.cases;
    if (!(thrower && spender)) throw new Error('no cases');
    await expect(run.runCase(thrower)).rejects.toThrow('bad filter');
    expect(await run.runCase(spender)).toMatchObject({
      outcome: 'skip',
      reason: 'token budget of 10 reached before the verdict',
    });
    expect((await run.finish()).summary.stoppedBy).toBe('error');
  });

  it('keeps a filter error when the budget later keeps a case from starting', async () => {
    const definition = spending({ spender: ['pass'], thrower: ['pass'], later: ['pass'] });
    const run = await startRun(definition, { tokenBudget: 10, filter });
    const [spender, thrower, later] = definition.dataset.cases;
    if (!(spender && thrower && later)) throw new Error('no cases');
    // `spender` uses the budget up exactly with its last trial: that alone stops nothing.
    expect((await run.runCase(spender)).outcome).toBe('pass');
    await expect(run.runCase(thrower)).rejects.toThrow('bad filter');
    expect(await run.runCase(later)).toMatchObject({
      outcome: 'skip',
      reason: 'token budget of 10 reached',
    });
    expect((await run.finish()).summary.stoppedBy).toBe('error');
  });

  it('names the signal when the signal and the budget both keep the retry of a case from starting', async () => {
    const controller = new AbortController();
    const result = await runEval(
      single(
        async (_, ctx) => {
          ctx.addUsage({ inputTokens: 10 });
          controller.abort();
          ctx.signal.throwIfAborted();
          return 'right';
        },
        { errorRetries: 1 },
      ),
      { tokenBudget: 10, signal: controller.signal },
    );
    expect(result.cases[0]).toMatchObject({ outcome: 'error', errors: 1 });
    expect(result.cases[0]?.reason).toMatch(
      /^run aborted before the verdict; last error: AbortError/,
    );
    expect(result.summary).toMatchObject({
      ok: false,
      stoppedBy: 'signal',
      usage: { inputTokens: 10, outputTokens: 0 },
    });
  });

  it('names the run signal when it and the signal of the case both aborted before the case started', async () => {
    const definition = scriptedEval({ a: ['pass'] });
    const run = await startRun(definition, { signal: AbortSignal.abort() });
    const [a] = definition.dataset.cases;
    if (!a) throw new Error('no case');
    expect(await run.runCase(a, { signal: AbortSignal.abort() })).toMatchObject({
      outcome: 'skip',
      reason: 'run aborted',
    });
    expect((await run.finish()).summary.stoppedBy).toBe('signal');
  });

  it('lets the cases that run at the same time overshoot the token budget, by one trial each', async () => {
    let started = 0;
    const gate = Promise.withResolvers<void>();
    const definition = scriptedEval(
      Object.fromEntries(['a', 'b', 'c', 'd', 'e'].map((id) => [id, ['pass']])),
      {
        task: async (_, ctx) => {
          // The first three cases start together, before any of them has added a token.
          if (++started === 3) gate.resolve();
          await gate.promise;
          ctx.addUsage({ inputTokens: 10 });
          return 'right';
        },
      },
    );
    const result = await runEval(definition, { concurrency: 3, tokenBudget: 20 });
    expect(result.cases.map(({ caseId, outcome, reason }) => [caseId, outcome, reason])).toEqual([
      ['a', 'pass', undefined],
      ['b', 'pass', undefined],
      ['c', 'pass', undefined],
      ['d', 'skip', 'token budget of 20 reached'],
      ['e', 'skip', 'token budget of 20 reached'],
    ]);
    expect(started).toBe(3);
    expect(result.summary).toMatchObject({
      ok: false,
      stoppedBy: 'tokenBudget',
      usage: { inputTokens: 30, outputTokens: 0 },
    });
  });
});

describe('events', () => {
  it('emits schema-valid events in order', async () => {
    const reporter = memoryReporter();
    await runEval(scriptedEval({ a: ['fail', 'pass'] }, { trials: 2, verdict: { atLeast: 1 } }), {
      reporters: [reporter],
      labels: { commit: 'abc' },
    });
    expect(reporter.events.map((e) => e.type)).toEqual([
      'RunStarted',
      'CaseStarted',
      'TrialStarted',
      'AttachmentAdded',
      'TrialCompleted',
      'TrialStarted',
      'AttachmentAdded',
      'TrialCompleted',
      'CaseCompleted',
      'RunCompleted',
    ]);
    const runIds = new Set(reporter.events.map((e) => e.runId));
    expect(runIds.size).toBe(1);
  });

  it('records the hash of the input of a case that started, and none for a case skipped before it started', async () => {
    const reporter = memoryReporter();
    const result = await runEval(
      {
        name: 'hashes',
        dataset: {
          cases: [
            { id: 'ran', input: { text: 'hi', lang: 'en' } },
            { id: 'skipped by the task', input: 'skip' },
            { id: 'marked', input: 'x', skip: 'not ready' },
            { id: 'filtered', input: 'y' },
          ],
        },
        task: async (input: unknown, ctx: TrialContext) =>
          input === 'skip' ? ctx.skip('no account') : 'right',
        scorers: [equals],
      },
      { reporters: [reporter], filter: ({ id }) => id !== 'filtered' },
    );
    const hashOf = (input: unknown) =>
      `sha256:${createHash('sha256').update(canonicalJson(input)).digest('hex')}`;
    const recorded = reporter.events.flatMap((event) =>
      event.type === 'CaseCompleted' ? [[event.caseId, event.inputHash]] : [],
    );
    expect(Object.fromEntries(recorded)).toEqual({
      ran: hashOf({ lang: 'en', text: 'hi' }),
      'skipped by the task': hashOf('skip'),
      marked: undefined,
      filtered: undefined,
    });
    expect(result.cases.map(({ inputHash }) => inputHash)).toEqual(
      recorded.map(([, hash]) => hash),
    );
  });

  it('records the output of a task call as null when the task returned nothing, and as its text when it is not JSON', async () => {
    const outputs: unknown[] = [new Map([['a', 1]]), undefined, Number.NaN];
    const seen: unknown[] = [];
    const reporter = memoryReporter();
    await runEval(
      {
        name: 'outputs',
        dataset: { cases: outputs.map((_, index) => ({ id: `c${index}`, input: index })) },
        task: (input: number) => outputs[input],
        scorers: [
          {
            name: 'sees',
            version: '1',
            score: ({ output }) => {
              seen.push(output);
              return { value: 1, pass: true };
            },
          },
        ],
      },
      { reporters: [reporter] },
    );
    const values = reporter.events.flatMap((event) =>
      event.type === 'AttachmentAdded' ? [event.value] : [],
    );
    expect(values).toEqual([
      { input: 0, output: '{}' },
      { input: 1, output: null },
      { input: 2, output: 'NaN' },
    ]);
    // The scorers get the output as it is.
    expect(seen).toEqual(outputs);
  });

  it('disables a reporter after its first error, keeps outcomes, and still closes it', async () => {
    let closed = false;
    const result = await runEval(scriptedEval({ a: ['pass'], b: ['pass'] }), {
      reporters: [
        {
          onEvent(event) {
            if (event.type === 'CaseCompleted') throw new Error('disk full');
          },
          close() {
            closed = true;
          },
        },
      ],
    });
    expect(result.cases.map((c) => c.outcome)).toEqual(['pass', 'pass']);
    expect(result.reporterErrors).toMatchObject([{ name: 'Error', message: 'disk full' }]);
    expect(closed).toBe(true);
  });

  it('sends no event after its first error to a reporter that threw, and every event to the others', async () => {
    const seen: string[] = [];
    let closes = 0;
    const failing: Reporter = {
      onEvent(event) {
        seen.push(event.type);
        if (event.type === 'TrialStarted') throw new Error('disk full');
      },
      close() {
        closes += 1;
      },
    };
    const other = memoryReporter();
    const result = await runEval(scriptedEval({ a: ['pass'], b: ['fail'] }), {
      reporters: [failing, other],
    });
    // The failing reporter got RunStarted, CaseStarted and the TrialStarted that it threw on.
    expect(seen).toEqual(['RunStarted', 'CaseStarted', 'TrialStarted']);
    expect(closes).toBe(1);
    expect(other.events.map((event) => event.type)).toEqual([
      'RunStarted',
      ...['CaseStarted', 'TrialStarted', 'AttachmentAdded', 'TrialCompleted', 'CaseCompleted'],
      ...['CaseStarted', 'TrialStarted', 'AttachmentAdded', 'TrialCompleted', 'CaseCompleted'],
      'RunCompleted',
    ]);
    expect(result.cases.map((c) => c.outcome)).toEqual(['pass', 'fail']);
    expect(result.reporterErrors).toEqual([expect.objectContaining({ message: 'disk full' })]);
  });

  it('records one error per reporter, also when it throws again as it closes', async () => {
    const closed: string[] = [];
    const failing = (name: string): Reporter => ({
      onEvent(event) {
        if (event.type === 'CaseCompleted') throw new Error(`${name}: disk full`);
      },
      close() {
        closed.push(name);
        throw new Error(`${name}: cannot close`);
      },
    });
    const result = await runEval(scriptedEval({ a: ['pass'], b: ['pass'] }), {
      reporters: [failing('one'), failing('two')],
    });
    expect(result.reporterErrors.map((e) => e.message).sort()).toEqual([
      'one: disk full',
      'two: disk full',
    ]);
    expect(closed.sort()).toEqual(['one', 'two']);
  });

  it('records the error of a reporter that fails only when it closes', async () => {
    const result = await runEval(scriptedEval({ a: ['pass'] }), {
      reporters: [
        {
          onEvent: () => undefined,
          close() {
            throw new Error('upload failed');
          },
        },
      ],
    });
    expect(result.reporterErrors).toMatchObject([{ message: 'upload failed' }]);
  });

  it('validates every kind of event against the schema', async () => {
    const reporter = memoryReporter();
    const definition = scriptedEval(
      { good: ['pass'], bad: ['fail'], broken: ['error'], known: ['fail'] },
      { checks: [rate({ name: 'all' }).atLeast(1)] },
    );
    const cases = [
      ...definition.dataset.cases.map((c) => (c.id === 'known' ? { ...c, xfail: 'bug' } : c)),
      { id: 'later', input: 'later', skip: 'not ready' },
    ];
    await runEval(
      {
        ...definition,
        dataset: { id: 'all-kinds', cases },
        task: async (input, ctx) => {
          ctx.attach('nothing', undefined);
          ctx.addUsage({ inputTokens: 3.4, outputTokens: 1 });
          return definition.task(input, ctx);
        },
      },
      { reporters: [reporter] },
    );
    const kinds = new Set(reporter.events.map((e) => e.type));
    expect([...kinds].sort()).toEqual(
      [
        'AttachmentAdded',
        'CaseCompleted',
        'CaseStarted',
        'CheckCompleted',
        'RunCompleted',
        'RunStarted',
        'TrialCompleted',
        'TrialStarted',
      ].sort(),
    );
    expect(reporter.events.find((e) => e.type === 'AttachmentAdded')).toMatchObject({
      value: null,
    });
  });

  it('drops what a timed-out task records after its trial ended', async () => {
    const reporter = memoryReporter();
    const release = Promise.withResolvers<void>();
    const late = Promise.withResolvers<void>();
    const result = await runEval(
      single(async (_, ctx) => {
        await release.promise;
        ctx.attach('late', 'response');
        ctx.addUsage({ inputTokens: 5 });
        // After the trial ended, an assignment does nothing, also one that would throw.
        ctx.traceId = 5 as unknown as string;
        late.resolve();
        return 'right';
      }),
      { trialTimeoutMs: 10, reporters: [reporter] },
    );
    release.resolve();
    await late.promise;
    expect(reporter.events.at(-1)?.type).toBe('RunCompleted');
    expect(result.cases[0]?.trials[0]).toMatchObject({ outcome: 'error', attachments: [] });
    expect(result.cases[0]?.trials[0]?.usage).toBeUndefined();
  });

  it('keeps the usage and the metrics that a timed-out trial recorded before its end', async () => {
    const reporter = memoryReporter();
    const release = Promise.withResolvers<void>();
    const late = Promise.withResolvers<void>();
    const result = await runEval(
      single(async (_, ctx) => {
        ctx.addUsage({ inputTokens: 3, outputTokens: 4 });
        ctx.metric('steps', 1);
        await release.promise;
        // After the trial ended: these calls must not change what the trial recorded.
        ctx.addUsage({ inputTokens: 50, outputTokens: 60 });
        ctx.metric('steps', 2);
        ctx.metric('late', 1);
        late.resolve();
        return 'right';
      }),
      // A real 10 ms limit: the trial must end while the task still waits.
      { trialTimeoutMs: 10, reporters: [reporter] },
    );
    release.resolve();
    await late.promise;
    const trial = result.cases[0]?.trials[0];
    expect(trial?.outcome).toBe('error');
    expect(trial?.usage).toEqual({ inputTokens: 3, outputTokens: 4 });
    expect(trial?.metrics).toEqual({ steps: 1 });
    expect(result.summary.usage).toEqual({ inputTokens: 3, outputTokens: 4 });
    const completed = reporter.events.find((event) => event.type === 'TrialCompleted');
    expect(completed).toMatchObject({ usage: { inputTokens: 3, outputTokens: 4 } });
  });

  it('records no run attachment for a task call that returns after its trial ended', async () => {
    const release = Promise.withResolvers<void>();
    const returned = Promise.withResolvers<void>();
    const result = await runEval(
      single(async () => {
        await release.promise;
        queueMicrotask(() => returned.resolve());
        return 'right';
      }),
      // A real 10 ms limit: the trial must end while the task still waits.
      { trialTimeoutMs: 10 },
    );
    release.resolve();
    await returned.promise;
    // The handlers of the call run after the task's promise settles.
    await nextMacrotask();
    expect(result.cases[0]?.trials[0]).toMatchObject({ outcome: 'error', attachments: [] });
  });

  it('leaves out of a result and of an event each field that has no value', async () => {
    // The events as core made them: a JSON round trip would drop a key whose value is undefined.
    const events: TrialkitEvent[] = [];
    const definition = scriptedEval({ ran: ['pass'], marked: ['pass'] });
    const cases = definition.dataset.cases.map((c) =>
      c.id === 'marked' ? { ...c, skip: 'later' } : c,
    );
    const result = await runEval(
      { ...definition, dataset: { id: 'x', cases } },
      { reporters: [{ onEvent: (event) => void events.push(event) }] },
    );
    const completed = new Map(
      events.flatMap((event) => (event.type === 'CaseCompleted' ? [[event.caseId, event]] : [])),
    );
    // A case that passed has no reason. A case that never started has no input hash.
    expect(Object.hasOwn(completed.get('ran') ?? {}, 'reason')).toBe(false);
    expect(Object.hasOwn(completed.get('marked') ?? {}, 'inputHash')).toBe(false);
    expect(Object.hasOwn(result.cases[1] ?? {}, 'inputHash')).toBe(false);
    const finished = events.at(-1);
    expect(finished?.type).toBe('RunCompleted');
    expect(finished?.type === 'RunCompleted' && Object.hasOwn(finished.summary, 'stoppedBy')).toBe(
      false,
    );
  });

  it('records no input hash for a case whose input is undefined', async () => {
    const cases = [{ id: 'no input', input: undefined as unknown as string, expected: 'right' }];
    const result = await runEval(single(async () => 'right', { dataset: { id: 'u', cases } }));
    expect(result.cases[0]?.outcome).toBe('pass');
    expect(Object.hasOwn(result.cases[0] ?? {}, 'inputHash')).toBe(false);
  });
});

describe('robustness', () => {
  it('finishes the run and closes reporters before it rethrows a filter error', async () => {
    const reporter = memoryReporter();
    const definition = scriptedEval({ a: ['pass'], b: ['pass'], c: ['pass'], d: ['pass'] });
    const filter = (c: { id: string }) => {
      if (c.id === 'b') throw new Error('bad filter');
      return true;
    };
    await expect(
      runEval(definition, { filter, concurrency: 2, reporters: [reporter] }),
    ).rejects.toThrow('bad filter');
    expect(reporter.events.at(-1)).toMatchObject({
      type: 'RunCompleted',
      summary: { ok: false, stoppedBy: 'error' },
    });
    expect(definition.calls.has('d')).toBe(false);
  });

  it('writes no event for the case whose filter threw, and the run is not ok', async () => {
    const reporter = memoryReporter();
    const definition = scriptedEval({ a: ['pass'], b: ['pass'] });
    const filter = (c: { id: string }) => {
      if (c.id === 'b') throw new Error('bad filter');
      return true;
    };
    await expect(runEval(definition, { filter, reporters: [reporter] })).rejects.toThrow(
      'bad filter',
    );
    const caseIds = reporter.events.flatMap((e) => ('caseId' in e ? [e.caseId] : []));
    expect(new Set(caseIds)).toEqual(new Set(['a']));
    expect(reporter.events.at(-1)).toMatchObject({
      type: 'RunCompleted',
      summary: { cases: { pass: 1 }, ok: false, stoppedBy: 'error' },
    });
  });

  it('aborts the trials that still run when a case throws, so that they do not outlive the run', async () => {
    const reporter = memoryReporter();
    const error = new Error('bad filter');
    let signal: AbortSignal | undefined;
    let reason: unknown;
    const definition = scriptedEval(
      { a: ['pass'], b: ['pass'] },
      {
        // Case `a` waits for nothing but the abort: a trial that nobody aborts never ends.
        task: async (_input, ctx) => {
          signal = ctx.signal;
          const aborted = Promise.withResolvers<void>();
          ctx.signal.addEventListener('abort', () => aborted.resolve(), { once: true });
          await aborted.promise;
          reason = ctx.signal.reason;
          return 'right';
        },
      },
    );
    const filter = ({ id }: { id: string }) => {
      if (id === 'b') throw error;
      return true;
    };
    await expect(
      runEval(definition, { concurrency: 2, filter, reporters: [reporter], trialTimeoutMs: 5000 }),
    ).rejects.toBe(error);
    // The task of `a` saw the abort, and its trial ended, before `runEval` rejected.
    expect(signal?.aborted).toBe(true);
    expect(reason).toBe(error);
    // The run is complete without `a`: a case that the abort ended is not recorded, and the cause
    // of the stop stays `error`, not `signal`.
    expect(reporter.events.some((event) => event.type === 'CaseCompleted')).toBe(false);
    expect(reporter.events.at(-1)).toMatchObject({
      type: 'RunCompleted',
      summary: { ok: false, stoppedBy: 'error' },
    });
  });

  it('does not abort the trials of the other cases when the run ends without an error', async () => {
    let signal: AbortSignal | undefined;
    const result = await runEval(
      single(async (_, ctx) => {
        signal = ctx.signal;
        return 'right';
      }),
    );
    expect(result.summary).toMatchObject({ ok: true });
    expect(result.summary.stoppedBy).toBeUndefined();
    // Only the end of the trial aborts its signal.
    expect(signal?.aborted).toBe(true);
  });

  it('marks the run for runCase as well: runCase throws, and finish says why', async () => {
    const definition = scriptedEval({ a: ['pass'], b: ['pass'] });
    const filter = (c: { id: string }) => {
      if (c.id === 'b') throw new Error('bad filter');
      return true;
    };
    const run = await startRun(definition, { filter });
    const [a, b] = definition.dataset.cases;
    if (!(a && b)) throw new Error('no cases');
    await run.runCase(a);
    await expect(run.runCase(b)).rejects.toThrow('bad filter');
    const { cases, summary } = await run.finish();
    expect(cases.map((c) => c.caseId)).toEqual(['a']);
    expect(summary).toMatchObject({ ok: false, stoppedBy: 'error' });
  });

  it('names the first cause when the budget stopped the run before a filter error', async () => {
    const definition = scriptedEval(
      { a: ['pass'], b: ['pass'], c: ['pass'] },
      {
        task: async (_, ctx) => {
          ctx.addUsage({ inputTokens: 10 });
          return 'right';
        },
      },
    );
    const filter = (evalCase: { id: string }) => {
      if (evalCase.id === 'c') throw new Error('bad filter');
      return true;
    };
    const run = await startRun(definition, { tokenBudget: 10, filter });
    const [a, b, c] = definition.dataset.cases;
    if (!(a && b && c)) throw new Error('no cases');
    await run.runCase(a);
    await run.runCase(b); // The budget skips it.
    await expect(run.runCase(c)).rejects.toThrow('bad filter');
    expect((await run.finish()).summary.stoppedBy).toBe('tokenBudget');
  });

  it('turns a throwing `where` into a check error', async () => {
    const where = () => {
      throw new Error('bad where');
    };
    const definition = scriptedEval(
      { a: ['pass'] },
      { checks: [rate({ name: 'w', where }).atLeast(1)] },
    );
    const { checks } = await runEval(definition);
    expect(checks[0]).toMatchObject({ outcome: 'error', reason: 'the check threw: bad where' });
  });

  it('records any thrown value, with its cause', async () => {
    const bare = await runEval(single(() => Promise.reject(Object.create(null))));
    expect(bare.cases[0]).toMatchObject({
      outcome: 'fail',
      reason: '0 of 1 trials passed, needs 1; Error: {}',
    });
    expect(bare.cases[0]?.trials[0]?.error).toEqual({ name: 'Error', message: '{}' });
    const caused = await runEval(
      single(() =>
        Promise.reject(new TypeError('fetch failed', { cause: new Error('ECONNREFUSED') })),
      ),
    );
    expect(caused.cases[0]?.outcome).toBe('error');
    expect(caused.cases[0]?.trials[0]?.error).toMatchObject({
      name: 'TypeError',
      message: 'fetch failed',
      cause: { name: 'Error', message: 'ECONNREFUSED' },
    });
  });

  it('does not crash when the task throws a value that throws on access: it is a fail', async () => {
    const hostile = new Proxy(
      {},
      {
        get() {
          throw new Error('trap');
        },
      },
    );
    const result = await runEval(single(() => Promise.reject(hostile)));
    expect(result.cases[0]).toMatchObject({ outcome: 'fail' });
  });

  it('records a score under the scorer name and version only', async () => {
    const scorer = {
      name: 'real',
      version: '2',
      score: () => ({ value: 1, pass: true, ...{ name: 'fake', version: 'x', extra: 1 } }),
    };
    const result = await runEval(single(async () => 'right', { scorers: [scorer] }));
    expect(result.cases[0]?.trials[0]?.scores).toEqual([
      { name: 'real', version: '2', value: 1, pass: true },
    ]);
  });

  it.each([
    [{ concurrency: Number.NaN }, /concurrency/],
    [{ concurrency: 0 }, /concurrency/],
    [{ trialTimeoutMs: 0 }, /trialTimeoutMs/],
    [{ trialTimeoutMs: Number.POSITIVE_INFINITY }, /trialTimeoutMs/],
    [{ trialTimeoutMs: 3e9 }, /trialTimeoutMs/],
  ])('rejects options %j', async (options, message) => {
    await expect(runEval(scriptedEval({ a: ['pass'] }), options)).rejects.toThrow(message);
  });

  it('rejects negative token usage as a task bug', async () => {
    const result = await runEval(
      single(async (_, ctx) => {
        ctx.addUsage({ inputTokens: -1 });
        return 'right';
      }),
    );
    expect(result.cases[0]?.reason).toContain('addUsage');
  });
});

describe('summary.ok', () => {
  // A script can gate on `summary.ok`; a run without a verdict must not pass it.
  const all = rate({ name: 'all' }).atLeast(1);

  it('is false when every case skipped: marks, a filter that drops every case, ctx.skip', async () => {
    const marked = scriptedEval({ a: ['pass'] });
    const cases = marked.dataset.cases.map((c) => ({ ...c, skip: 'later' }));
    for (const result of [
      await runEval({ ...marked, dataset: { id: 'marked', cases } }),
      await runEval(scriptedEval({ a: ['pass'], b: ['fail'] }), { filter: () => false }),
      await runEval(single(async (_, ctx) => ctx.skip('no account'))),
    ]) {
      expect(result.summary.cases.skip).toBe(result.cases.length);
      expect(result.summary.stoppedBy).toBeUndefined();
      expect(result.summary.ok).toBe(false);
    }
  });

  it('is false when a set check skipped because a case skipped while it ran', async () => {
    const definition = scriptedEval({ a: ['pass'], b: ['pass'] }, { checks: [all] });
    const filtered = await runEval(definition, { filter: (c) => c.id === 'a' });
    expect(filtered.checks[0]?.outcome).toBe('skip');
    expect(filtered.summary.ok).toBe(false);
  });

  it('stays true when the case that a check leaves out has a skip mark', async () => {
    const definition = scriptedEval({ a: ['pass'], b: ['pass'] }, { checks: [all] });
    const marked = definition.dataset.cases.map((c) =>
      c.id === 'b' ? { ...c, skip: 'later' } : c,
    );
    const left = await runEval({ ...definition, dataset: { id: 'marked', cases: marked } });
    expect(left.checks[0]?.outcome).toBe('pass');
    expect(left.summary.ok).toBe(true);
  });

  it('is false when a case whose skip mark is null skipped while it ran: a null mark is not given', async () => {
    const definition = scriptedEval(
      { a: ['pass'], b: ['pass'] },
      {
        checks: [all],
        task: async (input, ctx) => (input === 'b' ? ctx.skip('no account') : 'right'),
      },
    );
    const cases = definition.dataset.cases.map((c) => ({ ...c, skip: null }));
    const result = await runEval({
      ...definition,
      dataset: { id: 'x', cases },
    } as unknown as EvalDefinition<string, string, string>);
    expect(result.checks[0]).toMatchObject({
      outcome: 'skip',
      reason: 'partial: 1 of 2 cases ran',
    });
    expect(result.summary.ok).toBe(false);
  });

  const failedCheck = (where?: CasePredicate): SetCheck => ({
    name: 'failed check',
    ...(where && { where }),
    evaluate: () => ({ value: 0, pass: false }),
  });
  // A result that is not valid: the check ends in error.
  const erroredCheck = (where?: CasePredicate): SetCheck => ({
    name: 'errored check',
    ...(where && { where }),
    evaluate: () => ({ value: Number.NaN, pass: true }),
  });

  // A check over an errored case ends in error itself, so the second check covers case `b` only.
  it.each<[string, Record<string, Step[]>, SetCheck[], number[]]>([
    ['a failed case and an errored case', { a: ['fail'], b: ['error'] }, [], [1, 1, 0, 0]],
    ['a failed case and a failed check', { a: ['fail'] }, [failedCheck()], [1, 0, 1, 0]],
    [
      'an errored case and an errored check',
      { a: ['error'], b: ['pass'] },
      [erroredCheck(({ id }) => id === 'b')],
      [0, 1, 0, 1],
    ],
    [
      'a failed check and an errored check',
      { a: ['pass'] },
      [failedCheck(), erroredCheck()],
      [0, 0, 1, 1],
    ],
    ['a failed case and an errored check', { a: ['fail'] }, [erroredCheck()], [1, 0, 0, 1]],
    [
      'an errored case and a failed check',
      { a: ['error'], b: ['pass'] },
      [failedCheck(({ id }) => id === 'b')],
      [0, 1, 1, 0],
    ],
  ])('is false for %s, which make two failures', async (_, scripts, checks, failures) => {
    const { summary } = await runEval(scriptedEval(scripts, { checks }));
    const { cases, checks: checked } = summary;
    expect([cases.fail, cases.error, checked.fail, checked.error]).toEqual(failures);
    expect(summary.ok).toBe(false);
  });

  it('is true for a run of expected failures: an xfail is a verdict', async () => {
    const definition = scriptedEval({ a: ['fail'] });
    const cases = definition.dataset.cases.map((c) => ({ ...c, xfail: 'known bug' }));
    const result = await runEval({ ...definition, dataset: { id: 'x', cases } });
    expect(result.cases[0]?.outcome).toBe('xfail');
    expect(result.summary.ok).toBe(true);
  });

  it('is false when an incremental run finishes before any case or check ran', async () => {
    let closed = 0;
    const reporter = {
      ...memoryReporter(),
      close() {
        closed++;
      },
    };
    const run = await startRun(scriptedEval({ a: ['pass'] }), { reporters: [reporter] });
    const result = await run.finish();

    expect(result.cases).toEqual([]);
    expect(result.checks).toEqual([]);
    expect(result.summary.cases).toEqual({
      pass: 0,
      fail: 0,
      error: 0,
      skip: 0,
      xfail: 0,
      xpass: 0,
    });
    expect(result.summary.ok).toBe(false);
    expect(result.summary.stoppedBy).toBeUndefined();
    expect(reporter.events.map((event) => event.type)).toEqual(['RunStarted', 'RunCompleted']);
    expect(reporter.events.at(-1)).toMatchObject({
      type: 'RunCompleted',
      summary: { cases: result.summary.cases, ok: false },
    });
    expect(await run.finish()).toBe(result);
    expect(closed).toBe(1);
  });

  it('is false when only set checks ran, with no case verdict', async () => {
    const run = await startRun(scriptedEval({ a: ['pass'] }, { checks: [all] }));
    const result = await run.finish();
    expect(result.cases).toEqual([]);
    expect(result.checks).toMatchObject([
      { name: 'all', outcome: 'skip', reason: 'partial: 0 of 1 cases ran' },
    ]);
    expect(result.summary).toMatchObject({ cases: { pass: 0 }, checks: { skip: 1 }, ok: false });
  });

  it('is true when a selected case passed, even if a set check is partial', async () => {
    const definition = scriptedEval({ a: ['pass'], b: ['pass'] }, { checks: [all] });
    const [selected] = definition.dataset.cases;
    if (!selected) throw new Error('no case');
    const run = await startRun(definition);
    expect((await run.runCase(selected)).outcome).toBe('pass');
    const result = await run.finish();
    expect(result.cases.map(({ caseId }) => caseId)).toEqual(['a']);
    expect(result.checks).toMatchObject([{ outcome: 'skip', reason: 'partial: 1 of 2 cases ran' }]);
    expect(result.summary).toMatchObject({ cases: { pass: 1 }, ok: true });
    expect(result.summary.stoppedBy).toBeUndefined();
  });

  it('is false when only a declared skip ran', async () => {
    const definition = scriptedEval({ a: ['pass'] });
    const marked = {
      ...definition,
      dataset: {
        id: 'marked',
        cases: definition.dataset.cases.map((evalCase) => ({ ...evalCase, skip: 'later' })),
      },
    };
    const [markedCase] = marked.dataset.cases;
    if (!markedCase) throw new Error('no case');
    const run = await startRun(marked);
    expect((await run.runCase(markedCase)).outcome).toBe('skip');
    expect((await run.finish()).summary).toMatchObject({ cases: { skip: 1 }, ok: false });
  });
});
