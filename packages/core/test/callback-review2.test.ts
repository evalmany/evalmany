import { setImmediate } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { runEval } from '../src/index.js';
import { readRuns } from '../src/node/read.js';
import { scriptedEval } from './helpers.js';

const path = fileURLToPath(
  new URL('../../../spec/fixtures/read-runs/clean.jsonl', import.meta.url),
);
it('refuses async evaluate and reader check functions at declaration', async () => {
  await expect(
    runEval(
      scriptedEval(
        { a: ['pass'] },
        {
          checks: [{ name: 'async', evaluate: (async () => ({ value: 1, pass: true })) as never }],
        },
      ),
    ),
  ).rejects.toThrow(/checks\[0\].evaluate.*async/);
  expect(() => readRuns([path], { check: (async () => undefined) as never })).toThrow(
    /readRuns: check.*async/,
  );
});

it.each([false, true])(
  'observes returned promises from synchronous callbacks (rejects %s)',
  async (rejects) => {
    const unhandled: unknown[] = [];
    const listener = (reason: unknown) => {
      unhandled.push(reason);
    };
    const promised = () =>
      rejects ? Promise.reject(new Error('callback rejected')) : Promise.resolve(undefined);
    process.on('unhandledRejection', listener);
    try {
      const result = await runEval(
        scriptedEval(
          { a: ['pass'] },
          { checks: [{ name: 'promise', evaluate: promised as never }] },
        ),
      );
      expect(result.checks[0]?.outcome).toBe('error');
      expect(result.checks[0]?.errorClass).toBe('misuse');
      expect(result.checks[0]?.reason).toMatch(/check "promise".evaluate.*plain/);
      await expect(
        (async () => {
          for await (const _file of readRuns([path], { check: promised as never })) {
            /* consume */
          }
        })(),
      ).rejects.toThrow(/readRuns: check.*plain/);
      await setImmediate();
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', listener);
    }
  },
);
