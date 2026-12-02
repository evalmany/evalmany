import { readFileSync } from 'node:fs';
import { isInfrastructureError, type Reporter, type TrialkitEvent } from '@trialkit/core';
import { isPlainObject } from '@trialkit/core/util';
import { afterEach, expect, it, vi } from 'vitest';
import { EventBus, type EventInput } from '../../core/src/events.js';
import { createReporter } from '../src/reporter.js';
import { fakeMlflow } from './fake-mlflow.js';
import { bodyOf, eventOf, host, LOG } from './helpers.js';

afterEach(() => vi.useRealTimers());

const CREATE = '/api/2.0/mlflow/runs/create';
const UPDATE = '/api/2.0/mlflow/runs/update';
const LOOKUP = '/api/2.0/mlflow/experiments/get-by-name';
const fixture = new URL('../../../spec/fixtures/mlflow/traced-trials.json', import.meta.url);
const { events } = JSON.parse(readFileSync(fixture, 'utf8')) as { events: TrialkitEvent[] };
const start = eventOf(events, 'RunStarted');
const end = eventOf(events, 'RunCompleted');

const deadline = JSON.parse(
  readFileSync(new URL('../../../spec/fixtures/mlflow-deadlines.json', import.meta.url), 'utf8'),
) as { timeoutMs: number; cases: { atMs: number; dispatched: boolean }[] };

it.each(deadline.cases)(
  'dispatches create only before the request deadline: $atMs ms',
  async ({ atMs, dispatched }) => {
    vi.useFakeTimers();
    let elapsed = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => elapsed);
    const fake = fakeMlflow({ experiments: [{ id: '7', name: 'evals' }] });
    const reporter = createReporter(
      {
        host,
        experimentId: '7',
        requestTimeoutMs: deadline.timeoutMs,
        token: async () => {
          queueMicrotask(() => {
            elapsed = atMs;
          });
          return 'token';
        },
        fetch: fake.fetch,
      },
      'mlflowReporter',
    );
    try {
      const delivery = Promise.resolve(reporter.onEvent(start));
      if (dispatched) {
        await expect(delivery).resolves.toBeUndefined();
      } else {
        const error: unknown = await delivery.catch((reason: unknown) => reason);
        expect(isInfrastructureError(error)).toBe(true);
        expect(error).toHaveProperty(
          'message',
          `mlflow: POST ${CREATE} failed: no reply within ${deadline.timeoutMs} ms`,
        );
      }
      expect(elapsed).toBe(atMs);
      expect(fake.calls.some(({ path }) => path === CREATE)).toBe(dispatched);
    } finally {
      clock.mockRestore();
    }
  },
);

