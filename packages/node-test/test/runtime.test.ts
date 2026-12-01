import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';

const adapter = new URL('../src/index.ts', import.meta.url).href;
const core = new URL('../../core/dist/esm/index.js', import.meta.url).href;

async function runFile(body: string, args: string[] = []) {
  const dir = await mkdtemp(join(tmpdir(), 'trialkit-node-runtime-'));
  try {
    const file = join(dir, 'cases.mjs');
    await writeFile(
      file,
      `import { evalSuite } from ${JSON.stringify(adapter)};
import { defineEval } from ${JSON.stringify(core)};
${body}`,
    );
    return spawnSync(process.execPath, ['--test', '--test-reporter=tap', ...args, file], {
      cwd: dir,
      encoding: 'utf8',
      timeout: 10_000,
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

it('does not detect mock.timers, which holds the trial deadline until the clock advances', async () => {
  const result = await runFile(`
import assert from 'node:assert/strict';
import { mock } from 'node:test';
const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;
let completed = false;
// This real timer is a hang guard; the trial clock below is intentionally fake.
const guard = realSetTimeout(() => process.exit(2), 5_000);
mock.timers.enable({ apis: ['setTimeout'] });
evalSuite(defineEval({
  name: 'mock timers',
  dataset: { cases: [{ id: 'hangs', input: 'x' }] },
  task: async () => {
    // Wait past the 20 ms deadline on the real clock, then advance the mocked clock.
    realSetTimeout(() => {
      assert.equal(completed, false);
      console.log('TRIAL_DEADLINE_STILL_PENDING');
      mock.timers.tick(20);
    }, 50);
    return new Promise(() => {});
  },
  scorers: [{ name: 'exact', version: '1', score: () => ({ value: 1, pass: true }) }],
}), {
  trialTimeoutMs: 20,
  reporters: [{ onEvent(event) {
    if (event.type === 'TrialCompleted') {
      completed = true;
      console.log('TRIAL_RESULT', event.outcome, event.error?.name);
    }
    if (event.type === 'RunCompleted') {
      mock.timers.reset();
      realClearTimeout(guard);
    }
  } }],
});
`);
  expect(result.error).toBeUndefined();
  expect(result.signal).toBeNull();
  expect(result.status).toBe(1);
  expect(result.stdout).toContain('TRIAL_DEADLINE_STILL_PENDING');
  expect(result.stdout).toContain('TRIAL_RESULT error TimeoutError');
  expect(result.stdout).toContain('trial timed out after 20 ms');
});

it.skipIf(Number(process.versions.node.split('.')[0]) >= 24)(
  'keeps the Node 22 file-level timeout even when the adapter disables test timeouts',
  async () => {
    // A real file deadline must beat core's real trial deadline on Node before 24.
    const result = await runFile(
      `evalSuite(defineEval({
  name: 'file timeout',
  dataset: { cases: [{ id: 'hangs', input: 'x' }] },
  task: async () => new Promise(() => {}),
  scorers: [{ name: 'exact', version: '1', score: () => ({ value: 1, pass: true }) }],
}), { trialTimeoutMs: 1_000, reporters: [] });
`,
      ['--test-timeout=250'],
    );
    expect(result.error).toBeUndefined();
    expect(result.signal).toBeNull();
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("failureType: 'testTimeoutFailure'");
    expect(result.stdout).not.toContain('trial timed out after 1000 ms');
  },
);
