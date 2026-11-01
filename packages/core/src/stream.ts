import type { Subject, TrialContext } from './types.js';

/**
 * Makes a subject from a streaming function: an SDK stream, a parsed server-sent-event stream, or
 * an event emitter wrapped as an async iterable. It reads every chunk, records the time to the
 * first chunk as the trial metric `firstChunkMs`, and stops reading when the trial's signal aborts.
 */
export function fromStream<I, C, O>(
  stream: (input: I, ctx: TrialContext) => AsyncIterable<C>,
  collect: (chunks: C[]) => O,
): Subject<I, O> {
  return async (input, ctx) => {
    const started = performance.now();
    const chunks: C[] = [];
    // Leaving the loop calls the iterator's return(), so the source can close its connection.
    for await (const chunk of stream(input, ctx)) {
      ctx.signal.throwIfAborted();
      if (chunks.length === 0) ctx.metric('firstChunkMs', performance.now() - started);
      chunks.push(chunk);
    }
    ctx.signal.throwIfAborted();
    return collect(chunks);
  };
}