it.each(['initial', 'final', 'finished', 'assessment'] as const)(
  'abandons only the timed-out run during %s',
  async (phase) => {
    const inputs = events.map((event) => {
      const { schemaVersion, runId, time, ...input } = event;
      if (input.type === 'RunStarted' && phase === 'initial') {
        input.labels = Object.fromEntries(Array.from({ length: 250 }, (_, n) => [`l${n}`, 'v']));
      }
      if (input.type === 'CaseStarted' && input.caseId === 'refund' && phase === 'final') {
        input.tags = Array.from({ length: 175 }, (_, n) => `tag-${n}`);
      }
      return input as EventInput;
    });
    const release = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<AbortSignal>();
    const fake = fakeMlflow({ experiments: [{ id: '7', name: 'evals' }] });
    let held = false;
    let batches = 0;
    const reporter = createReporter(
      {
        host,
        experimentId: '7',
        fetch: async (url, init) => {
          const reply = await fake.fetch(url, init);
          if (held) return reply;
          if (url.endsWith(LOG)) batches++;
          if (
            (url.endsWith(LOG) &&
              ((phase === 'initial' && batches === 1) || (phase === 'final' && batches === 2))) ||
            (phase === 'finished' && url.endsWith(UPDATE)) ||
            (phase === 'assessment' && url.endsWith('/assessments'))
          ) {
            held = true;
            entered.resolve(init.signal);
            // The fake applies the request before withholding its reply and ignores the signal.
            await release.promise;
          }
          return reply;
        },
      },
      'mlflowReporter',
    );
    let pending = Promise.resolve();
    let settled = false;
    const observed: Reporter = {
      onEvent(event, runSignal) {
        settled = false;
        pending = Promise.resolve(reporter.onEvent(event, runSignal)).finally(() => {
          settled = true;
        });
        return pending;
      },
    };
    vi.useFakeTimers();
    const abandoned = new EventBus('abandoned', [observed]);
    const independent = new EventBus('independent', [reporter]);
    for (const input of inputs) abandoned.emit(input);
    const signal = await entered.promise;
    const before = fake.calls.length;
    try {
      // This exercises the reporter-drain timer, not an absolute runtime bound.
      const closing = abandoned.close(20);
      await vi.advanceTimersByTimeAsync(20);
      expect((await closing).map((error) => error.message)).toEqual([
        'reporter did not settle within 20 ms',
      ]);
      expect({ aborted: signal.aborted, settled }).toEqual({ aborted: true, settled: true });
      for (const input of inputs) independent.emit(input);
      expect(await independent.close(1000)).toEqual([]);
      expect(fake.runs[1]?.status).toBe('FINISHED');
    } finally {
      release.resolve();
      await pending;
    }
    await reporter.onEvent({ ...end, runId: 'abandoned' });
    const sent = fake.calls.slice(before);
    const attempts = sent
      .filter((call) => call.path === UPDATE && bodyOf(call)['run_id'] === 'run-1')
      .map((call) => bodyOf(call)['status']);
    expect(attempts).toEqual(phase === 'assessment' ? [] : ['FAILED']);
    expect(sent.filter((call) => call.path === LOG && bodyOf(call)['run_id'] === 'run-1')).toEqual(
      [],
    );
    const affectedAssessments = sent.filter((call) => {
      if (!call.path.endsWith('/assessments')) return false;
      const assessment = bodyOf(call)['assessment'];
      if (!(isPlainObject(assessment) && isPlainObject(assessment['metadata']))) {
        throw new Error('assessment request must include metadata');
      }
      return assessment['metadata']['mlflow.assessment.sourceRunId'] === 'run-1';
    });
    expect(affectedAssessments).toEqual([]);
  },
);

it.each(['initial', 'final'] as const)(
  'bounds a failure update already in flight when delivery is abandoned: %s',
  async (phase) => {
    vi.useFakeTimers();
    const entered = Promise.withResolvers<AbortSignal>();
    const release = Promise.withResolvers<void>();
    const fake = fakeMlflow({ experiments: [{ id: '7', name: 'evals' }] });
    let failBatch = phase === 'initial';
    const reporter = createReporter(
      {
        host,
        experimentId: '7',
        requestTimeoutMs: 3000,
        fetch: async (url, init) => {
          if (url.endsWith(LOG) && failBatch) throw new Error('offline');
          const reply = await fake.fetch(url, init);
          if (url.endsWith(UPDATE)) {
            entered.resolve(init.signal);
            await release.promise; // The caller and its timer must not wait for this reply.
          }
          return reply;
        },
      },
      'mlflowReporter',
    );
    const abort = new AbortController();
    if (phase === 'final') {
      await reporter.onEvent(start, abort.signal);
      failBatch = true;
    }
    let settled = false;
    const pending = Promise.resolve(
      reporter.onEvent(phase === 'initial' ? start : end, abort.signal),
    )
      .catch((error: unknown) => error)
      .finally(() => {
        settled = true;
      });
    const signal = await entered.promise;
    try {
      abort.abort();
      await vi.advanceTimersByTimeAsync(250);
      expect({ aborted: signal.aborted, settled }).toEqual({ aborted: true, settled: true });
    } finally {
      release.resolve();
      await pending;
    }
    expect(await pending).toBeUndefined();
    expect(
      fake.calls.filter(({ path }) => path === UPDATE).map((call) => bodyOf(call)['status']),
    ).toEqual(['FAILED']);
  },
);

