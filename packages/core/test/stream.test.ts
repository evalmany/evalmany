import { afterEach, describe, expect, it, vi } from 'vitest';
import { isMisuse } from '../src/errors.js';
import { runEval } from '../src/index.js';
import { fromStream } from '../src/stream.js';
import type { TrialContext } from '../src/types.js';
import { readSpec } from './helpers.js';

// `stream-budget.test.ts` runs `fromStream` in an eval. These tests call the task themselves, with
// a context of their own, to see each call that it makes.

/** The part of a trial context that `fromStream` uses: the signal, and the metrics it records. */
function context(signal: AbortSignal = new AbortController().signal) {
  const metrics: [string, number][] = [];
  const ctx = {
    signal,
    metric: (name: string, value: number) => void metrics.push([name, value]),
  } as unknown as TrialContext;
  return { ctx, metrics };
}

/** A source with the calls it gets: what `next()` gives, and how often `next` and `return` run. */
function source(steps: (() => Promise<IteratorResult<string>>)[]) {
  const calls = { next: 0, return: 0 };
  const iterable = (): AsyncIterable<string> => ({
    [Symbol.asyncIterator]: () => ({
      next: () => {
        const step = steps[calls.next++];
        return step ? step() : Promise.resolve({ value: undefined, done: true });
      },
      return: async () => {
        calls.return++;
        return { value: undefined, done: true };
      },
    }),
  });
  return { iterable, calls };
}

const chunk = (value: string) => () =>
  Promise.resolve<IteratorResult<string>>({ value, done: false });

afterEach(() => {
  vi.useRealTimers();
});

describe('fromStream', () => {
  it('records the time to the first chunk, once, in milliseconds since the task started', async () => {
    // The clock does not start at 0, and it moves while the chunks arrive.
    vi.useFakeTimers({ toFake: ['performance'] });
    vi.advanceTimersByTime(1_000);
    const later = (value: string) => () => {
      vi.advanceTimersByTime(10);
      return chunk(value)();
    };
    const { iterable } = source([later('a'), later('b'), later('c')]);
    const { ctx, metrics } = context();

    const output = await fromStream(iterable, (parts) => parts.join(''))('in', ctx);

    expect(output).toBe('abc');
    expect(metrics).toEqual([['firstChunkMs', 10]]);
  });

  it('calls collect once with all chunks when the stream ends', async () => {
    const { iterable } = source([chunk('a'), chunk('b')]);
    const collect = vi.fn((parts: string[]) => parts.join(''));
    const { ctx } = context();
    expect(await fromStream(iterable, collect)('in', ctx)).toBe('ab');
    expect(collect).toHaveBeenCalledOnce();
    expect(collect).toHaveBeenCalledWith(['a', 'b']);
  });

  it('does not wait for a source return that never settles', async () => {
    const controller = new AbortController();
    const closed = vi.fn(() => new Promise<IteratorResult<string>>(() => {}));
    const iterable = (): AsyncIterable<string> => ({
      [Symbol.asyncIterator]: () => ({
        next: () => new Promise<IteratorResult<string>>(() => {}),
        return: closed,
      }),
    });
    const { ctx } = context(controller.signal);
    const running = fromStream(iterable, (parts) => parts.join(''))('in', ctx);
    controller.abort(new Error('stop'));
    await expect(running).rejects.toThrow('stop');
    expect(closed).toHaveBeenCalledOnce();
  });

  it('does not ask a source for a chunk when the signal is aborted already', async () => {
    const controller = new AbortController();
    controller.abort(new Error('the trial ended'));
    const { iterable, calls } = source([chunk('a')]);
    const { ctx } = context(controller.signal);

    await expect(fromStream(iterable, (parts) => parts.join(''))('in', ctx)).rejects.toThrow(
      'the trial ended',
    );

    expect(calls).toEqual({ next: 0, return: 1 });
  });

  it('does not collect the chunks of a stream when the signal aborts as its last chunk arrives', async () => {
    const controller = new AbortController();
    const collect = vi.fn((parts: string[]) => parts.join(''));
    // The last answer of the source is there; the signal aborts a few turns later, before the task
    // goes on. The race inside the task has been won by the source.
    const last = () => {
      const done = Promise.resolve<IteratorResult<string>>({ value: undefined, done: true });
      void done.then(() => undefined).then(() => controller.abort(new Error('the trial ended')));
      return done;
    };
    const { iterable } = source([chunk('a'), last]);
    const { ctx } = context(controller.signal);

    await expect(fromStream(iterable, collect)('in', ctx)).rejects.toThrow('the trial ended');

    expect(collect).not.toHaveBeenCalled();
  });

  it('closes a source that has no return, without an error', async () => {
    const controller = new AbortController();
    const abort = () => {
      controller.abort(new Error('the trial ended'));
      return chunk('a')();
    };
    const iterable = (): AsyncIterable<string> => ({
      [Symbol.asyncIterator]: () => ({ next: abort }),
    });
    const { ctx } = context(controller.signal);

    await expect(fromStream(iterable, (parts) => parts.join(''))('in', ctx)).rejects.toThrow(
      'the trial ended',
    );
  });
});

