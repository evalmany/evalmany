import { setImmediate } from 'node:timers/promises';
import { expect, it } from 'vitest';
import { defineEval, runEval, withUsage } from '../src/index.js';

it('records usage from a plain task output, so the token budget stops later trials', async () => {
  const calls: string[] = [];
  const task = (input: string) => {
    calls.push(input);
    return { text: input, usage: { inputTokens: 4, outputTokens: 1, cost: 0.02 } };
  };
  const definition = defineEval({
    name: 'plain task',
    dataset: {
      cases: [
        { id: 'a', input: 'a' },
        { id: 'b', input: 'b' },
      ],
    },
    task: withUsage(task, (output) => output.usage),
    scorers: [{ name: 'pass', version: '1', score: () => ({ value: 1, pass: true }) }],
  });
  const result = await runEval(definition, { tokenBudget: 5 });
  expect(calls).toEqual(['a']);
  expect(result.summary.usage).toMatchObject({ inputTokens: 4, outputTokens: 1, cost: 0.02 });
  expect(result.summary.stoppedBy).toBe('tokenBudget');
});

it('rejects an async usage picker at construction', () => {
  expect(() => withUsage(() => 'ok', (async () => ({ inputTokens: 5 })) as never)).toThrow(
    /withUsage: usage.*async/,
  );
});

it.each([false, true])('refuses a promise from a usage picker (rejects %s)', async (rejects) => {
  const unhandled: unknown[] = [];
  const listener = (reason: unknown) => {
    unhandled.push(reason);
  };
  process.on('unhandledRejection', listener);
  try {
    const result = await runEval({
      name: 'promise usage',
      dataset: { cases: [{ id: 'a', input: 'a' }] },
      task: withUsage(() => 'ok', (() =>
        rejects
          ? Promise.reject(new Error('usage lookup failed'))
          : Promise.resolve({ inputTokens: 5 })) as never),
      scorers: [{ name: 'pass', version: '1', score: () => ({ value: 1, pass: true }) }],
    });
    await setImmediate();
    expect(result.cases[0]?.outcome).toBe('error');
    expect(result.cases[0]?.trials[0]?.errorClass).toBe('misuse');
    expect(result.cases[0]?.trials[0]?.error?.message).toMatch(/withUsage: usage.*UsageInput/);
    expect(result.summary.ok).toBe(false);
    expect(unhandled).toEqual([]);
  } finally {
    process.off('unhandledRejection', listener);
  }
});
