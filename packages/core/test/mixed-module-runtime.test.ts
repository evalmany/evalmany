import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

it.each(['atLeast', 'notWorseThan'])('refuses mixed-format fixed-trial %s checks', (builder) => {
  const script = `
    import * as esm from '@evalmany/core';
    import { createRequire } from 'node:module';
    const cjs = createRequire(import.meta.url)('@evalmany/core');
    for (const [runner, checks] of [[esm, cjs], [cjs, esm]]) {
      let starts = 0;
      const rates = checks.rate({name: 'fixed', over: 'trials'});
      const check = ${builder === 'atLeast' ? 'rates.atLeast(1)' : 'rates.notWorseThan({passes: 1, n: 1})'};
      try {
        await runner.runEval({name: 'mixed', dataset: {cases: [{id: 'a', input: 'a'}]},
          trials: 3, verdict: {atLeast: 1}, earlyStop: true,
          task: () => { starts++; return 'ok'; },
          scorers: [{name: 'pass', version: '1', score: () => ({value: 1, pass: true})}], checks: [check]});
        throw new Error('accepted early stop');
      } catch (error) {
        if (!/earlyStop must be false/.test(error.message)) throw error;
      }
      if (starts !== 0) throw new Error('started task');
    }
  `;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    encoding: 'utf8',
  });
  expect(child.stderr).toBe('');
  expect(child.status).toBe(0);
});

it('gates wrapped work across module formats in scorer and test body contexts', () => {
  const script = `
    import assert from 'node:assert/strict';
    import { createRequire } from 'node:module';
    import * as esm from '@evalmany/core';
    import { createSuiteScopes, createTestSuite } from '@evalmany/core/adapter';
    const require = createRequire(import.meta.url);
    const cjs = require('@evalmany/core');
    const cjsAdapter = require('@evalmany/core/adapter');
    const scope = createSuiteScopes()(undefined);
    for (const [runner, suite, other] of [[esm, createTestSuite, cjs], [cjs, cjsAdapter.createTestSuite, esm]]) {
      for (const context of ['scorer', 'body']) {
        let now = 0;
        Object.defineProperty(performance, 'now', { configurable: true, value: () => now });
        let entries = 0;
        const wrapped = other.withUsage(() => { entries++; return 'ok'; }, () => ({ inputTokens: 1 }));
        const work = async (ctx) => {
          await Promise.resolve();
          now = 51;
          await wrapped('input', ctx);
          throw new Error('wrapped work was allowed');
        };
        if (context === 'scorer') {
          const result = await runner.runEval({
            name: 'mixed scorer', dataset: { cases: [{ id: 'a', input: 'input' }] },
            task: () => 'ok', scorers: [{ name: 'late', version: '1', score: ({ctx}) => work(ctx) }],
          }, { trialTimeoutMs: 50 });
          assert.match(result.cases[0].trials[0].error.message, /trial timed out/);
        } else {
          const tests = suite('mixed body', { task: () => 'ok', trialTimeoutMs: 50 }, (it) => it('a', work));
          try {
            const report = await tests.testsFor(scope)[0].run();
            assert.equal(report.status, 'fail');
            assert.match(report.error.message, /trial timed out/);
          } finally {
            await tests.close();
          }
        }
        assert.equal(entries, 0);
      }
    }
  `;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    encoding: 'utf8',
  });
  expect(child.stderr).toBe('');
  expect(child.status).toBe(0);
});