it('does not rearm a completed failure update when delivery is abandoned', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const abort = new AbortController();
  const updates: AbortSignal[] = [];
  // Abandon after the response settles but before delivery clears its deadline callback.
  const abandonAfter = (turns: number): void => {
    if (turns === 0) abort.abort();
    else queueMicrotask(() => abandonAfter(turns - 1));
  };
  const reporter = createReporter(
    {
      host,
      experimentId: '7',
      requestTimeoutMs: 3000,
      fetch: async (url, init) => {
        if (url.endsWith(LOG)) throw new Error('offline');
        if (url.endsWith(CREATE)) return Response.json({ run: { info: { run_id: '1' } } });
        updates.push(init.signal);
        return {
          ok: true,
          status: 200,
          async text() {
            abandonAfter(5);
            return '{}';
          },
        };
      },
    },
    'mlflowReporter',
  );
  await reporter.onEvent(start, abort.signal);
  expect(abort.signal.aborted).toBe(true);
  expect(updates).toHaveLength(1);
  const timers = vi.getTimerCount();
  await vi.advanceTimersByTimeAsync(250);
  expect({ timers, aborted: updates[0]?.aborted }).toEqual({ timers: 0, aborted: false });
});

it.each([
  { hold: 'token', timeout: 3000, releaseAt: 259, sent: true, aborted: false },
  { hold: 'token', timeout: 3000, releaseAt: 260, sent: false, aborted: false },
  { hold: 'reply', timeout: 3000, releaseAt: 260, sent: true, aborted: true },
  { hold: 'token', timeout: 100, releaseAt: 100, sent: false, aborted: false },
])('honors the shortened deadline before its timer: $hold at $releaseAt ms', async (row) => {
  vi.useFakeTimers();
  let elapsed = 0;
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => elapsed);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const fake = fakeMlflow({ experiments: [{ id: '7', name: 'evals' }] });
  let failBatch = false;
  let failed = false;
  let updateSignal: AbortSignal | undefined;
  const reporter = createReporter(
    {
      host,
      experimentId: '7',
      requestTimeoutMs: row.timeout,
      token: async () => {
        if (failed && row.hold === 'token') {
          entered.resolve();
          await release.promise;
        }
        return 'token';
      },
      fetch: async (url, init) => {
        if (url.endsWith(LOG) && failBatch) {
          failed = true;
          throw new Error('offline');
        }
        const reply = await fake.fetch(url, init);
        if (url.endsWith(UPDATE)) {
          updateSignal = init.signal;
          if (row.hold === 'reply') {
            entered.resolve();
            await release.promise;
          }
        }
        return reply;
      },
    },
    'mlflowReporter',
  );
  const abort = new AbortController();
  try {
    await reporter.onEvent(start, abort.signal);
    failBatch = true;
    const delivery = reporter.onEvent(end);
    await entered.promise;
    elapsed = 10;
    abort.abort();
    elapsed = row.releaseAt; // Move only the clock; neither timeout callback runs.
    release.resolve();
    await expect(delivery).resolves.toBeUndefined();
    const updates = fake.calls.filter(({ path }) => path === UPDATE);
    expect(updates.map((call) => bodyOf(call)['status'])).toEqual(row.sent ? ['FAILED'] : []);
    expect(updateSignal?.aborted ?? false).toBe(row.aborted);
  } finally {
    release.resolve();
    clock.mockRestore();
  }
});