describe('fromStream in a trial that runs out of time', () => {
  const base = {
    name: 'stream',
    dataset: { cases: [{ id: 'a', input: 'in' }] },
    scorers: [{ name: 'check', version: '1', score: () => ({ value: 1, pass: true }) }],
  };

  it('does not collect when the deadline passed while the last read ran, before the timer fired', async () => {
    // The clock jumps past the limit inside next(), so no timer has had a turn to abort the signal.
    let now = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
    try {
      const collect = vi.fn((parts: string[]) => parts.join(''));
      const task = fromStream((): AsyncIterable<string> => {
        const iterator: AsyncIterator<string> = {
          next: () => {
            now = 25;
            return Promise.resolve({ value: undefined, done: true });
          },
        };
        return { [Symbol.asyncIterator]: () => iterator };
      }, collect);

      const result = await runEval({ ...base, task }, { trialTimeoutMs: 10 });

      expect(result.cases[0]?.reason).toBe('TimeoutError: trial timed out after 10 ms');
      expect(collect).not.toHaveBeenCalled();
    } finally {
      clock.mockRestore();
    }
  });

  it('closes a hanging source when an app listener stops the public signal event', async () => {
    let closes = 0;
    const task = fromStream(
      (_input: string, ctx): AsyncIterable<string> => {
        ctx.signal.addEventListener('abort', (event) => event.stopImmediatePropagation());
        const iterator: AsyncIterator<string> = {
          next: () => new Promise<IteratorResult<string>>(() => {}),
          return: () => {
            closes++;
            return Promise.resolve({ value: undefined, done: true });
          },
        };
        return { [Symbol.asyncIterator]: () => iterator };
      },
      (parts) => parts.join(''),
    );

    // A real timer: the trial's own timer must end the read.
    const result = await runEval({ ...base, task }, { trialTimeoutMs: 20 });

    expect(result.cases[0]?.reason).toBe('TimeoutError: trial timed out after 20 ms');
    expect(closes).toBe(1);
  });
});

interface StreamCase {
  name: string;
  steps: (
    | { chunk: string; advanceMs?: number }
    | { throw: string }
    | { hang: true }
    | { abortThenChunk: string }
    | { abortThenEnd: true }
  )[];
  returns?: unknown;
  streamThrows?: string;
  iteratorThrows?: string;
  collect: 'join' | { throw: string };
  abort?: 'before' | 'while-hanging';
  closeThrows?: boolean;
  expected: {
    output: string | null;
    error: null | { message: string } | { misuse: true } | { abort: true };
    metrics: Record<string, number>;
    nextCalls: number;
    closes: number;
    collected: string[][];
  };
}

/** A source that plays the steps of a case, and counts the calls it gets. */
function scriptedSource(row: StreamCase, abort: () => void) {
  const calls = { nextCalls: 0, closes: 0 };
  const steps = [...row.steps];
  const next = (): Promise<IteratorResult<string>> => {
    calls.nextCalls++;
    const step = steps.shift();
    if (step === undefined) return Promise.resolve({ value: undefined, done: true });
    if ('throw' in step) return Promise.reject(new Error(step.throw));
    if ('hang' in step) {
      queueMicrotask(abort);
      return new Promise(() => {});
    }
    if ('abortThenEnd' in step) {
      abort();
      return Promise.resolve({ value: undefined, done: true });
    }
    if ('abortThenChunk' in step) {
      abort();
      return Promise.resolve({ value: step.abortThenChunk, done: false });
    }
    vi.advanceTimersByTime(step.advanceMs ?? 0);
    return Promise.resolve({ value: step.chunk, done: false });
  };
  const close = (): Promise<IteratorResult<string>> => {
    calls.closes++;
    if (row.closeThrows) return Promise.reject(new Error('close failed'));
    return Promise.resolve({ value: undefined, done: true });
  };
  const iterable = (): AsyncIterable<string> => ({
    [Symbol.asyncIterator]: () => {
      if (row.iteratorThrows !== undefined) throw new Error(row.iteratorThrows);
      return { next, return: close };
    },
  });
  return { iterable, calls };
}

