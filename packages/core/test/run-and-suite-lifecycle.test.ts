import { getEventListeners } from 'node:events';
import { afterEach, expect, it, vi } from 'vitest';
import { createSuite, createTestSuite, startRun } from '../src/adapter.js';
import {
  type CaseResult,
  type EvalmanyEvent,
  type RunOptions,
  type RunResult,
  runEval,
  type TokenUsage,
  type TrialContext,
  withUsage,
} from '../src/index.js';
import { UsageTotals } from '../src/usage.js';
import { isolatedTests } from './adapter-support.js';
import { readSpec } from './helpers.js';

const deadline = readSpec<{
  runTimeoutMs: number;
  trialTimeoutMs: number;
  rows: {
    elapsedMs: number;
    ok: boolean;
    stoppedBy?: string;
    taskCalls: number;
    scorerCalls: number;
  }[];
  overlap: { trialTimeoutMs: number; elapsedMs: number; error: string; stoppedBy?: string }[];
  afterFinish: {
    stage: 'task' | 'scorer';
    elapsedMs: number;
    outcome: 'pass' | 'fail' | 'error';
    scorerCalls: number;
    error?: string;
  }[];
  finishPublication: {
    actions: ('settle' | 'cancel')[];
    trials: number;
    tokenBudget: number;
    recordedTrialUsage: TokenUsage;
    lateTrialUsage: TokenUsage;
    ledger: TokenUsage;
    caseIds: string[];
    lateEvents: string[];
    caseReason: string;
  };
  cutoffBeforeFinish: {
    runTimeoutMs: number;
    elapsedMs: number;
    stoppedBy: string;
    trialError: string;
    caseReason: string;
  };
  timerBeforeFinish: { active: boolean; ok: boolean; stoppedBy?: string }[];
}>('fixtures/run-deadline.json');

afterEach(() => vi.restoreAllMocks());

function callerListeners(source: AbortSignal): () => number {
  const views = [source];
  const any = AbortSignal.any.bind(AbortSignal);
  vi.spyOn(AbortSignal, 'any').mockImplementation((signals) => {
    const view = any(signals);
    if (signals.includes(source)) views.push(view);
    return view;
  });
  return () => views.reduce((count, view) => count + getEventListeners(view, 'abort').length, 0);
}

it.each(deadline.rows)(
  'checks the run deadline at $elapsedMs ms without its timer',
  async (row) => {
    let now = 0;
    let taskCalls = 0;
    let scorerCalls = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const result = await runEval(
      {
        name: 'deadline',
        dataset: { cases: ['a', 'b'].map((id) => ({ id, input: id })) },
        task: () => {
          taskCalls++;
          now = row.elapsedMs;
          return 'ok';
        },
        scorers: [
          {
            name: 'pass',
            version: '1',
            score: () => {
              scorerCalls++;
              return { value: 1, pass: true };
            },
          },
        ],
      },
      { runTimeoutMs: deadline.runTimeoutMs, trialTimeoutMs: deadline.trialTimeoutMs },
    );
    expect(result.summary.ok).toBe(row.ok);
    expect(result.summary.stoppedBy).toBe(row.stoppedBy);
    expect(taskCalls).toBe(row.taskCalls);
    expect(scorerCalls).toBe(row.scorerCalls);
    expect(result.reporterErrors).toEqual([]);
  },
);

