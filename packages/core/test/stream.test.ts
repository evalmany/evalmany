import { afterEach, describe, expect, it, vi } from 'vitest';
import { fromStream } from '../src/stream.js';
import type { TrialContext } from '../src/types.js';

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