function expectOutcome(
  expected: StreamCase['expected'],
  outcome: { output: string } | { error: unknown },
  abortReason: Error,
) {
  if (expected.error === null) {
    expect(outcome).toEqual({ output: expected.output });
  } else if ('message' in expected.error) {
    expect(outcome).toEqual({ error: new Error(expected.error.message) });
    expect(isMisuse((outcome as { error: unknown }).error)).toBe(false);
  } else if ('abort' in expected.error) {
    expect(outcome).toEqual({ error: abortReason });
  } else {
    expect(isMisuse((outcome as { error: unknown }).error)).toBe(true);
  }
}

describe('fromStream, as spec/streams.md fixes it', () => {
  const { cases } = readSpec<{ cases: StreamCase[] }>('fixtures/streams.json');

  it.each(cases.map((row) => [row.name, row] as const))('%s', async (_, row) => {
    vi.useFakeTimers({ toFake: ['performance'] });
    const controller = new AbortController();
    const abortReason = new Error('the trial ended');
    if (row.abort === 'before') controller.abort(abortReason);
    const { iterable, calls } = scriptedSource(row, () => controller.abort(abortReason));
    const collected: string[][] = [];
    const collect = (parts: string[]) => {
      collected.push([...parts]);
      if (typeof row.collect === 'object') throw new Error(row.collect.throw);
      return parts.join('');
    };
    const { ctx, metrics } = context(controller.signal);
    const stream = (): AsyncIterable<string> => {
      if (row.streamThrows !== undefined) throw new Error(row.streamThrows);
      return row.returns === undefined ? iterable() : (row.returns as never);
    };

    const outcome = await Promise.resolve(fromStream(stream, collect)('in', ctx)).then(
      (output) => ({ output }),
      (error: unknown) => ({ error }),
    );

    const { expected } = row;
    expect(Object.fromEntries(metrics)).toEqual(expected.metrics);
    expect({ ...calls, collected }).toEqual({
      nextCalls: expected.nextCalls,
      closes: expected.closes,
      collected: expected.collected,
    });
    expectOutcome(expected, outcome, abortReason);
  });
});

describe('fromStream, when the signal aborts as a read or a close settles', () => {
  const reason = new Error('the trial ended');

  /** A source whose answer resolves first, and aborts the signal a few turns later. */
  function lateAbort(controller: AbortController, answer: unknown) {
    return (): AsyncIterable<string> => ({
      [Symbol.asyncIterator]: () => ({
        next: () => {
          const reply = Promise.resolve(answer as IteratorResult<string>);
          void reply.then(() => undefined).then(() => controller.abort(reason));
          return reply;
        },
      }),
    });
  }

  it('records no firstChunkMs and uses no chunk of a read that settled before the abort', async () => {
    const controller = new AbortController();
    const { ctx, metrics } = context(controller.signal);
    const stream = lateAbort(controller, { done: false, value: 'a' });

    await expect(fromStream(stream, (parts) => parts.join(''))('in', ctx)).rejects.toBe(reason);

    expect(metrics).toEqual([]);
  });

  it('reports the abort, not misuse, for an invalid read result that settled before it', async () => {
    const controller = new AbortController();
    const { ctx } = context(controller.signal);
    const stream = lateAbort(controller, undefined);

    await expect(fromStream(stream, (parts) => parts.join(''))('in', ctx)).rejects.toBe(reason);
  });

  it('does not collect when the end of the stream aborts the signal', async () => {
    const controller = new AbortController();
    const collect = vi.fn((parts: string[]) => parts.join(''));
    const iterable = (): AsyncIterable<string> => ({
      [Symbol.asyncIterator]: () => ({
        next: async () => ({
          get done(): true {
            controller.abort(reason);
            return true;
          },
          value: undefined,
        }),
      }),
    });
    const { ctx } = context(controller.signal);

    await expect(fromStream(iterable, collect)('in', ctx)).rejects.toBe(reason);

    expect(collect).not.toHaveBeenCalled();
  });

  it('does not collect when closing the source aborts the signal', async () => {
    const controller = new AbortController();
    const collect = vi.fn((parts: string[]) => parts.join(''));
    const iterable = (): AsyncIterable<string> => ({
      [Symbol.asyncIterator]: () => ({
        next: async () => ({ value: undefined, done: true }),
        return: async () => {
          controller.abort(reason);
          return { value: undefined, done: true };
        },
      }),
    });
    const { ctx } = context(controller.signal);

    await expect(fromStream(iterable, collect)('in', ctx)).rejects.toBe(reason);

    expect(collect).not.toHaveBeenCalled();
  });
});
