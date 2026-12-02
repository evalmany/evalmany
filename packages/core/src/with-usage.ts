import { CHECK_DISPATCH } from './deadline.js';
import { describeValue } from './text.js';
import type { Task, TrialContext, UsageInput } from './types.js';
import { plainResult, requirePlainFunction } from './validate.js';

/** Adds usage selected from a plain task's output without changing that output. */
export function withUsage<I, O>(
  task: Task<I, O>,
  usage: (output: Awaited<O>) => UsageInput,
): Task<I, Awaited<O>> {
  if (typeof task !== 'function')
    throw new TypeError(`withUsage: task must be a function, got ${describeValue(task)}`);
  const fix = 'return a plain UsageInput; await asynchronous work in the task';
  requirePlainFunction('withUsage: usage', usage, fix);
  return async (input, ctx): Promise<Awaited<O>> => {
    const check = (ctx as TrialContext & { [CHECK_DISPATCH]?: () => void })[CHECK_DISPATCH];
    check?.();
    const output: Awaited<O> = await task(input, ctx);
    check?.();
    const selected = usage(output);
    plainResult('withUsage: usage(output)', selected, fix);
    ctx.addUsage(selected);
    return output;
  };
}
