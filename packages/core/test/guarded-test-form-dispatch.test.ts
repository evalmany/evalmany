import { expect, it, vi } from 'vitest';
import { createTestSuite } from '../src/adapter.js';
import { memoryReporter, readSpec } from './helpers.js';
import { execute } from './test-form-support.js';

const contract = readSpec<{
  runTimeoutMs: number;
  rows: { elapsedMs: number; entries: number; stoppedBy: 'runTimeout' | null }[];
}>('fixtures/test-form-dispatch.json');
it.each(contract.rows.flatMap((row) => ['body', 'scorer'].map((stage) => ({ ...row, stage }))))(
  'checks $stage dispatch at $elapsedMs ms',
  async (row) => {
    let now = 0;
    let entries = 0;
    const reporter = memoryReporter();
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
    try {
      const scorer = {
        get name() {
          now = row.elapsedMs;
          return 'queued scorer';
        },
        version: '1',
        score: () => {
          entries++;
          return { value: 1, pass: true };
        },
      };
      const suite = createTestSuite(
        'dispatch',
        {
          task: (text: string) => text,
          runTimeoutMs: contract.runTimeoutMs,
          reporters: [reporter],
        },
        (evalIt) => {
          evalIt('a', async (ctx) => {
            if (row.stage === 'body') entries++;
            else await ctx.score(scorer, 'ok');
          });
        },
      );
      await execute(suite, 'a', {
        withinTrial: (_matcher, body) => {
          if (row.stage === 'body') now = row.elapsedMs;
          return body();
        },
      });
      if (row.stoppedBy === null) await suite.close();
      else await expect(suite.close()).rejects.toThrow();
      expect(entries).toBe(row.entries);
      const completed = reporter.events.find((event) => event.type === 'RunCompleted');
      expect(
        completed?.type === 'RunCompleted' ? (completed.summary.stoppedBy ?? null) : 'missing',
      ).toBe(row.stoppedBy);
    } finally {
      clock.mockRestore();
    }
  },
);
