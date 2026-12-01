import { expect, it, vi } from 'vitest';
import { runEval } from '../src/index.js';

it.each(['signal', 'deadline'])(
  'starts no scorer after a previous scorer cuts the %s',
  async (cause) => {
    const controller = new AbortController();
    let now = 0;
    let calls = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
    try {
      const result = await runEval(
        {
          name: 'dispatch',
          dataset: { cases: [{ id: 'a', input: 'a' }] },
          task: () => 'ok',
          scorers: [
            {
              name: 'first',
              version: '1',
              score: () => {
                if (cause === 'signal') controller.abort(new Error('caller cut'));
                else now = 51;
                return { value: 1, pass: true };
              },
            },
            {
              name: 'second',
              version: '1',
              score: () => {
                calls++;
                return { value: 1, pass: true };
              },
            },
          ],
        },
        { signal: controller.signal, runTimeoutMs: 50 },
      );
      expect(calls).toBe(0);
      expect(result.summary.stoppedBy).toBe(cause === 'signal' ? 'signal' : 'runTimeout');
    } finally {
      clock.mockRestore();
    }
  },
);
