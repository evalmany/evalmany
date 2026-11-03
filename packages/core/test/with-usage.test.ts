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
