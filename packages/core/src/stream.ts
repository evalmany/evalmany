import { checkTrialDispatch } from './deadline.js';
import { misuseError } from './errors.js';
import { describeValue } from './text.js';
import { untilAborted } from './trial.js';
import type { Task, TrialContext } from './types.js';

/**
 * Makes a task from a streaming function: an SDK stream, a parsed server-sent-event stream, or
 * an event emitter wrapped as an async iterable. It reads every chunk, records the time to the
 * first chunk as the trial metric `firstChunkMs`, and stops reading when the trial's signal aborts,
 * also while the source waits for its next chunk.
 */
export function fromStream<I, C, O>(
  stream: (input: I, ctx: TrialContext) => AsyncIterable<C>,
  collect: (chunks: C[]) => O,
): Task<I, O> {
  if (typeof stream !== 'function')
    throw new TypeError(`fromStream: stream must be a function, got ${describeValue(stream)}`);
  if (typeof collect !== 'function')
    throw new TypeError(`fromStream: collect must be a function, got ${describeValue(collect)}`);
  return async (input, ctx) => {
    const started = performance.now();
    const chunks: C[] = [];
    // App listeners can stop propagation on the public signal, not on this private view.
    const view = AbortSignal.any([ctx.signal]);
    const source = iteratorOf(stream(input, ctx));
    try {
      for (;;) {
        checkTrialDispatch(ctx);
        // A `for await` loop cannot leave while the source is stuck in next(); this race can.
        const step = await untilAborted(source.next(), view);
        // The read can settle first, and the abort or the deadline land before this task resumes.
        checkTrialDispatch(ctx);
        if ((typeof step !== 'object' && typeof step !== 'function') || step === null) {
          throw misuseError(
            `fromStream: stream next() must return an object, got ${describeValue(step)}`,
          );
        }
        if (step.done) break;
        if (chunks.length === 0) ctx.metric('firstChunkMs', performance.now() - started);
        chunks.push(step.value);
      }
    } finally {
      close(source);
    }
    // The end of the stream, or the close of the source, can have ended the trial.
    checkTrialDispatch(ctx);
    return collect(chunks);
  };
}

/** Refuses a stream result that does not implement the async iterator protocol. */
function iteratorOf<C>(iterable: AsyncIterable<C>): AsyncIterator<C> {
  if (iterable == null || typeof iterable[Symbol.asyncIterator] !== 'function') {
    throw misuseError(
      `fromStream: stream must return an async iterable, got ${describeValue(iterable)}`,
    );
  }
  const source = iterable[Symbol.asyncIterator]();
  if (source == null || typeof source.next !== 'function') {
    throw misuseError(
      `fromStream: stream must return an async iterator, got ${describeValue(source)}`,
    );
  }
  return source;
}

/**
 * Tells the source to stop, on every exit, so that it can close its connection. It does not wait
 * for the answer: a source that is stuck may never give one.
 */
function close(source: AsyncIterator<unknown>): void {
  try {
    Promise.resolve(source.return?.()).catch(() => {
      // A source that fails while it closes has nothing more to tell the trial.
    });
  } catch {
    // The same, when return() throws at once.
  }
}