it.each(['valid', 'expired', 'malformed', 'rejected'] as const)(
  'uses a dispatched create reply only for cleanup: %s',
  async (replyKind) => {
    vi.useFakeTimers();
    const token = Promise.withResolvers<string>();
    const entered = Promise.withResolvers<AbortSignal>();
    const release = Promise.withResolvers<void>();
    const fake = fakeMlflow({ experiments: [{ id: '7', name: 'evals' }] });
    const onRun = vi.fn();
    const reporter = createReporter(
      {
        host,
        experimentId: '7',
        requestTimeoutMs: 100,
        token: () => token.promise,
        fetch: async (url, init) => {
          const reply = await fake.fetch(url, init);
          if (!url.endsWith(CREATE)) return reply;
          entered.resolve(init.signal);
          await release.promise;
          if (replyKind === 'rejected') throw new Error('connection closed');
          if (replyKind === 'malformed') {
            return { ok: reply.ok, status: reply.status, text: async () => '{"run":{"info":{}}}' };
          }
          return reply;
        },
      },
      'mlflowReporter',
      onRun,
    );
    const abort = new AbortController();
    let settled = false;
    const delivery = Promise.resolve(reporter.onEvent(start, abort.signal)).finally(() => {
      settled = true;
    });
    void delivery.catch(() => undefined); // The assertion below still observes a rejection.
    try {
      await vi.advanceTimersByTimeAsync(65);
      token.resolve('token');
      const signal = await entered.promise;
      abort.abort();
      await vi.advanceTimersByTimeAsync(replyKind === 'expired' ? 36 : 34);
      expect(signal.aborted).toBe(replyKind === 'expired');
      expect(settled).toBe(true);
    } finally {
      release.resolve();
      await vi.advanceTimersByTimeAsync(0);
      await delivery;
    }
    await reporter.onEvent(end);
    expect(fake.calls.map(({ path }) => path)).toEqual(
      replyKind === 'valid' ? [CREATE, UPDATE] : [CREATE],
    );
    if (replyKind === 'valid') expect(bodyOf(fake.calls[1])['status']).toBe('FAILED');
    expect(onRun).not.toHaveBeenCalled();
  },
);

it.each(['token', 'late token rejection', 'timely token rejection', 'reply body'] as const)(
  'enforces the original create deadline even when the timer has not fired: %s',
  async (phase) => {
    vi.useFakeTimers();
    let elapsed = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => elapsed);
    const tokenEntered = Promise.withResolvers<void>();
    const token = Promise.withResolvers<string>();
    const bodyEntered = Promise.withResolvers<AbortSignal>();
    const body = Promise.withResolvers<void>();
    const fake = fakeMlflow({ experiments: [{ id: '7', name: 'evals' }] });
    const onRun = vi.fn();
    const reporter = createReporter(
      {
        host,
        experimentId: '7',
        requestTimeoutMs: 100,
        token: () => {
          tokenEntered.resolve();
          return token.promise;
        },
        fetch: async (url, init) => {
          const reply = await fake.fetch(url, init);
          if (!url.endsWith(CREATE)) return reply;
          return {
            ok: reply.ok,
            status: reply.status,
            async text() {
              bodyEntered.resolve(init.signal);
              await body.promise;
              return reply.text();
            },
          };
        },
      },
      'mlflowReporter',
      onRun,
    );
    const abort = new AbortController();
    const delivery = Promise.resolve(reporter.onEvent(start, abort.signal)).catch(
      (error: unknown) => error,
    );
    try {
      await tokenEntered.promise;
      elapsed = 100;
      if (phase === 'reply body') elapsed = 60;
      if (phase === 'timely token rejection') elapsed = 99;
      const tokenError = new Error('token callback rejected');
      if (phase.endsWith('rejection')) token.reject(tokenError);
      else token.resolve('token');
      if (phase !== 'reply body') {
        // Baseline code dispatches and reads the body instead of timing out during token lookup.
        body.resolve();
        const error = await delivery;
        if (phase === 'timely token rejection') {
          expect(error).toBe(tokenError);
        } else {
          expect(isInfrastructureError(error)).toBe(true);
          expect(error).toHaveProperty(
            'message',
            `mlflow: POST ${CREATE} failed: no reply within 100 ms`,
          );
        }
        expect(fake.calls).toEqual([]);
      } else {
        const signal = await bodyEntered.promise;
        abort.abort();
        expect(await delivery).toBeUndefined();
        elapsed = 101; // Only 41 ms since dispatch; no timer callback has run.
        body.resolve();
        await vi.advanceTimersByTimeAsync(0);
        expect(fake.calls.map(({ path }) => path)).toEqual([CREATE]);
        expect(signal.aborted).toBe(true);
      }
      expect(onRun).not.toHaveBeenCalled();
    } finally {
      token.resolve('token');
      body.resolve();
      clock.mockRestore();
    }
  },
);

