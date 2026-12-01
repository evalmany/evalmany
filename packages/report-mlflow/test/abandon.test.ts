import type { Reporter, TrialkitEvent } from '@trialkit/core';
import { runEval } from '@trialkit/core';
import { isPlainObject } from '@trialkit/core/util';
import { afterEach, expect, it, vi } from 'vitest';
import { EventBus, type EventInput } from '../../core/src/events.js';
import { mlflowReporter } from '../src/index.js';
import { fakeMlflow } from './fake-mlflow.js';
import { host, LOG, recorder } from './helpers.js';

afterEach(() => vi.useRealTimers());

it.each(['create', 'initial', 'final'] as const)(
  'abandons only the timed-out run during %s logging',
  async (phase) => {
    const recorded = recorder();
    await runEval(
      {
        name: 'one',
        dataset: { cases: [{ id: 'a', input: 1 }] },
        task: (input) => input,
        scorers: [{ name: 'yes', version: '1', score: () => ({ value: 1, pass: true }) }],
      },
      { reporters: [recorded] },
    );
    const release = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    let batches = 0;
    const fake = fakeMlflow({
      experiments: [{ id: '7', name: 'evals' }],
      intercept: async (call) => {
        if (call.path === LOG && isPlainObject(call.body) && call.body['run_id'] === 'run-1') {
          batches++;
          if (phase !== 'create' && batches === (phase === 'initial' ? 1 : 2)) {
            entered.resolve();
            await release.promise;
          }
        }
        return undefined;
      },
    });
    let creations = 0;
    const reporter = mlflowReporter({
      host,
      experimentId: '7',
      fetch: async (url, init) => {
        const reply = await fake.fetch(url, init);
        if (url.endsWith('/runs/create') && ++creations === 1 && phase === 'create') {
          entered.resolve();
          await release.promise;
        }
        return reply;
      },
    });
    let pending = Promise.resolve();
    const observed: Reporter = {
      onEvent(event, signal) {
        pending = Promise.resolve(reporter.onEvent(event, signal));
        return pending;
      },
    };
    vi.useFakeTimers();
    const abandoned = new EventBus('abandoned', [observed]);
    const independent = new EventBus('independent', [reporter]);
    const inputs = recorded.events.map(
      (event) =>
        Object.fromEntries(
          Object.entries(event).filter(
            ([key]) => !['schemaVersion', 'runId', 'time'].includes(key),
          ),
        ) as EventInput,
    );
    for (const input of inputs) abandoned.emit(input);
    await entered.promise;
    // This exercises the reporter-drain timer, not an absolute runtime bound.
    const closing = abandoned.close(20);
    await vi.advanceTimersByTimeAsync(20);
    expect((await closing).map((error) => error.message)).toEqual([
      'reporter did not settle within 20 ms',
    ]);
    expect(fake.runs[0]?.status).toBe(phase === 'create' ? 'RUNNING' : 'FAILED');
    for (const input of inputs) independent.emit(input);
    expect(await independent.close(1000)).toEqual([]);
    expect(fake.runs[1]?.status).toBe('FINISHED');
    release.resolve();
    await pending;
    const end = recorded.events.at(-1) as TrialkitEvent;
    await reporter.onEvent({ ...end, runId: 'abandoned' });
    expect(fake.runs.map((run) => run.status)).toEqual(['FAILED', 'FINISHED']);
    expect(
      fake.calls.filter(
        (call) =>
          call.path.endsWith('/runs/update') &&
          isPlainObject(call.body) &&
          call.body['run_id'] === 'run-1' &&
          call.body['status'] === 'FINISHED',
      ),
    ).toEqual([]);
  },
);
