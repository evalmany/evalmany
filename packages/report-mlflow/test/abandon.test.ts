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
) as {
  timeoutMs: number;
  cases: { atMs: number; dispatched: boolean }[];
  replyCases: { replyAtMs: number; resumeAtMs: number; accepted: boolean }[];
};

const failedTimes = JSON.parse(
  readFileSync(new URL('../../../spec/fixtures/mlflow-failed-times.json', import.meta.url), 'utf8'),
) as {
  start: string;
  cases: {
    phase: 'inFlight' | 'idle' | 'failure' | 'handoff' | 'collection';
    why: string;
    abandonedMs: number;
    settledMs?: number;
    endMs: number;
  }[];
};

it.each(failedTimes.cases)('records the FAILED end time when $why', async (row) => {
  const abort = new AbortController();
  const reason = new Error('fixture abandonment');
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const cleanedUp = Promise.withResolvers<void>();
  const fake = fakeMlflow({ experiments: [{ id: '7', name: 'evals' }] });
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse(failedTimes.start));
  const abandon = () => {
    clock.mockReturnValue(row.abandonedMs);
    abort.abort(reason);
    if (row.settledMs !== undefined) clock.mockReturnValue(row.settledMs);
  };
  const reporter = createReporter(
    {
      host,
      experimentId: '7',
      fetch: async (url, init) => {
        const response = await fake.fetch(url, init);
        if (url.endsWith(UPDATE)) cleanedUp.resolve();
        if (url.endsWith(LOG)) {
          if (row.phase === 'failure') {
            clock.mockReturnValue(row.abandonedMs);
            return Response.json({ error_code: 'INVALID_PARAMETER_VALUE' }, { status: 400 });
          }
          if (row.phase === 'inFlight') {
            entered.resolve();
            await release.promise;
          }
        }
        return response;
      },
    },
    'mlflowReporter',
    {
      onRun() {
        if (row.phase === 'handoff') queueMicrotask(() => queueMicrotask(abandon));
      },
    },
  );
  const delivery = reporter.onEvent(
    { ...start, time: failedTimes.start },
    row.phase === 'failure' ? undefined : abort.signal,
  );
  try {
    switch (row.phase) {
      case 'inFlight':
        await entered.promise;
        abandon();
        release.resolve();
        await expect(delivery).rejects.toBe(reason);
        break;
      case 'handoff':
        await expect(delivery).rejects.toBe(reason);
        break;
      case 'idle':
        await delivery;
        abandon();
        await cleanedUp.promise;
        break;
      case 'failure':
        await expect(delivery).rejects.toThrow('returned 400');
        break;
      case 'collection': {
        await delivery;
        clock.mockReturnValue(row.abandonedMs);
        const signal = AbortSignal.abort();
        await expect(reporter.onEvent(eventOf(events, 'CaseStarted'), signal)).rejects.toBe(
          signal.reason,
        );
        break;
      }
    }
    expect(fake.runs[0]).toMatchObject({ status: 'FAILED', endTime: row.endMs });
  } finally {
    release.resolve();
    clock.mockRestore();
  }
});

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

it('makes no token or transport call for a delivery already cancelled', async () => {
  const token = vi.fn(() => 'token');
  const fetch = vi.fn(async () => Response.json({}));
  const reason = new Error('cancelled before delivery');
  const reporter = createReporter(
    { host, experimentName: 'evals', token, fetch },
    'mlflowReporter',
  );

  await expect(reporter.onEvent(start, AbortSignal.abort(reason))).rejects.toBe(reason);
  expect(token).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});

it('finishes a known run when abort arrives as start hands off to idle', async () => {
  const abort = new AbortController();
  const reason = new Error('start is handing off');
  const fake = fakeMlflow({ experiments: [{ id: '7', name: 'evals' }] });
  const reporter = createReporter(
    { host, experimentId: '7', fetch: fake.fetch },
    'mlflowReporter',
    { onRun: () => queueMicrotask(() => queueMicrotask(() => abort.abort(reason))) },
  );

  await expect(reporter.onEvent(start, abort.signal)).rejects.toBe(reason);
  expect(fake.calls.map(({ path }) => path)).toEqual([CREATE, LOG, UPDATE]);
  expect(fake.runs[0]?.status).toBe('FAILED');
});