it('cleans up a late create without removing the replacement with the same run ID', async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const cleaned = Promise.withResolvers<void>();
  const fake = fakeMlflow({ experiments: [{ id: '7', name: 'evals' }] });
  let held = false;
  const onRun = vi.fn();
  const reporter = createReporter(
    {
      host,
      experimentId: '7',
      fetch: async (url, init) => {
        if (url.endsWith(CREATE) && !held) {
          held = true;
          const reply = await fake.fetch(url, init);
          entered.resolve();
          await release.promise;
          return reply;
        }
        const reply = await fake.fetch(url, init);
        if (url.endsWith(UPDATE)) cleaned.resolve();
        return reply;
      },
    },
    'mlflowReporter',
    onRun,
  );
  const abort = new AbortController();
  const abandoned = reporter.onEvent(start, abort.signal);
  await entered.promise;
  abort.abort();
  try {
    await abandoned;
    await reporter.onEvent(start);
  } finally {
    release.resolve();
  }
  await cleaned.promise;
  await reporter.onEvent(end);
  expect(
    fake.calls
      .filter(({ path }) => path === UPDATE)
      .map((call) => [bodyOf(call)['run_id'], bodyOf(call)['status']]),
  ).toEqual([
    ['run-1', 'FAILED'],
    ['run-2', 'FINISHED'],
  ]);
  expect(onRun.mock.calls).toEqual([[start.runId, 'run-2']]);
});

it('does not dispatch create after abandoning token lookup', async () => {
  vi.useFakeTimers();
  const entered = Promise.withResolvers<void>();
  const token = Promise.withResolvers<string>();
  const fake = fakeMlflow({ experiments: [{ id: '7', name: 'evals' }] });
  const reporter = createReporter(
    {
      host,
      experimentId: '7',
      token: () => {
        entered.resolve();
        return token.promise;
      },
      fetch: fake.fetch,
    },
    'mlflowReporter',
  );
  const abort = new AbortController();
  let settled = false;
  const delivery = Promise.resolve(reporter.onEvent(start, abort.signal)).finally(() => {
    settled = true;
  });
  await entered.promise;
  abort.abort();
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(true);
  } finally {
    token.resolve('token');
    await delivery;
  }
  expect(fake.calls).toEqual([]);
});

it('keeps a held experiment-name lookup for the surviving run', async () => {
  vi.useFakeTimers();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const fake = fakeMlflow({
    experiments: [{ id: '7', name: 'evals' }],
    intercept: async (call) => {
      if (call.path === LOOKUP) {
        entered.resolve();
        await release.promise;
      }
      return undefined;
    },
  });
  const reporter = createReporter({ host, experimentName: 'evals', fetch: fake.fetch }, 'mlflow');
  const abort = new AbortController();
  let settled = false;
  const abandoned = Promise.resolve(reporter.onEvent(start, abort.signal)).finally(() => {
    settled = true;
  });
  const survivor = reporter.onEvent({ ...start, runId: 'survivor' });
  await entered.promise;
  abort.abort();
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(true);
  } finally {
    release.resolve();
    await abandoned;
    await survivor;
  }
  await reporter.onEvent({ ...end, runId: 'survivor' });
  expect(fake.calls.filter(({ path }) => path === LOOKUP)).toHaveLength(1);
  expect(fake.calls.filter(({ path }) => path === CREATE)).toHaveLength(1);
  expect(fake.runs.map(({ status }) => status)).toEqual(['FINISHED']);
});
