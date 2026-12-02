import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

it('keeps the Undici dispatcher across mixed import and require entry points', () => {
  const script = `
    import assert from 'node:assert/strict';
    import { createRequire } from 'node:module';
    import { recordingFetch as esm } from '@trialkit/replay';
    const { recordingFetch: cjs } = createRequire(import.meta.url)('@trialkit/replay');
    for (const [outer, inner] of [[esm, cjs], [cjs, esm]]) {
      const failure = new Error('request-scoped dispatcher');
      let dispatches = 0;
      const request = new Request('http://127.0.0.1:0/', {
        dispatcher: { dispatch() { dispatches++; throw failure; } },
      });
      const record = outer(inner(fetch, []), []);
      await assert.rejects(record(request), { cause: failure });
      assert.equal(dispatches, 1);
    }
  `;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    encoding: 'utf8',
    timeout: 10_000,
  });
  expect(child.status, `${child.error ?? ''}${child.stderr}`).toBe(0);
});
