import { createHash } from 'node:crypto';
import { getEventListeners } from 'node:events';
import { setImmediate as nextMacrotask } from 'node:timers/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTestSuite, startRun } from '../src/adapter.js';
import { EventBus } from '../src/events.js';
import {
  defineEval,
  infrastructureError,
  jsonlSink,
  type RunOptions,
  type RunResult,
  rate,
  runEval,
  type TrialContext,
  type TrialkitEvent,
  type UsageInput,
  wilson,
  withUsage,
} from '../src/index.js';
import { runTrial, type TrialVerdict } from '../src/trial.js';
import { canonicalJson } from '../src/util.js';
import { isolatedTests } from './adapter-support.js';
import { readSpec, revive } from './helpers.js';

const deadline = readSpec<{
  boundary: { elapsedMs: number; outcome: string; scorerCalls: number }[];
  testForm: { blockMs: number; outcome: string; reason: string };
  returnOnCancellation: {
    outcome: string;
    errorClass: string;
    errorName: string;
    scores: unknown[];
    ok: boolean;
  };
  options: { trialTimeoutMs: number };
}>('fixtures/scenarios/trial-deadline.json');

const guardOrder = readSpec<{
  reason: string;
  rows: {
    why: string;
    work: 'pass' | 'error' | 'hang';
    order: ('settle' | 'guard')[];
    outcome: string;
    error?: string;
    timeoutMs?: number;
    settleMs?: number;
    guardMs?: number;
    guardCuts?: number;
  }[];
  dispatch: {
    why: string;
    timeoutMs: number;
    dispatchMs: number;
    guardMs: number;
    guardFirst: boolean;
    guardCuts: number;
    error: string;
  }[];
}>('fixtures/trial-guard-order.json');

const reporterClose = readSpec<{
  message: string;
  rows: { trialTimeoutMs?: number; boundMs: number }[];
}>('fixtures/reporter-close.json');

/** What the `error` work of the shared rows throws: an error about infrastructure. */
class ScriptedError extends Error {
  override name = 'ScriptedError';
  readonly trialkit = 'infrastructure';
}

const usageCases = readSpec<{
  cases: {
    why: string;
    task: UsageInput[];
    scorers: UsageInput[];
    usage: unknown;
    usageBy: unknown;
  }[];
}>('fixtures/usage-calls.json').cases;

const misuseRows = readSpec<{
  metric: { why: string; name: unknown; error: string }[];
  skip: { why: string; reason: unknown; error: string }[];
}>('fixtures/event-values.json');

const messageCases = readSpec<{
  cases: {
    call: 'metric' | 'rateThreshold' | 'rateOver' | 'rateName' | 'wilson';
    name?: string;
    value?: unknown;
    where?: unknown;
    over?: unknown;
    passes?: unknown;
    n?: number;
    error: string;
  }[];
}>('fixtures/core-messages.json').cases;

const pass = { name: 'pass', version: '1', score: () => ({ value: 1, pass: true }) };
const definition = (task: (input: string, ctx: TrialContext) => unknown = () => 'ok') =>
  defineEval({
    name: 'correctness',
    dataset: { cases: [{ id: 'a', input: 'input' }] },
    task,
    scorers: [pass],
  });

