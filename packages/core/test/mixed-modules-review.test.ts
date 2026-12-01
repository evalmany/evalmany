import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

it.each(['atLeast', 'notWorseThan'])('refuses mixed-format fixed-trial %s checks', (builder) => {
  const script = `
    import * as esm from '@trialkit/core';
    import { createRequire } from 'node:module';
    const cjs = createRequire(import.meta.url)('@trialkit/core');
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
