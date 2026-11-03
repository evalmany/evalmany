import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as adapter from '../src/adapter.js';
import type { SetCheck } from '../src/index.js';
import { scriptedEval } from './helpers.js';

let suites: typeof adapter;
beforeEach(async () => {
  // Each case declares a suite in an isolated process registration scope.
  vi.resetModules();
  suites = await import('../src/adapter.js');
});

const forms = ['definition', 'test'] as const;
const outcomes = ['fail', 'error'] as const;
describe('checks whose runner test was filtered out', () => {
  it.each(forms.flatMap((form) => outcomes.map((outcome) => ({ form, outcome }))))(
    '$form reports a check that ended in $outcome when the suite closes',
    async ({ form, outcome }) => {
      const check: SetCheck = {
        name: 'quality floor',
        evaluate: () => {
          if (outcome === 'error') throw Object.assign(new Error('unavailable'), { status: 503 });
          return { value: 0, pass: false, reason: 'below threshold' };
        },
      };
      const suite =
        form === 'definition'
          ? suites.createSuite({ ...scriptedEval({ a: ['pass'] }), checks: [check] })
          : suites.createTestSuite(
              'classify',
              { task: async (input: string) => input, checks: [check] },
              (evalIt) => evalIt('a', () => {}),
            );
      expect(await suite.tests[0]?.run()).toMatchObject({ status: 'pass' });
      await expect(suite.close()).rejects.toThrow(`quality floor: ${outcome}`);
    },
  );

  it('does not report a failing check twice when its runner test already reported it', async () => {
    const suite = suites.createSuite({
      ...scriptedEval({ a: ['pass'] }),
      checks: [{ name: 'floor', evaluate: () => ({ value: 0, pass: false }) }],
    });
    await suite.tests[0]?.run();
    expect(await suite.tests[1]?.run()).toMatchObject({ status: 'fail' });
    await expect(suite.close()).resolves.toBeUndefined();
  });
});