/** The `pass` scorer, and the number of times that it started. */
function countedPass() {
  let starts = 0;
  const scorer = {
    ...pass,
    score: () => {
      starts++;
      return { value: 1, pass: true };
    },
  };
  return { scorer, starts: () => starts };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('record snapshots', () => {
  it('copies attachment data before the task changes it, even if it becomes cyclic', async () => {
    const lines: string[] = [];
    const value: { list: unknown[] } = { list: ['first'] };
    const result = await runEval(
      definition((_input, ctx) => {
        ctx.attach('reply', value);
        value.list.push(value);
        return 'ok';
      }),
      { reporters: [jsonlSink({ write: (line) => void lines.push(line) })] },
    );
    expect(result.reporterErrors).toEqual([]);
    expect(result.cases[0]?.trials[0]?.attachments[0]).toEqual({
      name: 'reply',
      value: { list: ['first'] },
    });
    const events = lines.map((line) => JSON.parse(line) as TrialkitEvent);
    expect(
      events.find((event) => event.type === 'AttachmentAdded' && event.name === 'reply'),
    ).toMatchObject({ value: { list: ['first'] } });
    expect(events.at(-1)?.type).toBe('RunCompleted');
  });

  it('serializes a stateful attachment once and records the same snapshot everywhere', async () => {
    let calls = 0;
    const events: TrialkitEvent[] = [];
    const result = await runEval(
      definition((_input, ctx) => {
        ctx.attach('stateful', { toJSON: () => ({ call: ++calls }) });
      }),
      { reporters: [{ onEvent: (event) => void events.push(event) }] },
    );
    expect(calls).toBe(1);
    expect(result.cases[0]?.trials[0]?.attachments[0]?.value).toEqual({ call: 1 });
    expect(
      events.find((event) => event.type === 'AttachmentAdded' && event.name === 'stateful'),
    ).toMatchObject({ value: { call: 1 } });
  });

  it('names cycles and accepts repeated references that are not cycles', async () => {
    const cycle: { self?: unknown } = {};
    cycle.self = cycle;
    const result = await runEval(
      definition((_input, ctx) => {
        ctx.attach('bad', cycle);
      }),
    );
    expect(result.cases[0]?.outcome).toBe('error');
    expect(result.cases[0]?.reason).toContain('a value contains a cycle');
    const shared = { n: 1 };
    const accepted = await runEval(
      definition((_input, ctx) => {
        ctx.attach('shared', { a: shared, b: shared });
      }),
    );
    expect(accepted.cases[0]?.outcome).toBe('pass');
  });

  it('returns copyable frozen span snapshots and events', async () => {
    const events: TrialkitEvent[] = [];
    const result = await runEval(
      definition((_input, ctx) => {
        ctx.span({ name: 'chat', spanId: 'one', attributes: { nested: [1] }, status: 'ok' });
      }),
      { reporters: [{ onEvent: (item) => void events.push(item) }] },
    );
    expect(structuredClone(result)).toEqual(result);
    const event = events.find((item) => item.type === 'TrialCompleted');
    expect(structuredClone(event)).toEqual(event);
    expect(Object.isFrozen(result.cases[0]?.trials[0]?.spans)).toBe(true);
  });

  it('copies labels and tags into events and case results before task mutation', async () => {
    const labels = { model: 'before' };
    const tags = ['before'];
    const events: TrialkitEvent[] = [];
    const result = await runEval(
      {
        ...definition(() => {
          labels.model = 'after';
          tags.push('after');
        }),
        dataset: { cases: [{ id: 'a', input: 'input', tags }] },
      },
      {
        labels,
        reporters: [{ onEvent: (event) => void events.push(event) }],
      },
    );
    expect(events.find((event) => event.type === 'RunStarted')).toMatchObject({
      labels: { model: 'before' },
    });
    expect(events.find((event) => event.type === 'CaseStarted')).toMatchObject({
      tags: ['before'],
    });
    expect(result.cases[0]?.tags).toEqual(['before']);
  });
});

describe('trial deadlines and case identity', () => {
  it.each([
    ['seal', Object.seal],
    ['preventExtensions', Object.preventExtensions],
  ] as const)(
    'keeps the normal score when the task calls Object.%s on its signal',
    async (_method, lockSignal) => {
      const result = await runEval(
        definition((input, ctx) => {
          lockSignal(ctx.signal);
          return input;
        }),
      );

      expect(result.cases[0]?.trials[0]).toMatchObject({
        outcome: 'pass',
        scores: [{ value: 1, pass: true }],
      });
      expect(result.summary.ok).toBe(true);
    },
  );

  it('records a trial error when private signal setup fails, without starting the task', async () => {
    const task = vi.fn(() => 'ok');
    vi.spyOn(AbortSignal, 'any').mockImplementation(() => {
      throw new Error('private signal setup failed');
    });

    const result = await runEval(definition(task));

    expect(task).not.toHaveBeenCalled();
    expect(result.cases[0]?.trials[0]).toMatchObject({
      outcome: 'error',
      errorClass: 'infrastructure',
      error: { message: 'private signal setup failed' },
    });
  });

  it.each([
    { stop: false, dispatch: false },
    { stop: true, dispatch: false },
    { stop: true, dispatch: true },
  ])(
    'keeps the actual deadline (stop propagation: $stop, dispatch own event: $dispatch)',
    async ({ stop, dispatch }) => {
      let aborts = 0;
      let scorerCalls = 0;
      const expected = deadline.returnOnCancellation;
      const result = await runEval(
        {
          ...definition((_input, ctx) => {
            const { promise, resolve } = Promise.withResolvers<string>();
            if (dispatch) ctx.signal.dispatchEvent(new Event('abort'));
            // The real trial timer dispatches this event. The task returns only after it fires.
            ctx.signal.addEventListener(
              'abort',
              (event) => {
                aborts++;
                if (stop) event.stopImmediatePropagation();
                resolve('wrong');
              },
              { once: true, capture: true },
            );
            return promise;
          }),
          scorers: [
            {
              ...pass,
              score: () => {
                scorerCalls++;
                return { value: 0, pass: false };
              },
            },
          ],
        },
        deadline.options,
      );
      expect(aborts).toBe(1);
      expect(scorerCalls).toBe(0);
      expect(result.cases[0]?.trials[0]).toMatchObject({
        outcome: expected.outcome,
        errorClass: expected.errorClass,
        error: { name: expected.errorName },
        scores: expected.scores,
      });
      expect(result.summary.ok).toBe(expected.ok);
    },
  );

  it.each(['task', 'scorer'] as const)(
    'errors when %s returns after its deadline before the timer can fire',
    async (where) => {
      // A controlled monotonic clock models blocked synchronous work without a wall-clock sleep.
      let now = 100;
      vi.spyOn(performance, 'now').mockImplementation(() => now);
      const result = await runEval(
        {
          ...definition(() => {
            if (where === 'task') now += 11;
            return 'ok';
          }),
          scorers: [
            {
              ...pass,
              score: () => {
                if (where === 'scorer') now += 11;
                return { value: 1, pass: true };
              },
            },
          ],
        },
        { trialTimeoutMs: 10 },
      );
      expect(result.cases[0]).toMatchObject({
        outcome: 'error',
        reason: 'TimeoutError: trial timed out after 10 ms',
      });
    },
  );

  it.each(deadline.boundary)(
    'uses the trial clock when the timer wakes before settlement at $elapsedMs ms',
    async ({ elapsedMs, outcome, scorerCalls }) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      let now = 0;
      vi.spyOn(performance, 'now').mockImplementation(() => now);
      const entered = Promise.withResolvers<void>();
      const gate = Promise.withResolvers<string>();
      const counted = countedPass();
      const running = runEval(
        {
          ...definition(() => {
            entered.resolve();
            return gate.promise;
          }),
          scorers: [counted.scorer],
        },
        { trialTimeoutMs: deadline.options.trialTimeoutMs },
      );
      await entered.promise;
      now = elapsedMs;
      vi.advanceTimersByTime(deadline.options.trialTimeoutMs);
      gate.resolve('ok');
      const result = await running;
      expect(result.cases[0]?.trials[0]?.outcome).toBe(outcome);
      expect(counted.starts()).toBe(scorerCalls);
      expect(result.summary.stoppedBy).toBeUndefined();
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it('rearms a wake on a frozen clock and cuts hung work once the clock advances', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const entered = Promise.withResolvers<AbortSignal>();
    const release = Promise.withResolvers<string>();
    const { trialTimeoutMs } = deadline.options;
    const pending = runEval(
      definition((_, ctx) => {
        entered.resolve(ctx.signal);
        return release.promise;
      }),
      { trialTimeoutMs },
    );
    const signal = await entered.promise;
    try {
      vi.advanceTimersByTime(trialTimeoutMs);
      expect(signal.aborted).toBe(false);
      now = trialTimeoutMs + 1;
      vi.advanceTimersByTime(trialTimeoutMs);
      expect(signal.aborted).toBe(true);
      expect((await pending).cases[0]).toMatchObject({
        outcome: 'error',
        reason: `TimeoutError: trial timed out after ${trialTimeoutMs} ms`,
      });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      release.resolve('ok');
      await pending;
    }
  });

  it.each(['pass', 'fail'] as const)(
    'keeps a %s verdict settled before a delayed coordinator resumes',
    async (outcome) => {
      let now = 100;
      const pending = Promise.withResolvers<TrialVerdict>();
      const running = runTrial(
        {
          evalCase: { id: 'a', input: 'input' },
          trial: 1,
          signal: new AbortController().signal,
          timeoutMs: 10,
          bus: new EventBus('deadline', []),
          origin: { clock: { now: () => now }, started: now },
        },
        () => pending.promise,
      );
      pending.resolve({ outcome, scores: [] });
      // The promise settles first; another case then delays the coordinator past the deadline.
      queueMicrotask(() => {
        now += 11;
      });
      expect((await running).result).toMatchObject({ outcome });
    },
  );
  it('removes the trial abort listener after work settles', async () => {
    const signal = new AbortController().signal;
    const pending = Promise.withResolvers<TrialVerdict>();
    const running = runTrial(
      {
        evalCase: { id: 'a', input: 'input' },
        trial: 1,
        signal,
        timeoutMs: 1000,
        bus: new EventBus('deadline', []),
        origin: { clock: performance, started: performance.now() },
      },
      () => pending.promise,
    );
    expect(getEventListeners(signal, 'abort')).toHaveLength(1);
    pending.resolve({ outcome: 'pass', scores: [] });
    expect((await running).result).toMatchObject({ outcome: 'pass' });
    expect(getEventListeners(signal, 'abort')).toHaveLength(0);
  });

  it('keeps a settled verdict when a later run abort reaches the coordinator first', async () => {
    const pending = Promise.withResolvers<TrialVerdict>();
    const abort = new AbortController();
    const running = runTrial(
      {
        evalCase: { id: 'a', input: 'input' },
        trial: 1,
        signal: abort.signal,
        timeoutMs: 1000,
        bus: new EventBus('deadline', []),
        origin: { clock: performance, started: performance.now() },
      },
      () => pending.promise,
    );
    pending.resolve({ outcome: 'pass', scores: [] });
    queueMicrotask(() => abort.abort(new Error('late abort')));
    expect((await running).result).toMatchObject({ outcome: 'pass' });
  });

  it.each(['clock', 'abort'] as const)(
    'keeps a completed body when a later %s runs before its promise reaction',
    async (kind) => {
      let now = 100;
      vi.spyOn(performance, 'now').mockImplementation(() => now);
      const abort = new AbortController();
      const events: TrialkitEvent[] = [];
      const suite = createTestSuite(
        `settled-${kind}`,
        {
          task: () => 'ok',
          trialTimeoutMs: 10,
          reporters: [{ onEvent: (event) => void events.push(event) }],
        },
        (evalIt) => evalIt('body', () => {}),
      );
      const report = await isolatedTests(suite)[0]?.run(abort.signal, {
        afterTrial: () => {
          queueMicrotask(() => {
            if (kind === 'clock') now += 11;
            else abort.abort(new Error('late abort'));
          });
          return undefined;
        },
      });
      await suite.close();
      expect(report?.status).toBe('pass');
      expect(events.find((event) => event.type === 'TrialCompleted')?.outcome).toBe('pass');
    },
  );

  it.each(['afterTrial', 'withinTrial'] as const)(
    'never retries a thrown %s hook',
    async (kind) => {
      const failure = new Error('native hook failed', { cause: new Error('runner details') });
      const body = vi.fn();
      const events: TrialkitEvent[] = [];
      const suite = createTestSuite(
        `hook failure ${kind}`,
        {
          task: () => 'ok',
          trials: 2,
          errorRetries: 1,
          reporters: [{ onEvent: (event) => void events.push(event) }],
        },
        (evalIt) => evalIt('body', body),
      );
      let calls = 0;
      const hook = () => {
        if (++calls === 1) throw failure;
        return undefined;
      };
      const report = await isolatedTests(suite)[0]?.run(
        undefined,
        kind === 'afterTrial'
          ? { afterTrial: hook }
          : {
              withinTrial: (_, work) => {
                hook();
                return work();
              },
            },
      );
      await suite.close();
      expect(calls).toBe(1);
      expect(body).toHaveBeenCalledTimes(kind === 'afterTrial' ? 1 : 0);
      expect(report?.status).toBe('fail');
      expect(events.filter(({ type }) => type === 'TrialCompleted')).toMatchObject([
        {
          outcome: 'error',
          errorClass: 'infrastructure',
          error: { message: 'native hook failed', cause: { message: 'runner details' } },
        },
      ]);
      expect(events.at(-1)).toMatchObject({ type: 'RunCompleted', summary: { ok: false } });
    },
  );

  it('preserves an earlier run abort even when the blocked task returns after the deadline', async () => {
    let now = 100;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const abort = new AbortController();
    const result = await runEval(
      definition(() => {
        abort.abort(new DOMException('stopped by caller', 'AbortError'));
        now += 11;
      }),
      { signal: abort.signal, trialTimeoutMs: 10 },
    );
    expect(result.cases[0]?.reason).toContain('AbortError: stopped by caller');
  });

  it('does not let a late skip hide a timeout', async () => {
    let now = 100;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const result = await runEval(
      definition((_input, ctx) => {
        now += 11;
        ctx.skip('late');
      }),
      { trialTimeoutMs: 10 },
    );
    expect(result.cases[0]).toMatchObject({
      outcome: 'error',
      reason: 'TimeoutError: trial timed out after 10 ms',
    });
  });

  it.each(deadline.boundary)(
    'uses the shared deadline boundary at $elapsedMs ms: $outcome, $scorerCalls scorer starts',
    async ({ elapsedMs, outcome, scorerCalls }) => {
      let now = 100;
      vi.spyOn(performance, 'now').mockImplementation(() => now);
      const counted = countedPass();
      const result = await runEval(
        {
          ...definition(() => {
            now += elapsedMs;
            return 'ok';
          }),
          scorers: [counted.scorer],
        },
        { trialTimeoutMs: deadline.options.trialTimeoutMs },
      );
      expect(result.cases[0]?.outcome).toBe(outcome);
      expect(counted.starts()).toBe(scorerCalls);
    },
  );

  it('starts no scorer when a run abort ends the trial while the task finishes', async () => {
    const abort = new AbortController();
    const counted = countedPass();
    const result = await runEval(
      {
        ...definition(() => {
          abort.abort(new DOMException('stopped by caller', 'AbortError'));
          return 'ok';
        }),
        scorers: [counted.scorer],
      },
      { signal: abort.signal },
    );
    expect(counted.starts()).toBe(0);
    expect(result.cases[0]?.reason).toContain('AbortError: stopped by caller');
  });

  it.each([
    ['runTimeoutMs', { runTimeoutMs: 20 }, 'runTimeout'],
    ['maxErrors', { maxErrors: 1, concurrency: 2 }, 'maxErrors'],
  ] as const)(
    'starts no scorer when the %s guard cut the trial before its task finished',
    async (_option, options, stoppedBy) => {
      // The run deadline is the behavior under test; a fake timer stands for it.
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
      const started = Promise.withResolvers<void>();
      const gate = Promise.withResolvers<string>();
      const counted = countedPass();
      const running = runEval(
        {
          ...definition((input) => {
            if (input === 'b') throw infrastructureError('HTTP 503');
            started.resolve();
            return gate.promise;
          }),
          dataset: {
            cases: [
              { id: 'a', input: 'a' },
              { id: 'b', input: 'b' },
            ],
          },
          scorers: [counted.scorer],
        },
        options,
      );
      // The run has started its deadline once the task runs.
      await started.promise;
      await vi.advanceTimersByTimeAsync(21);
      const result = await running;
      // The task of `a` finishes after the guard cut its trial.
      gate.resolve('ok');
      await nextMacrotask();
      expect(result.cases[0]).toMatchObject({ caseId: 'a', outcome: 'error' });
      expect(result.summary.stoppedBy).toBe(stoppedBy);
      expect(counted.starts()).toBe(0);
    },
  );

  it('times out a blocking test-form body, as in the shared scenario', async () => {
    const reporter: TrialkitEvent[] = [];
    const suite = createTestSuite(
      'deadline-body',
      {
        task: () => 'ok',
        trialTimeoutMs: deadline.options.trialTimeoutMs,
        reporters: [{ onEvent: (event) => void reporter.push(event) }],
      },
      (evalIt) => {
        evalIt('body', () => {
          // A real blocked event loop is required to exercise the timer race.
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, deadline.testForm.blockMs);
        });
      },
    );
    expect((await isolatedTests(suite)[0]?.run())?.status).toBe('fail');
    await suite.close();
    const trial = reporter.find((event) => event.type === 'TrialCompleted');
    if (trial?.type !== 'TrialCompleted') throw new Error('trial did not complete');
    expect(trial.outcome).toBe(deadline.testForm.outcome);
    expect(`${trial.error?.name}: ${trial.error?.message}`).toBe(deadline.testForm.reason);
  });

  it('hashes the original definition input before the first trial mutates it', async () => {
    const input = { messages: ['initial'] };
    const originalHash = `sha256:${createHash('sha256').update(canonicalJson(input)).digest('hex')}`;
    const result = await runEval({
      name: 'mutable input',
      dataset: { cases: [{ id: 'a', input }] },
      trials: 2,
      earlyStop: false,
      task: (value) => {
        value.messages.push('reply');
        return 'ok';
      },
      scorers: [pass],
    });
    expect(result.cases[0]?.inputHash).toBe(originalHash);
  });

  it('rejects mutated non-JSON input before starting the trial, without an unhandled rejection', async () => {
    const input: { self?: unknown } = {};
    const evalCase = { id: 'a', input };
    const release = Promise.withResolvers<void>();
    let started = 0;
    const run = await startRun({
      name: 'mutated input',
      dataset: { cases: [evalCase] },
      task: async () => {
        started++;
        await release.promise;
        return 'ok';
      },
      scorers: [pass],
    });
    input.self = input;
    const unhandled: unknown[] = [];
    const listener = (reason: unknown) => void unhandled.push(reason);
    process.on('unhandledRejection', listener);
    try {
      const caught = run.runCase(evalCase).then(
        () => undefined,
        (reason: unknown) => reason,
      );
      await nextMacrotask();
      const beforeRelease = await Promise.race([caught, Promise.resolve('pending')]);
      release.resolve();
      const error = await caught;
      await nextMacrotask();
      expect(beforeRelease).toBe(error);
      expect(error).toBeInstanceOf(TypeError);
      expect((error as Error).message).toContain('cycle');
      expect(started).toBe(0);
      expect(unhandled).toEqual([]);
    } finally {
      release.resolve();
      process.off('unhandledRejection', listener);
      await run.finish();
    }
  });

  it('rejects a case id outside the dataset without running it or changing the run', async () => {
    const evalDefinition = definition();
    const run = await startRun(evalDefinition);
    await expect(run.runCase({ id: 'foreign', input: 'input' })).rejects.toThrow(
      /case.*foreign.*dataset/i,
    );
    const first = evalDefinition.dataset.cases[0];
    if (first === undefined) throw new Error('dataset case is missing');
    await run.runCase(first);
    const result = await run.finish();
    expect(result.cases.map((item) => item.caseId)).toEqual(['a']);
    expect(result.summary.ok).toBe(true);
  });
});