it.each(Array.from({ length: 24 }, (_, microtasks) => microtasks))(
  'marks a created run FAILED when abort comes %i microtasks after its first log-batch reply',
  async (microtasks) => {
    const abort = new AbortController();
    const fake = fakeMlflow({ experiments: [{ id: '7', name: 'evals' }] });
    const later = (left: number): void =>
      left === 0 ? abort.abort() : queueMicrotask(() => later(left - 1));
    const reporter = createReporter(
      {
        host,
        experimentId: '7',
        fetch: async (url, init) => {
          const reply = await fake.fetch(url, init);
          if (url.endsWith(LOG)) queueMicrotask(() => later(microtasks));
          return reply;
        },
      },
      'mlflowReporter',
    );

    await reporter.onEvent(start, abort.signal).catch(() => undefined);
    await new Promise((resolve) => setImmediate(resolve));

    expect(fake.runs[0]?.status).toBe('FAILED');
  },
);

it('bounds the wait for a FAILED update begun during the handoff to idle', async () => {
  vi.useFakeTimers();
  const fake = fakeMlflow({ experiments: [{ id: '7', name: 'evals' }] });
  const cleanup = Promise.withResolvers<void>();
  const release = Promise.withResolvers<Response>();
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const abort = new AbortController();
  const reason = new Error('start is handing off');
  const reporter = createReporter(
    {
      host,
      experimentId: '7',
      requestTimeoutMs: 100,
      fetch: async (url, init) => {
        if (!url.endsWith(UPDATE)) return fake.fetch(url, init);
        cleanup.resolve();
        return release.promise;
      },
    },
    'mlflowReporter',
    {
      onRun: () =>
        queueMicrotask(() =>
          queueMicrotask(() => {
            abort.abort(reason);
            vi.advanceTimersByTime(160);
          }),
        ),
    },
  );
  let settled = false;
  const delivery = Promise.resolve(reporter.onEvent(start, abort.signal))
    .catch((error: unknown) => error)
    .then((outcome) => {
      settled = true;
      return outcome;
    });
  try {
    await cleanup.promise;
    await vi.advanceTimersByTimeAsync(39);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toBe(true);
    expect(await delivery).toBe(reason);
    expect(warning).toHaveBeenCalledTimes(1);
    expect(warning).toHaveBeenCalledWith(
      'mlflow: run run-1 may remain RUNNING; FAILED was not acknowledged',
    );
  } finally {
    release.resolve(Response.json({}));
    await delivery;
    warning.mockRestore();
  }
});

it.each([
  { id: 'run_1-valid', shown: 'run run_1-valid' },
  { id: 'run-secret\n', shown: 'a run with an unprintable ID' },
  { id: 'z'.repeat(65), shown: 'a run with an unprintable ID' },
  { id: 'r🚧', shown: 'a run with an unprintable ID' },
  { id: 'run-printable-secret', shown: 'a run with an unprintable ID' },
])('only prints a safe server ID in warnings: $shown', async ({ id, shown }) => {
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const reporter = createReporter(
    {
      host,
      experimentId: '7',
      token: () => 'printable-secret',
      fetch: async (url) => {
        if (url.endsWith(CREATE)) return Response.json({ run: { info: { run_id: id } } });
        throw new Error('offline');
      },
    },
    'mlflowReporter',
  );
  try {
    await expect(reporter.onEvent(start)).rejects.toThrow('offline');
    expect(warning.mock.calls).toEqual([
      [`mlflow: ${shown} may remain RUNNING; FAILED was not acknowledged`],
    ]);
  } finally {
    warning.mockRestore();
  }
});

it('drops events for an abandoned run while its request is still in flight', async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const fake = fakeMlflow({ experiments: [{ id: '7', name: 'evals' }] });
  const reporter = createReporter(
    {
      host,
      experimentId: '7',
      fetch: async (url, init) => {
        if (url.endsWith(LOG)) {
          entered.resolve();
          await release.promise;
        }
        return fake.fetch(url, init);
      },
    },
    'mlflowReporter',
  );
  const abort = new AbortController();
  const delivery = Promise.resolve(reporter.onEvent(start, abort.signal)).catch(
    (error: unknown) => error,
  );
  await entered.promise;
  abort.abort();
  try {
    await reporter.onEvent(end);
    expect(fake.calls.map(({ path }) => path)).toEqual([CREATE]);
  } finally {
    release.resolve();
    expect(await delivery).toBe(abort.signal.reason);
  }
  expect(fake.calls.map(({ path }) => path)).toEqual([CREATE, LOG, UPDATE]);
  expect(fake.runs[0]?.status).toBe('FAILED');
});

