import type { Task, UsageInput } from './types.js';
import { describeValue } from './util.js';

/** Adds usage selected from a plain task's output without changing that output. */
export function withUsage<I, O>(
  task: Task<I, O>,
  usage: (output: Awaited<O>) => UsageInput,
): Task<I, Awaited<O>> {
  if (typeof task !== 'function')
    throw new TypeError(`withUsage: task must be a function, got ${describeValue(task)}`);
  if (typeof usage !== 'function')
    throw new TypeError(`withUsage: usage must be a function, got ${describeValue(usage)}`);
  return async (input, ctx): Promise<Awaited<O>> => {
    const output: Awaited<O> = await task(input, ctx);
    ctx.addUsage(usage(output));
    return output;
  };
}