describe('usage and null options', () => {
  it.each(usageCases)('shares usage semantics: $why', async (row) => {
    const result = await runEval({
      ...definition((_input, ctx) => {
        for (const usage of row.task) ctx.addUsage(usage);
      }),
      scorers: [
        {
          ...pass,
          score: ({ ctx }) => {
            for (const usage of row.scorers) ctx.addUsage(usage);
            return { value: 1, pass: true };
          },
        },
      ],
    });
    const trial = result.cases[0]?.trials[0];
    expect(trial?.outcome).toBe('pass');
    expect(trial?.usage ?? null).toEqual(row.usage);
    expect(trial?.usageBy ?? null).toEqual(row.usageBy);
  });

  it('treats null optional score fields as absent', async () => {
    const result = await runEval({
      ...definition(),
      scorers: [
        { ...pass, score: () => ({ value: 1, pass: true, reason: null, data: null }) as never },
      ],
    });
    expect(result.cases[0]?.trials[0]?.scores[0]).toEqual({
      name: 'pass',
      version: '1',
      value: 1,
      pass: true,
    });
  });

  it('accepts nested AI SDK counts through withUsage and counts them toward the budget', async () => {
    const usage = {
      inputTokens: 10,
      outputTokens: 5,
      inputTokenDetails: { cacheReadTokens: 4 },
      outputTokenDetails: { reasoningTokens: 2 },
    };
    const task = withUsage(
      () => ({ usage }),
      (output) => output.usage,
    );
    const result = await runEval(
      {
        ...definition(),
        task,
        dataset: {
          cases: [
            { id: 'a', input: 'a' },
            { id: 'b', input: 'b' },
          ],
        },
      },
      { tokenBudget: 15 },
    );
    expect(result.cases[0]?.trials[0]?.usage).toEqual({
      inputTokens: 10,
      outputTokens: 5,
      cachedInputTokens: 4,
      reasoningTokens: 2,
    });
    expect(result.cases[1]?.outcome).toBe('skip');
    expect(result.summary.stoppedBy).toBe('tokenBudget');
  });

  it('prefers flat counts over nested details and records detail-only usage', async () => {
    const result = await runEval(
      definition((_input, ctx) => {
        ctx.addUsage({
          inputTokens: 3,
          cachedInputTokens: 2,
          reasoningTokens: 1,
          inputTokenDetails: { cacheReadTokens: 9 },
          outputTokenDetails: { reasoningTokens: 8 },
        });
        ctx.addUsage({
          inputTokenDetails: { cacheReadTokens: 4 },
          outputTokenDetails: { reasoningTokens: 5 },
        });
      }),
    );
    expect(result.cases[0]?.trials[0]?.usage).toEqual({
      inputTokens: 3,
      outputTokens: 0,
      cachedInputTokens: 6,
      reasoningTokens: 6,
    });
  });

  it.each(['inputTokenDetails', 'outputTokenDetails'] as const)(
    'rejects non-object %s as misuse, even when flat counts are present',
    async (field) => {
      const shapes: [unknown, string][] = [
        [7, '7'],
        ['bad', '"bad"'],
        [false, 'false'],
        [[], '[]'],
      ];
      for (const [value, shown] of shapes) {
        const result = await runEval(
          definition((_input, ctx) => {
            ctx.addUsage({
              inputTokens: 1,
              cachedInputTokens: 2,
              reasoningTokens: 3,
              [field]: value,
            } as unknown as UsageInput);
          }),
        );
        expect(result.cases[0]?.outcome).toBe('error');
        expect(result.cases[0]?.reason).toBe(
          `TypeError: addUsage: ${field} must be an object, got ${shown}`,
        );
      }
    },
  );

  it('reads the two counts of the details and ignores their other keys', async () => {
    const result = await runEval(
      definition((_input, ctx) => {
        ctx.addUsage({
          inputTokens: 10,
          inputTokenDetails: { noCacheTokens: 6, cacheReadTokens: 4, cacheWriteTokens: 1 },
          outputTokenDetails: { textTokens: 3, reasoningTokens: 2, cached_tokens: 9 },
        } as UsageInput);
      }),
    );
    expect(result.cases[0]?.trials[0]?.usage).toEqual({
      inputTokens: 10,
      outputTokens: 0,
      cachedInputTokens: 4,
      reasoningTokens: 2,
    });
  });

  it('takes a Map and a Date as details without reading counts from them', async () => {
    const result = await runEval(
      definition((_input, ctx) => {
        ctx.addUsage({
          inputTokens: 1,
          inputTokenDetails: new Map([['cacheReadTokens', 4]]),
          outputTokenDetails: new Date(0),
        } as unknown as UsageInput);
      }),
    );
    expect(result.cases[0]?.outcome).toBe('pass');
    expect(result.cases[0]?.trials[0]?.usage).toEqual({ inputTokens: 1, outputTokens: 0 });
  });

  it('reads class instances as nested usage details, as it reads them as the usage', async () => {
    class Details {
      readonly cacheReadTokens = 4;
      readonly reasoningTokens = 2;
    }
    const result = await runEval(
      definition((_input, ctx) => {
        ctx.addUsage({
          inputTokens: 1,
          inputTokenDetails: new Details(),
          outputTokenDetails: new Details(),
        });
      }),
    );
    expect(result.cases[0]?.outcome).toBe('pass');
    expect(result.cases[0]?.trials[0]?.usage).toEqual({
      inputTokens: 1,
      outputTokens: 0,
      cachedInputTokens: 4,
      reasoningTokens: 2,
    });
  });

  it('accepts plain, null-prototype and null nested usage details', async () => {
    const result = await runEval(
      definition((_input, ctx) => {
        ctx.addUsage({
          inputTokenDetails: Object.assign(Object.create(null) as object, { cacheReadTokens: 2 }),
          outputTokenDetails: { reasoningTokens: 3 },
        });
        ctx.addUsage({
          inputTokenDetails: null,
          outputTokenDetails: null,
        } as unknown as UsageInput);
      }),
    );
    expect(result.cases[0]?.outcome).toBe('pass');
    expect(result.cases[0]?.trials[0]?.usage).toEqual({
      inputTokens: 0,
      outputTokens: 0,
      cachedInputTokens: 2,
      reasoningTokens: 3,
    });
  });

  it.each([
    { value: null },
    { value: undefined },
    { value: 42 },
    { value: 'usage' },
    { value: [1] },
    { value: { input_tokens: 1 } },
    { value: { prompt_tokens: 1 } },
  ])('treats invalid usage $value as misuse, not a quality failure', async ({ value }) => {
    const result = await runEval(
      definition((_input, ctx) => ctx.addUsage(value as unknown as UsageInput)),
    );
    expect(result.cases[0]?.outcome).toBe('error');
    expect(result.cases[0]?.reason).toMatch(/addUsage/);
  });

  it('treats null usage fields as absent but still records non-null fields', async () => {
    const result = await runEval(
      definition((_input, ctx) => {
        ctx.addUsage({
          inputTokens: null,
          outputTokens: 4,
          cachedInputTokens: null,
          reasoningTokens: null,
          cost: null,
        } as unknown as UsageInput);
        ctx.addUsage({
          inputTokens: null,
          outputTokens: null,
          inputTokenDetails: null,
          outputTokenDetails: null,
        } as unknown as UsageInput);
      }),
    );
    expect(result.cases[0]?.outcome).toBe('pass');
    expect(result.cases[0]?.trials[0]?.usage).toEqual({ inputTokens: 0, outputTokens: 4 });
  });

  it.each([
    'trialTimeoutMs',
    'runTimeoutMs',
    'maxErrors',
    'reporters',
    'labels',
    'config',
    'filter',
    'signal',
    'partialChecks',
    'tokenBudget',
    'concurrency',
  ])('treats null option %s as not given', async (field) => {
    const result = await runEval(definition(), { [field]: null } as unknown as RunOptions);
    expect(result.summary.ok).toBe(true);
  });

  it('refuses undefined in config rather than dropping it', async () => {
    await expect(
      runEval(definition(), { config: { nested: { lost: undefined } } }),
    ).rejects.toThrow(/config.*undefined/i);
  });

  it.each(['metric', 'skip'] as const)(
    'treats a non-string %s argument as misuse',
    async (operation) => {
      const result = await runEval(
        definition((_input, ctx) => {
          if (operation === 'metric') ctx.metric(7 as unknown as string, 1);
          else ctx.skip(7 as unknown as string);
        }),
      );
      expect(result.cases[0]?.outcome).toBe('error');
      expect(result.cases[0]?.reason).toContain(operation);
    },
  );

  it.each([
    ...misuseRows.metric.map((row) => ({ ...row, operation: 'metric' as const, value: row.name })),
    ...misuseRows.skip.map((row) => ({ ...row, operation: 'skip' as const, value: row.reason })),
  ])('shares misuse classification in both forms: $why', async ({ operation, value, error }) => {
    for (const form of ['definition', 'test'] as const) {
      const lines: string[] = [];
      const reporter = jsonlSink({ write: (line) => void lines.push(line) });
      const invoke = (ctx: TrialContext) => {
        if (operation === 'metric') ctx.metric(value as string, 1);
        else ctx.skip(value as string);
      };
      if (form === 'definition') {
        const result = await runEval(
          definition((_input, ctx) => invoke(ctx)),
          { reporters: [reporter] },
        );
        expect(result.cases[0]?.outcome).toBe('error');
      } else {
        const suite = createTestSuite(
          `misuse-${operation}`,
          { task: () => 'ok', reporters: [reporter] },
          (evalIt) => {
            evalIt('case', (ctx) => invoke(ctx));
          },
        );
        expect((await isolatedTests(suite)[0]?.run())?.status).toBe('fail');
        await suite.close();
      }
      const events = lines.map((line) => JSON.parse(line) as TrialkitEvent);
      const trial = events.find((event) => event.type === 'TrialCompleted');
      if (trial?.type !== 'TrialCompleted') throw new Error('trial did not complete');
      expect(trial.error?.message).toBe(error);
      expect(events.at(-1)?.type).toBe('RunCompleted');
    }
  });
});