it('does not dispatch after its own timer has expired while a token was pending', async () => {
  vi.useFakeTimers();
  const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
  const entered = Promise.withResolvers<void>();
  const token = Promise.withResolvers<string>();
  const fetch = vi.fn(async () => Response.json({}));
  const reporter = createReporter(
    {
      host,
      experimentId: '7',
      requestTimeoutMs: 100,
      token: () => {
        entered.resolve();
        return token.promise;
      },
      fetch,
    },
    'mlflowReporter',
  );
  const delivery = Promise.resolve(reporter.onEvent(start)).catch((error: unknown) => error);
  try {
    await entered.promise;
    await vi.advanceTimersByTimeAsync(100);
    expect(await delivery).toHaveProperty('message', expect.stringContaining('within 100 ms'));
    token.resolve('late-token');
    await vi.advanceTimersByTimeAsync(0);
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    token.resolve('late-token');
    clock.mockRestore();
  }
});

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
      expect({ aborted: signal.aborted, settled }).toEqual({ aborted: false, settled: false });
      for (const input of inputs) independent.emit(input);
      expect(await independent.close(1000)).toEqual([]);
      expect(fake.runs[1]?.status).toBe('FINISHED');
    } finally {
      release.resolve();
      await pending.catch(() => undefined); // The bus has already observed the abort reason.
    }
    await reporter.onEvent({ ...end, runId: 'abandoned' });
    const sent = fake.calls.slice(before);
    const attempts = sent
      .filter((call) => call.path === UPDATE && bodyOf(call)['run_id'] === 'run-1')
      .map((call) => bodyOf(call)['status']);
    expect(attempts).toEqual(phase === 'assessment' || phase === 'finished' ? [] : ['FAILED']);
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
  'lets an in-flight failure update finish without attempting another: %s',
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
      await vi.advanceTimersByTimeAsync(0);
      expect({ aborted: signal.aborted, settled }).toEqual({ aborted: false, settled: false });
    } finally {
      release.resolve();
      await pending;
    }
    expect(await pending).toBe(abort.signal.reason);
    expect(
      fake.calls.filter(({ path }) => path === UPDATE).map((call) => bodyOf(call)['status']),
    ).toEqual(['FAILED']);
  },
);