it.each(deadline.rows)('checks the run clock on timer wake at $elapsedMs ms', async (row) => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  let now = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  const entered = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<string>();
  const task = vi.fn((input: string) => {
    if (input !== 'a') return 'ok';
    entered.resolve();
    return gate.promise;
  });
  const score = vi.fn(() => ({ value: 1, pass: true }));
  try {
    const running = runEval(
      {
        name: 'run deadline wake',
        dataset: { cases: ['a', 'b'].map((id) => ({ id, input: id })) },
        task,
        scorers: [{ name: 'pass', version: '1', score }],
      },
      { runTimeoutMs: deadline.runTimeoutMs, trialTimeoutMs: deadline.trialTimeoutMs },
    );
    await entered.promise;
    now = row.elapsedMs;
    vi.advanceTimersByTime(deadline.runTimeoutMs);
    gate.resolve('ok');
    const result = await running;
    expect(result.summary.ok).toBe(row.ok);
    expect(result.summary.stoppedBy).toBe(row.stoppedBy);
    expect(task).toHaveBeenCalledTimes(row.taskCalls);
    expect(score).toHaveBeenCalledTimes(row.scorerCalls);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it.each(deadline.overlap)('uses the earlier of two due cutoffs: $error', async (row) => {
  let now = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  const score = vi.fn(() => ({ value: 1, pass: true }));
  const result = await runEval(
    {
      name: 'overlapping deadlines',
      dataset: { cases: [{ id: 'a', input: 'a' }] },
      task: () => {
        now = row.elapsedMs;
        return 'ok';
      },
      scorers: [{ name: 'pass', version: '1', score }],
    },
    { runTimeoutMs: deadline.runTimeoutMs, trialTimeoutMs: row.trialTimeoutMs },
  );
  expect(result.cases[0]?.trials[0]?.error?.message).toBe(row.error);
  expect(result.summary.stoppedBy).toBe(row.stoppedBy);
  expect(score).not.toHaveBeenCalled();
});

it.each(deadline.afterFinish)(
  'an active $stage keeps its $outcome after finish disarms the run deadline',
  async (row) => {
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const first = { id: 'a', input: 'a' };
    const score = vi.fn(async () => {
      if (row.stage === 'scorer') {
        entered.resolve();
        await release.promise;
      }
      return { value: 1, pass: true };
    });
    const run = await startRun(
      {
        name: 'finish with active work',
        dataset: { cases: [first] },
        async task(input) {
          if (row.stage === 'task') {
            entered.resolve();
            await release.promise;
            if (row.outcome === 'fail') throw new Error('user failure');
          }
          return input;
        },
        scorers: [{ name: 'score', version: '1', score }],
      },
      { runTimeoutMs: deadline.runTimeoutMs, trialTimeoutMs: deadline.trialTimeoutMs },
    );
    const running = run.runCase(first);
    await entered.promise;
    const finished = await run.finish();
    now = row.elapsedMs;
    release.resolve();
    const result = await running;
    expect(result.trials).toHaveLength(1);
    expect(result.trials[0]?.outcome).toBe(row.outcome);
    expect(result.trials[0]?.error?.message).toBe(row.error);
    expect(score).toHaveBeenCalledTimes(row.scorerCalls);
    expect(finished.cases).toEqual([]);
    expect(finished.summary.stoppedBy).toBeUndefined();
  },
);

it.each(deadline.finishPublication.actions)('finish excludes late work (%s)', async (action) => {
  const contract = deadline.finishPublication;
  const ledger = vi.spyOn(UsageTotals.prototype, 'addTrial');
  const caller = new AbortController();
  const reason = new Error('caller during checks');
  const entered = Promise.withResolvers<TrialContext>();
  const release = Promise.withResolvers<void>();
  const first = { id: 'first', input: 'first' };
  const late = { id: 'late', input: 'late' };
  const events: EvalmanyEvent[] = [];
  let active: TrialContext;
  const run = await startRun(
    {
      name: 'finish isolates ongoing work',
      dataset: { cases: [first, late] },
      async task(value, ctx) {
        if (value === 'late') {
          ctx.attach('before finish', value);
          entered.resolve(ctx);
          await release.promise;
        } else ctx.addUsage(contract.recordedTrialUsage);
        return value;
      },
      scorers: [
        {
          name: 'score',
          version: '1',
          score({ output, ctx }) {
            if (output === 'late') ctx.addUsage(contract.lateTrialUsage);
            return { value: 1, pass: true };
          },
        },
      ],
      checks: [
        {
          name: 'first case',
          where: (row) => row.id === 'first',
          evaluate() {
            active.attach('during finish', 'late');
            if (action === 'cancel') caller.abort(reason);
            release.resolve();
            return { value: 1, pass: true };
          },
        },
      ],
      trials: contract.trials,
      earlyStop: false,
    },
    {
      signal: caller.signal,
      tokenBudget: contract.tokenBudget,
      reporters: [{ onEvent: (event) => void events.push(event) }],
    },
  );
  expect((await run.runCase(first)).outcome).toBe('pass');
  const running = run.runCase(late);
  active = await entered.promise;
  const [finished, own] = await Promise.all([run.finish(), running]);
  expect(ledger).toHaveBeenCalledTimes(contract.trials);
  const totals = ledger.mock.contexts[0] as UsageTotals;
  expect(totals.all.snapshot()).toEqual(contract.ledger);
  expect(totals.task.snapshot()).toEqual(contract.ledger);
  expect(totals.scorers.recorded).toBe(false);
  expect(finished.cases.map((result) => result.caseId)).toEqual(contract.caseIds);
  expect(finished.checks[0]?.outcome).toBe('pass');
  expect(finished.summary).toMatchObject({ ok: true, usage: contract.ledger });
  expect(finished.summary.stoppedBy).toBeUndefined();
  expect(finished.summary.usageBy).toBeUndefined();
  const lateEvents = events.filter((event) => 'caseId' in event && event.caseId === late.id);
  expect(lateEvents.map((event) => event.type)).toEqual(contract.lateEvents);
  expect(own.trials).toHaveLength(1);
  const trial = own.trials[0];
  expect(trial?.attachments).toContainEqual({ name: 'during finish', value: 'late' });
  if (action === 'cancel') {
    expect(trial).toMatchObject({ outcome: 'error', error: { message: reason.message } });
  } else {
    expect(trial).toMatchObject({ outcome: 'pass', usage: contract.lateTrialUsage });
    expect(own).toMatchObject({ outcome: 'error', reason: contract.caseReason });
  }
});

it('preserves an earlier run cutoff for the caller after finish', async () => {
  const contract = deadline.cutoffBeforeFinish;
  let now = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  const entered = Promise.withResolvers<void>();
  const wait = Promise.withResolvers<string>();
  const active = { id: 'active', input: 'active' };
  const probe = { id: 'probe', input: 'probe' };
  const run = await startRun(
    {
      name: 'early cutoff, late trial',
      dataset: { cases: [active, probe] },
      task() {
        entered.resolve();
        return wait.promise;
      },
      scorers: [{ name: 'score', version: '1', score: () => ({ value: 1, pass: true }) }],
      errorRetries: 1,
    },
    { runTimeoutMs: contract.runTimeoutMs },
  );
  const running = run.runCase(active);
  await entered.promise;
  now = contract.elapsedMs;
  const blocked = run.runCase(probe);
  const finished = await run.finish();
  expect((await blocked).reason).toBe(contract.trialError);
  const result = await running;
  expect(result).toMatchObject({ outcome: 'skip', reason: contract.caseReason });
  expect(result.trials[0]?.error?.message).toBe(contract.trialError);
  expect(finished.cases.some(({ caseId }) => caseId === active.id)).toBe(false);
  expect(finished.summary.stoppedBy).toBe(contract.stoppedBy);
});

it.each(deadline.timerBeforeFinish)(
  'keeps the timer cutoff just before finish only if it cut work (active: $active)',
  async ({ active, ok, stoppedBy }) => {
    const { runTimeoutMs, elapsedMs, trialError } = deadline.cutoffBeforeFinish;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<string>();
    const first = { id: 'first', input: 'first' };
    const late = { id: 'late', input: 'late' };
    try {
      const run = await startRun(
        {
          name: 'timer just before finish',
          dataset: { cases: [first, late] },
          task(value) {
            if (value !== 'late') return value;
            entered.resolve();
            return release.promise;
          },
          scorers: [{ name: 'score', version: '1', score: () => ({ value: 1, pass: true }) }],
        },
        { runTimeoutMs },
      );
      expect((await run.runCase(first)).outcome).toBe('pass');
      const running = active ? run.runCase(late) : undefined;
      if (active) await entered.promise;
      now = elapsedMs;
      vi.advanceTimersByTime(runTimeoutMs);
      const result = await run.finish();
      release.resolve('late');
      if (running !== undefined) expect((await running).trials[0]?.error?.message).toBe(trialError);
      expect(result.cases.map(({ caseId }) => caseId)).toEqual(['first']);
      expect(result.summary.ok).toBe(ok);
      expect(result.summary.stoppedBy).toBe(stoppedBy);
    } finally {
      release.resolve('late');
      vi.useRealTimers();
    }
  },
);

it('records caller abort after a decided verdict without a later case', async () => {
  const contract = readSpec<{
    trials: number;
    atLeast: number;
    earlyStop: boolean;
    ok: boolean;
    stoppedBy: string;
    typescriptCase: { outcome: string; passes: number; errors: number; failures: number };
  }>('fixtures/signal-after-verdict.json');
  const controller = new AbortController();
  let calls = 0;
  const result = await runEval(
    {
      name: 'cancelled',
      dataset: { cases: [{ id: 'a', input: 'a' }] },
      task: () => {
        if (++calls === 2) controller.abort();
        return 'ok';
      },
      scorers: [{ name: 'pass', version: '1', score: () => ({ value: 1, pass: true }) }],
      trials: contract.trials,
      verdict: { atLeast: contract.atLeast },
      earlyStop: contract.earlyStop,
    },
    { signal: controller.signal },
  );
  expect(result.cases[0]).toMatchObject(contract.typescriptCase);
  expect(result.summary.ok).toBe(contract.ok);
  expect(result.summary.stoppedBy).toBe(contract.stoppedBy);
  expect(calls).toBe(2);
});

it.each(
  (['run', 'case'] as const).flatMap((scope) =>
    [true, false].map((deadlineFirst) => ({ scope, deadlineFirst })),
  ),
)(
  'observes $scope abort and deadline in order (deadline first: $deadlineFirst)',
  async ({ scope, deadlineFirst }) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const caller = new AbortController();
    caller.signal.addEventListener('abort', () => {
      // Both deadline instants pass before core is notified.
      now = 61;
    });
    const reason = new Error('caller cut');
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<string>();
    const row = { id: 'a', input: 'a' };
    const score = vi.fn(() => ({ value: 1, pass: true }));
    try {
      const run = await startRun(
        {
          name: `observed ${scope} abort`,
          dataset: { cases: [row] },
          trials: 2,
          errorRetries: 1,
          verdict: { atLeast: 1 },
          earlyStop: false,
          task(input, ctx) {
            if (ctx.trial === 1) return input;
            entered.resolve();
            return release.promise;
          },
          scorers: [{ name: 'pass', version: '1', score }],
        },
        { ...(scope === 'run' && { signal: caller.signal }), runTimeoutMs: 40, trialTimeoutMs: 50 },
      );
      const running = run.runCase(row, scope === 'case' ? { signal: caller.signal } : undefined);
      await entered.promise;
      if (deadlineFirst) {
        now = 61;
        vi.advanceTimersByTime(40);
      }
      caller.abort(reason);
      release.resolve('a');
      const result = await running;
      const { summary } = await run.finish();
      expect(result.passes).toBe(1);
      expect(score).toHaveBeenCalledTimes(1);
      expect(result.trials[1]?.error?.message).toBe(
        deadlineFirst ? 'run timed out after 40 ms' : reason.message,
      );
      const signalStop = scope === 'run' ? 'signal' : undefined;
      expect(summary.stoppedBy).toBe(deadlineFirst ? 'runTimeout' : signalStop);
      expect(summary.ok).toBe(!deadlineFirst && scope === 'case');
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  },
);

it('keeps a cut local when a case abort precedes the run abort in an active trial', async () => {
  const caller = new AbortController();
  const local = new AbortController();
  const row = { id: 'a', input: 'a' };
  const run = await startRun(
    {
      name: 'case cut before caller',
      dataset: { cases: [row] },
      trials: 2,
      verdict: { atLeast: 1 },
      earlyStop: false,
      errorRetries: 1,
      task(input, ctx) {
        if (ctx.trial === 2) {
          local.abort(new Error('case cut'));
          caller.abort(new Error('later run cut'));
        }
        return input;
      },
      scorers: [{ name: 'pass', version: '1', score: () => ({ value: 1, pass: true }) }],
    },
    { signal: caller.signal },
  );
  const result = await run.runCase(row, { signal: local.signal });
  expect(result.trials[1]?.error?.message).toBe('case cut');
  const { summary } = await run.finish();
  expect(summary.stoppedBy).toBeUndefined();
  expect(summary.ok).toBe(true);
});

it.each(['startRun', 'runEval'] as const)('reads %s signal once through getters', async (api) => {
  const signal = AbortSignal.abort();
  const task = vi.fn((input: string) => input);
  const row = { id: 'a', input: 'a' };
  const definition = {
    name: `${api} signal getter`,
    dataset: { cases: [row] },
    task,
    scorers: [{ name: 'pass', version: '1', score: () => ({ value: 1, pass: true }) }],
  };
  for (const kind of ['enumerable', 'hidden', 'prototype']) {
    const get = vi.fn(() => signal);
    const options = Object.defineProperty({}, 'signal', { get, enumerable: kind === 'enumerable' });
    const supplied = kind === 'prototype' ? Object.create(options) : options;
    let result: RunResult;
    if (api === 'runEval') result = await runEval(definition, supplied);
    else {
      const run = await startRun(definition, supplied);
      await run.runCase(row);
      result = await run.finish();
    }
    expect(get, kind).toHaveBeenCalledTimes(1);
    expect(result.summary, kind).toMatchObject({ ok: false, stoppedBy: 'signal' });
  }
  expect(task).not.toHaveBeenCalled();
});

it.each(['startRun', 'runEval'] as const)('%s snapshots options once', async (api) => {
  const events: EvalmanyEvent[] = [];
  const calls: string[] = [];
  const labels = { model: 'declared' };
  const config = { model: 'declared' };
  const reporters = [{ onEvent: (event: EvalmanyEvent) => void events.push(event) }];
  const values = {
    tokenBudget: 1,
    filter: () => true,
    labels,
    config,
    reporters,
    maxErrors: 1,
    runTimeoutMs: 30_000,
    trialTimeoutMs: 30_000,
    partialChecks: 'skip',
    signal: new AbortController().signal,
  } satisfies RunOptions;
  const options = api === 'runEval' ? { ...values, concurrency: 1 } : values;
  const getters = Object.entries(options).map(([name, initial]) => {
    const read = vi.fn(() => (name === 'tokenBudget' ? values.tokenBudget : initial));
    return [name, { get: read, enumerable: true }] as const;
  });
  const supplied = Object.defineProperties({}, Object.fromEntries(getters));
  const rows = ['a', 'b'].map((id) => ({ id, input: id }));
  const definition = {
    name: `${api} run options`,
    dataset: { cases: rows },
    task(input: string, ctx: TrialContext) {
      calls.push(input);
      ctx.addUsage({ inputTokens: 1 });
      return input;
    },
    scorers: [{ name: 'pass', version: '1', score: () => ({ value: 1, pass: true }) }],
  };
  const pending = api === 'runEval' ? runEval(definition, supplied) : undefined;
  const starting = api === 'startRun' ? startRun(definition, supplied) : undefined;
  values.tokenBudget = 2;
  labels.model = config.model = 'edited';
  reporters.length = 0;
  let result: RunResult;
  if (pending !== undefined) result = await pending;
  else {
    const run = await starting;
    if (run === undefined) throw new Error('run did not start');
    for (const row of rows) await run.runCase(row);
    result = await run.finish();
  }
  expect(calls).toEqual(['a']);
  expect(result.summary).toMatchObject({ ok: false, stoppedBy: 'tokenBudget' });
  expect(events[0]).toMatchObject({
    type: 'RunStarted',
    labels: { model: 'declared' },
    config: { model: 'declared' },
  });
  for (const [name, { get }] of getters) expect(get, name).toHaveBeenCalledTimes(1);
});

it('reads the test-form options once before validation and declaration', async () => {
  const order: string[] = [];
  const suite = createTestSuite(
    'option reads',
    {
      get task() {
        order.push('task');
        return (value: string, ctx: TrialContext) => {
          ctx.addUsage({ inputTokens: 1 });
          return value;
        };
      },
      get name() {
        order.push('name');
        return 'suite name';
      },
      get concurrent() {
        order.push('concurrent');
        return true;
      },
      get checks() {
        order.push('checks');
        return [];
      },
      get config() {
        order.push('config');
        return {
          toJSON() {
            order.push('serialize');
            return {};
          },
        };
      },
      get tokenBudget() {
        order.push('tokenBudget');
        return 1;
      },
    },
    (evalIt) => {
      order.push('declare');
      evalIt('a', async ({ run }) => {
        expect(await run('a')).toBe('a');
      });
    },
  );
  for (const test of isolatedTests(suite)) await test.run();
  await suite.close();
  expect(suite.name).toBe('suite name');
  expect(order).toEqual([
    'config',
    'tokenBudget',
    'task',
    'checks',
    'name',
    'concurrent',
    'serialize',
    'declare',
  ]);
});

it('captures a suite budget before config serialization can change the options', async () => {
  const options = {
    tokenBudget: 1,
    config: {
      toJSON() {
        options.tokenBudget = 2;
        return { model: 'chosen' };
      },
    },
  };
  const task = vi.fn((value: string, ctx: TrialContext) => {
    ctx.addUsage({ inputTokens: 1 });
    return value;
  });
  const suite = createSuite(
    {
      name: 'budget before config',
      dataset: { cases: ['a', 'b'].map((id) => ({ id, input: id })) },
      task,
      scorers: [{ name: 'pass', version: '1', score: () => ({ value: 1, pass: true }) }],
    },
    options,
  );
  for (const test of isolatedTests(suite)) await test.run();
  expect(options.tokenBudget).toBe(2);
  expect(task.mock.calls.map(([input]) => input)).toEqual(['a']);
  await expect(suite.close()).rejects.toThrow('run stopped early by tokenBudget');
});

it('removes the run abort listener when completed runs share a caller', async () => {
  const caller = new AbortController();
  const listeners = callerListeners(caller.signal);
  const definition = {
    name: 'shared caller',
    dataset: { cases: [{ id: 'a', input: 'a' }] },
    task: (input: string) => input,
    scorers: [{ name: 'pass', version: '1', score: () => ({ value: 1, pass: true }) }],
  };
  for (let i = 0; i < 3; i++) {
    expect((await runEval(definition, { signal: caller.signal })).summary.ok).toBe(true);
    expect(listeners()).toBe(0);
  }
});

it('does not admit a case from a caller abort listener before the run is notified', async () => {
  const caller = new AbortController();
  const row = { id: 'a', input: 'a' };
  const task = vi.fn(() => 'a');
  let pending: Promise<CaseResult> | undefined;
  caller.signal.addEventListener(
    'abort',
    () => {
      pending = run.runCase(row);
    },
    { capture: true },
  );
  const run = await startRun(
    {
      name: 'reentrant caller abort',
      dataset: { cases: [row] },
      task,
      scorers: [{ name: 'pass', version: '1', score: () => ({ value: 1, pass: true }) }],
    },
    { signal: caller.signal },
  );
  caller.abort();
  expect(await pending).toMatchObject({ outcome: 'skip', reason: 'run aborted' });
  expect((await run.finish()).summary.stoppedBy).toBe('signal');
  expect(task).not.toHaveBeenCalled();
});

it.each(['none', 'same', 'dependent'] as const)(
  'publishes the stop cause before reentrant finish (case signal: %s)',
  async (scope) => {
    const caller = new AbortController();
    let caseOptions: { signal: AbortSignal } | undefined;
    if (scope === 'same') caseOptions = { signal: caller.signal };
    if (scope === 'dependent') caseOptions = { signal: AbortSignal.any([caller.signal]) };
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const [first, second] = [
      { id: 'a', input: 'a' },
      { id: 'b', input: 'b' },
    ] as const;
    const task = vi.fn((input: string) => input);
    let skipped: Promise<CaseResult> | undefined;
    let finished: Promise<RunResult> | undefined;
    caller.signal.addEventListener(
      'abort',
      (event) => {
        event.stopImmediatePropagation();
        skipped = run.runCase(second, caseOptions);
        finished = run.finish();
      },
      { capture: true },
    );
    const run = await startRun(
      {
        name: 'reentrant finish',
        dataset: { cases: [first, second] },
        task,
        scorers: [{ name: 'pass', version: '1', score: () => ({ value: 1, pass: true }) }],
      },
      { signal: caller.signal, runTimeoutMs: 10 },
    );
    expect((await run.runCase(first)).outcome).toBe('pass');
    now = 20;
    caller.abort();
    expect(await skipped).toMatchObject({ outcome: 'skip', reason: 'run aborted' });
    expect(await finished).toMatchObject({ summary: { ok: false, stoppedBy: 'signal' } });
    expect(task.mock.calls.map(([input]) => input)).toEqual(['a']);
  },
);

it('observes the run caller before a shared case signal when an active trial reenters', async () => {
  const caller = new AbortController();
  const reason = new Error('run and case stopped');
  const row = { id: 'a', input: 'a' };
  const provider = vi.fn((input: string) => input);
  const wrapped = withUsage(provider, () => ({ inputTokens: 1 }));
  const run = await startRun(
    {
      name: 'shared signal during dispatch',
      dataset: { cases: [row] },
      trials: 2,
      verdict: { atLeast: 1 },
      earlyStop: false,
      task(input, ctx) {
        if (ctx.trial === 2) {
          caller.signal.addEventListener('abort', () => {
            void Promise.resolve(wrapped(input, ctx)).catch(() => {});
          });
          caller.abort(reason);
        }
        return input;
      },
      scorers: [{ name: 'pass', version: '1', score: () => ({ value: 1, pass: true }) }],
    },
    { signal: caller.signal },
  );
  const result = await run.runCase(row, { signal: caller.signal });
  expect(result.passes).toBe(1);
  expect(result.trials[1]?.error?.message).toBe(reason.message);
  expect((await run.finish()).summary).toMatchObject({ ok: false, stoppedBy: 'signal' });
  expect(provider).not.toHaveBeenCalled();
});

it.each([false, true])(
  'keeps its only caller listener until the last trial settles after finish (abort: %s)',
  async (abort) => {
    const caller = new AbortController();
    const listeners = callerListeners(caller.signal);
    const reason = new Error('caller after finish');
    const first = Promise.withResolvers<string>();
    const last = Promise.withResolvers<string>();
    const rows = [
      { id: 'a', input: 'a' },
      { id: 'b', input: 'b' },
    ] as const;
    const events: EvalmanyEvent[] = [];
    let dispatched: AbortSignal | undefined;
    const run = await startRun(
      {
        name: 'finished run with active trials',
        dataset: { cases: rows },
        task(input, ctx) {
          if (input === 'a') {
            return first.promise.then((value) => {
              ctx.attach('after finish', value);
              ctx.addUsage({ inputTokens: 5 });
              return value;
            });
          }
          dispatched = ctx.signal;
          return last.promise;
        },
        scorers: [{ name: 'pass', version: '1', score: () => ({ value: 1, pass: true }) }],
      },
      { signal: caller.signal, reporters: [{ onEvent: (event) => void events.push(event) }] },
    );
    expect(listeners()).toBe(1);
    const activeFirst = run.runCase(rows[0]);
    const activeLast = run.runCase(rows[1]);
    const finished = await run.finish();
    expect(listeners()).toBe(1);
    first.resolve('a');
    const completedFirst = await activeFirst;
    expect(completedFirst.trials[0]).toMatchObject({
      usage: { inputTokens: 5, outputTokens: 0 },
      attachments: expect.arrayContaining([{ name: 'after finish', value: 'a' }]),
    });
    expect(listeners()).toBe(1);
    if (abort) {
      caller.abort(reason);
      expect(dispatched?.reason).toBe(reason);
    }
    last.resolve('b');
    const late = await activeLast;
    if (abort) expect(late.trials[0]?.error?.message).toBe(reason.message);
    expect(listeners()).toBe(0);
    expect(finished.cases).toEqual([]);
    expect(finished.summary.usage.inputTokens).toBe(0);
    expect(events.map((event) => event.type)).toEqual([
      'RunStarted',
      'CaseStarted',
      'TrialStarted',
      'CaseStarted',
      'TrialStarted',
      'RunCompleted',
    ]);
  },
);

it.each(['definition', 'body'])(
  'closes a %s suite without caller-cancellation evidence',
  async (form) => {
    const contract = readSpec<{ caseIds: string[]; events: string[]; ok: boolean }>(
      'fixtures/suite-close.json',
    );
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const events: EvalmanyEvent[] = [];
    const reporters = [{ onEvent: (event: EvalmanyEvent) => void events.push(event) }];
    const work = async () => {
      entered.resolve();
      await release.promise;
      return 'ok';
    };
    const suite =
      form === 'definition'
        ? createSuite(
            {
              name: 'closed',
              dataset: { cases: contract.caseIds.map((id) => ({ id, input: id })) },
              task: work,
              scorers: [{ name: 'pass', version: '1', score: () => ({ value: 1, pass: true }) }],
            },
            { reporters },
          )
        : createTestSuite('closed', { task: () => 'ok', reporters }, (evalIt) => {
            for (const id of contract.caseIds) {
              evalIt(id, async () => {
                await work();
              });
            }
          });
    const first = isolatedTests(suite)[0];
    if (first === undefined) throw new Error('missing first case');
    const running = Promise.allSettled([first.run()]);
    await entered.promise;
    try {
      await expect(suite.close()).resolves.toBeUndefined();
      expect(events.map((event) => event.type)).toEqual(contract.events);
      const completed = events.at(-1);
      expect(completed?.type).toBe('RunCompleted');
      if (completed?.type !== 'RunCompleted') throw new Error('missing run completion');
      expect(completed.summary.ok).toBe(contract.ok);
      expect(completed.summary.stoppedBy).toBeUndefined();
    } finally {
      release.resolve();
      await running;
    }
  },
);

interface AbortOrigin {
  caseIds: string[];
  closeDuringCancellation: number[];
  concurrency: number;
  trials: number;
  errorRetries: number[];
  reason: string;
  caller: { ok: boolean; stoppedBy: string };
  close: { ok: boolean; stoppedBy?: string };
}

const abortOrigin = readSpec<AbortOrigin>('fixtures/abort-origin.json');

it.each(abortOrigin.closeDuringCancellation)(
  'keeps a caller abort when the suite closes before the case settles at concurrency %s',
  async (concurrency) => {
    const entered = Promise.withResolvers<void>();
    const controller = new AbortController();
    const events: EvalmanyEvent[] = [];
    const suite = createSuite(
      {
        name: 'interrupted',
        dataset: { cases: abortOrigin.caseIds.map((id) => ({ id, input: id })) },
        task: async (value) => {
          if (value === abortOrigin.caseIds[0]) return value;
          entered.resolve();
          return new Promise<string>(() => {});
        },
        scorers: [{ name: 'pass', version: '1', score: () => ({ value: 1, pass: true }) }],
      },
      { concurrency, reporters: [{ onEvent: (event) => void events.push(event) }] },
    );
    const [first, second] = isolatedTests(suite);
    if (!(first && second)) throw new Error('missing cases');
    await first.run();
    const running = Promise.allSettled([second.run(controller.signal)]);
    await entered.promise;
    controller.abort(new Error(abortOrigin.reason));
    await expect(suite.close()).rejects.toThrow('run stopped early by signal');
    await running;
    expect(events.at(-1)).toMatchObject({ type: 'RunCompleted', summary: abortOrigin.caller });
  },
);

it.each([1, abortOrigin.concurrency])(
  'records a caller cut of trial one with no retries at concurrency %s',
  async (concurrency) => {
    const controller = new AbortController();
    let calls = 0;
    let scores = 0;
    const result = await runEval(
      {
        name: 'first trial abort',
        dataset: { cases: [{ id: 'a', input: 'a' }] },
        trials: abortOrigin.trials,
        errorRetries: 0,
        task: () => {
          calls++;
          controller.abort(new Error(abortOrigin.reason));
          return 'ok';
        },
        scorers: [
          {
            name: 'pass',
            version: '1',
            score: () => {
              scores++;
              return { value: 1, pass: true };
            },
          },
        ],
      },
      { signal: controller.signal, concurrency },
    );
    expect(calls).toBe(1);
    expect(scores).toBe(0);
    expect(result.cases[0]).toMatchObject({ outcome: 'error', errors: 1 });
    expect(result.summary).toMatchObject(abortOrigin.caller);
  },
);

it.each(
  (['close', 'caller'] as const).flatMap((action) =>
    abortOrigin.errorRetries.map((errorRetries) => ({ action, errorRetries })),
  ),
)(
  'distinguishes $action during concurrent work with $errorRetries retries',
  async ({ action, errorRetries }) => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const controller = new AbortController();
    const events: EvalmanyEvent[] = [];
    let calls = 0;
    const suite = createSuite(
      {
        name: `parallel ${action}`,
        dataset: { cases: abortOrigin.caseIds.map((id) => ({ id, input: id })) },
        trials: abortOrigin.trials,
        errorRetries,
        task: async () => {
          if (++calls === abortOrigin.caseIds.length) entered.resolve();
          await release.promise;
          return 'ok';
        },
        scorers: [{ name: 'pass', version: '1', score: () => ({ value: 1, pass: true }) }],
      },
      {
        concurrency: abortOrigin.concurrency,
        reporters: [{ onEvent: (event) => void events.push(event) }],
      },
    );
    const first = isolatedTests(suite)[0];
    if (first === undefined) throw new Error('missing first case');
    const running = Promise.allSettled([first.run(controller.signal)]);
    await entered.promise;
    try {
      if (action === 'caller') {
        controller.abort(new Error(abortOrigin.reason));
        await running;
        await expect(suite.close()).rejects.toThrow('run stopped early by signal');
      } else {
        await expect(suite.close()).rejects.toThrow(/b: .*the suite ended/);
      }
      expect(calls).toBe(abortOrigin.caseIds.length);
      const completed = events.at(-1);
      if (completed?.type !== 'RunCompleted') throw new Error('missing run completion');
      expect(completed.summary.ok).toBe(abortOrigin[action].ok);
      expect(completed.summary.stoppedBy).toBe(abortOrigin[action].stoppedBy);
    } finally {
      release.resolve();
      await running;
      await suite.close().catch(() => undefined);
    }
  },
);