describe('shared diagnostic messages', () => {
  it.each(messageCases)('$call: $error', async (row) => {
    if (row.call === 'metric') {
      const result = await runEval(
        definition((_input, ctx) => {
          ctx.metric(row.name ?? '', revive(row.value) as number);
        }),
      );
      expect(result.cases[0]?.trials[0]?.error).toMatchObject({
        name: 'RangeError',
        message: row.error,
      });
      return;
    }
    const call = () => {
      if (row.call === 'rateThreshold')
        return rate({ name: row.name ?? '' }).atLeast(revive(row.value) as number);
      if (row.call === 'rateOver')
        return rate({ name: row.name ?? '', over: revive(row.value) as 'cases' });
      if (row.call === 'rateName')
        return rate({
          name: revive(row.value) as string,
          where: revive(row.where) as never,
          over: revive(row.over) as never,
        });
      return wilson(revive(row.passes) as number, row.n ?? 0);
    };
    expect(call).toThrow(row.call === 'rateName' ? TypeError : RangeError);
    expect(call).toThrow(row.error);
  });
});

describe('a guard that aborts a trial', () => {
  it.each(guardOrder.rows)(
    'follows the shared order: $why',
    async ({ work, order, outcome, error, timeoutMs, settleMs, guardMs, guardCuts }) => {
      let now = 0;
      const onCut = vi.fn();
      const pending = Promise.withResolvers<TrialVerdict>();
      const abort = new AbortController();
      const running = runTrial(
        {
          evalCase: { id: 'a', input: 'input' },
          trial: 1,
          signal: abort.signal,
          timeoutMs: timeoutMs ?? 1000,
          bus: new EventBus('guard-order', []),
          origin: { clock: { now: () => now }, started: now },
          onCut,
        },
        () => pending.promise,
      );
      const settle = () => {
        now = Math.max(now, settleMs ?? 5);
        if (work === 'error') pending.reject(new ScriptedError('scripted error'));
        else pending.resolve({ outcome: 'pass', scores: [] });
      };
      const guard = () => {
        now = guardMs ?? 10;
        abort.abort(new DOMException(guardOrder.reason, 'AbortError'));
      };
      if (order[0] === 'settle') {
        settle();
        // The trial learns that its work settled in the reaction to the promise, one microtask
        // later. The guard comes after that, and before the trial resumes.
        queueMicrotask(guard);
      } else {
        guard();
        if (order[1] === 'settle') settle();
      }
      const end = await running;
      if (end.skip !== undefined || end.refused)
        throw new Error('the trial did not end in a result');
      const result = end.result;
      expect(result.outcome).toBe(outcome);
      expect(result.error && `${result.error.name}: ${result.error.message}`).toBe(error);
      expect(onCut).toHaveBeenCalledTimes(guardCuts ?? Number(order[0] === 'guard'));
    },
  );

  it.each(guardOrder.dispatch)('$why', async (row) => {
    let now = 0;
    const controller = new AbortController();
    const onCut = vi.fn();
    const provider = vi.fn((value: string) => value);
    const guard = () => {
      now = row.guardMs;
      controller.abort(new DOMException(guardOrder.reason, 'AbortError'));
    };
    const end = await runTrial(
      {
        evalCase: { id: 'a', input: 'input' },
        trial: 1,
        signal: controller.signal,
        timeoutMs: row.timeoutMs,
        bus: new EventBus('guard-dispatch-order', []),
        origin: { clock: { now: () => now }, started: now },
        onCut,
      },
      async (frame) => {
        if (row.guardFirst) guard();
        now = row.dispatchMs;
        try {
          await frame.call(provider, 'a');
          return { outcome: 'pass', scores: [] };
        } finally {
          if (!row.guardFirst) guard();
        }
      },
    );
    if (end.skip !== undefined || end.refused) throw new Error('the trial did not end in a result');
    const { error, outcome } = end.result;
    expect(outcome).toBe('error');
    expect(error && `${error.name}: ${error.message}`).toBe(row.error);
    expect(onCut).toHaveBeenCalledTimes(row.guardCuts);
    expect(provider).not.toHaveBeenCalled();
  });
});