it.each([100, 3000])('caps cleanup on a %s ms request budget', async (timeout) => {
  vi.useFakeTimers();
  const logging = Promise.withResolvers<void>();
  const cleanup = Promise.withResolvers<AbortSignal>();
  const reply = Promise.withResolvers<Response>();
  const release = Promise.withResolvers<Response>();
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const abort = new AbortController();
  const reason = new Error('cancel while logging');
  const reporter = createReporter(
    {
      host,
      experimentId: '7',
      requestTimeoutMs: timeout,
      fetch: async (url, init) => {
        if (url.endsWith(CREATE)) return Response.json({ run: { info: { run_id: '1' } } });
        if (url.endsWith(LOG)) {
          logging.resolve();
          return reply.promise;
        }
        cleanup.resolve(init.signal);
        return release.promise;
      },
    },
    'mlflowReporter',
  );
  const delivery = Promise.resolve(reporter.onEvent(start, abort.signal)).catch(
    (error: unknown) => error,
  );
  await logging.promise;
  abort.abort(reason);
  reply.resolve(Response.json({}));
  const signal = await cleanup.promise;
  const budget = Math.min(250, timeout);
  try {
    await vi.advanceTimersByTimeAsync(budget - 1);
    expect(signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(signal.aborted).toBe(true);
    expect(await delivery).toBe(reason);
    expect(warning.mock.calls.flat().join(' ')).toMatch(/run 1.*RUNNING/);
  } finally {
    release.resolve(Response.json({}));
    warning.mockRestore();
  }
});

it.each(deadline.replyCases)(
  'decides whether the create id was received before cancellation: $replyAtMs ms',
  async ({ replyAtMs, resumeAtMs, accepted }) => {
    vi.useFakeTimers();
    let elapsed = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => elapsed);
    const reading = Promise.withResolvers<string>();
    const body = Promise.withResolvers<string>();
    const fake = fakeMlflow({ experiments: [{ id: '7', name: 'evals' }] });
    const reporter = createReporter(
      {
        host,
        experimentId: '7',
        requestTimeoutMs: deadline.timeoutMs,
        fetch: async (url, init) => {
          const reply = await fake.fetch(url, init);
          if (!url.endsWith(CREATE)) return reply;
          const text = await reply.text();
          return {
            ok: reply.ok,
            status: reply.status,
            text() {
              reading.resolve(text);
              return body.promise;
            },
          };
        },
      },
      'mlflowReporter',
    );
    const abort = new AbortController();
    const delivery = Promise.resolve(reporter.onEvent(start, abort.signal)).catch(
      (error: unknown) => error,
    );
    try {
      const text = await reading.promise;
      elapsed = replyAtMs;
      body.resolve(text);
      queueMicrotask(() => {
        elapsed = resumeAtMs;
        abort.abort();
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(await delivery).toBe(abort.signal.reason);
      expect(fake.calls.map(({ path }) => path)).toEqual(accepted ? [CREATE, UPDATE] : [CREATE]);
      if (accepted) expect(bodyOf(fake.calls[1])['status']).toBe('FAILED');
    } finally {
      abort.abort();
      body.resolve('');
      clock.mockRestore();
    }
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
      { onRun },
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
        elapsed = 101; // Only 41 ms since dispatch; no timer callback has run.
        body.resolve();
        expect(await delivery).toHaveProperty(
          'message',
          `mlflow: POST ${CREATE} failed: no reply within 100 ms`,
        );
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

it('does not remove a replacement with the same run ID while cleanup is still in flight', async () => {
  const entered = Promise.withResolvers<void>();
  const releaseRequest = Promise.withResolvers<void>();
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
        if (url.endsWith(LOG) && !held) {
          held = true;
          const reply = await fake.fetch(url, init);
          entered.resolve();
          await releaseRequest.promise;
          return reply;
        }
        const reply = await fake.fetch(url, init);
        if (url.endsWith(UPDATE)) {
          cleaned.resolve();
          await release.promise;
        }
        return reply;
      },
    },
    'mlflowReporter',
    { onRun },
  );
  const abort = new AbortController();
  const abandoned = Promise.resolve(reporter.onEvent(start, abort.signal)).catch(
    (error: unknown) => error,
  );
  await entered.promise;
  abort.abort();
  releaseRequest.resolve();
  try {
    await cleaned.promise;
    await reporter.onEvent(start);
  } finally {
    release.resolve();
  }
  expect(await abandoned).toBe(abort.signal.reason);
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

it('drains token lookup and the request it belongs to before making the terminal update', async () => {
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
  const delivery = Promise.resolve(reporter.onEvent(start, abort.signal))
    .catch((error: unknown) => error)
    .finally(() => {
      settled = true;
    });
  await entered.promise;
  abort.abort();
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);
  } finally {
    token.resolve('token');
    expect(await delivery).toBe(abort.signal.reason);
  }
  expect(fake.calls.map(({ path }) => path)).toEqual([CREATE, UPDATE]);
  expect(fake.runs[0]?.status).toBe('FAILED');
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
  const abandoned = Promise.resolve(reporter.onEvent(start, abort.signal))
    .catch((error: unknown) => error)
    .finally(() => {
      settled = true;
    });
  const survivor = reporter.onEvent({ ...start, runId: 'survivor' });
  await entered.promise;
  abort.abort();
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);
  } finally {
    release.resolve();
    expect(await abandoned).toBe(abort.signal.reason);
    await survivor;
  }
  await reporter.onEvent({ ...end, runId: 'survivor' });
  expect(fake.calls.filter(({ path }) => path === LOOKUP)).toHaveLength(1);
  expect(fake.calls.filter(({ path }) => path === CREATE)).toHaveLength(1);
  expect(fake.runs.map(({ status }) => status)).toEqual(['FINISHED']);
});

