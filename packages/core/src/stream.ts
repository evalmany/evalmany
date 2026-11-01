import { untilAborted } from './trial.js';
import type { Subject, TrialContext } from './types.js';

/**
 * Makes a subject from a streaming function: an SDK stream, a parsed server-sent-event stream, or
 * an event emitter wrapped as an async iterable. It reads every chunk, records the time to the
 * first chunk as the trial metric `firstChunkMs`, and stops reading when the trial's signal aborts,
 * also while the source waits for its next chunk.
 */
export function fromStream<I, C, O>(
  stream: (input: I, ctx: TrialContext) => AsyncIterable<C>,
  collect: (chunks: C[]) => O,
): Subject<I, O> {
  return async (input, ctx) => {
    const started = performance.now();
    const chunks: C[] = [];
    const source = stream(input, ctx)[Symbol.asyncIterator]();
    try {
      for (;;) {
        ctx.signal.throwIfAborted();
        // A `for await` loop cannot leave while the source is stuck in next(); this race can.
        const step = await untilAborted(source.next(), ctx.signal);
        if (step.done) break;
        if (chunks.length === 0) ctx.metric('firstChunkMs', performance.now() - started);
        chunks.push(step.value);
      }
    } catch (error) {
      close(source);
      throw error;
    }
    ctx.signal.throwIfAborted();
    return collect(chunks);
  };
}

/**
 * Tells the source to stop, as `for await` does when it leaves early, so that it can close its
 * connection. It does not wait for the answer: a source that is stuck may never give one.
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