describe('reporter deadline', () => {
  it.each(
    reporterClose.rows.flatMap((row) =>
      (['event', 'close'] as const).map((stage) => ({ stage, ...row })),
    ),
  )(
    'bounds a reporter that never finishes its $stage at $boundMs ms (trialTimeoutMs $trialTimeoutMs)',
    async ({ stage, trialTimeoutMs, boundMs }) => {
      // The timer is the behavior under test; fake it instead of waiting on wall-clock time.
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const entered = Promise.withResolvers<void>();
      const never = () => {
        entered.resolve();
        return Promise.withResolvers<void>().promise;
      };
      let result: RunResult | undefined;
      void runEval(definition(), {
        ...(trialTimeoutMs !== undefined && { trialTimeoutMs }),
        reporters: [
          {
            onEvent: (event) =>
              stage === 'event' && event.type === 'RunCompleted' ? never() : undefined,
            close: stage === 'close' ? never : () => {},
          },
        ],
      }).then((value) => {
        result = value;
      });
      await entered.promise;
      await vi.advanceTimersByTimeAsync(boundMs - 1);
      expect(result).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(result?.reporterErrors[0]?.message).toBe(
        reporterClose.message.replace('<boundMs>', String(boundMs)),
      );
    },
  );

  it('gives reporters the trial timeout even when the run timeout is shorter', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let done = false;
    const running = runEval(definition(), {
      trialTimeoutMs: 100,
      runTimeoutMs: 10,
      reporters: [
        {
          onEvent: (event) => {
            if (event.type !== 'RunCompleted') return;
            entered.resolve();
            return release.promise;
          },
        },
      ],
    }).then((result) => {
      done = true;
      return result;
    });
    await entered.promise;
    await vi.advanceTimersByTimeAsync(10);
    expect(done).toBe(false);
    release.resolve();
    expect((await running).reporterErrors).toEqual([]);
  });

  it('does not close a reporter after its queue timed out', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let closed = 0;
    const running = runEval(definition(), {
      trialTimeoutMs: 100,
      runTimeoutMs: 10,
      reporters: [
        {
          onEvent: (event) => {
            if (event.type !== 'RunCompleted') return;
            entered.resolve();
            return release.promise;
          },
          close: () => {
            closed++;
          },
        },
      ],
    });
    await entered.promise;
    await vi.advanceTimersByTimeAsync(120_000);
    expect((await running).reporterErrors).toHaveLength(1);
    release.resolve();
    await nextMacrotask();
    expect(closed).toBe(0);
  });
});
