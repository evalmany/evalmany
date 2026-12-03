import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { withDefaults } from '../src/index.js';

it.each(['test form', 'definition form'])(
  'records the inherited and overridden policy fields and identity in the %s',
  (form) => {
    const script = `
      import { startVitest } from 'vitest/node';
      const fixture = 'packages/vitest/test/fixtures/defaults.fixture.ts';
      const ctx = await startVitest([fixture], {
        include: [fixture], run: true, maxWorkers: 1, testNamePattern: process.argv[1],
      });
      await ctx.close();
    `;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script, form], {
      cwd: fileURLToPath(new URL('../../../', import.meta.url)),
      encoding: 'utf8',
      timeout: 10_000,
    });
    expect(result.error).toBeUndefined();
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain('2 passed');
  },
);

it('validates defaults at binding and the combined policy at declaration', () => {
  expect(() => withDefaults({ trials: 0 })).toThrow('trials must be an integer >= 1, got 0');
  expect(() => withDefaults({ trals: 3 } as never)).toThrow('"trals" is not an option');
  expect(() =>
    withDefaults({ trials: null, verdict: null, earlyStop: null, errorRetries: null }),
  ).not.toThrow();
  const strict = withDefaults({ trials: 3, verdict: { atLeast: 2 } });
  expect(() =>
    strict.describeEval('invalid', { task: (text: string) => text, trials: 1 }, () => {}),
  ).toThrow('verdict needs 2 passes, but there are 1 trials');
});