it.each(['create', 'initial', 'finished', 'assessment'] as const)(
  'drains the current %s request without interrupting it',
  async (hold) => {
    const entered = Promise.withResolvers<AbortSignal>();
    const release = Promise.withResolvers<void>();
    const fake = fakeMlflow({ experiments: [{ id: '7', name: 'evals' }] });
    const token = vi.fn(() => 'fake-token');
    const reporter = createReporter(
      {
        host,
        experimentId: '7',
        token,
        fetch: async (url, init) => {
          const reply = await fake.fetch(url, init);
          if (
            (hold === 'create' && url.endsWith(CREATE)) ||
            (hold === 'initial' && url.endsWith(LOG)) ||
            (hold === 'finished' && url.endsWith(UPDATE)) ||
            (hold === 'assessment' && url.endsWith('/assessments'))
          ) {
            entered.resolve(init.signal);
            await release.promise;
          }
          return reply;
        },
      },
      'mlflowReporter',
    );
    const abort = new AbortController();
    if (hold === 'finished' || hold === 'assessment') {
      for (const event of events.slice(0, -1)) await reporter.onEvent(event, abort.signal);
    }
    let settled = false;
    const delivery = Promise.resolve(
      reporter.onEvent(hold === 'create' || hold === 'initial' ? start : end, abort.signal),
    )
      .catch((error: unknown) => error)
      .finally(() => {
        settled = true;
      });
    const requestSignal = await entered.promise;
    const before = fake.calls.length;
    const reason = new Error('stop this delivery');
    abort.abort(reason);
    try {
      await Promise.resolve();
      expect(requestSignal.aborted).toBe(false);
      expect(settled).toBe(false);
      expect(fake.calls).toHaveLength(before);
    } finally {
      release.resolve();
      expect(await delivery).toBe(reason);
    }
    await reporter.onEvent(end);
    const after = fake.calls.slice(before);
    expect(after.map(({ path }) => path)).toEqual(
      hold === 'create' || hold === 'initial' ? [UPDATE] : [],
    );
    if (after.length > 0) expect(bodyOf(after[0])['status']).toBe('FAILED');
    expect(token).toHaveBeenCalledTimes(fake.calls.length);
  },
);

it('caps abandoned delivery at the request plus cleanup budgets and warns with the run ID', async () => {
  vi.useFakeTimers();
  const logging = Promise.withResolvers<AbortSignal>();
  const reply = Promise.withResolvers<Response>();
  const cleanupToken = Promise.withResolvers<string>();
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const fake = fakeMlflow({ experiments: [{ id: '7', name: 'evals' }] });
  let tokenCalls = 0;
  const reporter = createReporter(
    {
      host,
      experimentId: '7',
      requestTimeoutMs: 100,
      token: () => (++tokenCalls === 3 ? cleanupToken.promise : 'fake-token'),
      fetch: async (url, init) => {
        if (!url.endsWith(LOG)) return fake.fetch(url, init);
        logging.resolve(init.signal);
        return reply.promise;
      },
    },
    'mlflowReporter',
  );
  const abort = new AbortController();
  const terminal = vi.fn();
  const delivery = Promise.resolve(reporter.onEvent(start, abort.signal))
    .catch((error: unknown) => error)
    .then(terminal);
  const signal = await logging.promise;
  const reason = new Error('stop while logging');
  try {
    abort.abort(reason);
    await vi.advanceTimersByTimeAsync(99);
    expect(signal.aborted).toBe(false);
    expect(tokenCalls).toBe(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(signal.aborted).toBe(true);
    expect(tokenCalls).toBe(3);
    await vi.advanceTimersByTimeAsync(99);
    expect(terminal).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await delivery;
    expect(terminal).toHaveBeenCalledWith(reason);
    expect(warning).toHaveBeenCalledTimes(1);
    expect(warning.mock.calls.flat().join(' ')).toMatch(/run-1.*RUNNING/);
    expect(warning.mock.calls.flat().join(' ')).not.toContain('fake-token');
    expect(fake.calls.map(({ path }) => path)).toEqual([CREATE]);
  } finally {
    cleanupToken.resolve('late-token');
    reply.resolve(Response.json({}));
    await vi.advanceTimersByTimeAsync(0);
    warning.mockRestore();
  }
});
