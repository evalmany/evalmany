import { spawnSync } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';

const adapter = new URL('../src/index.ts', import.meta.url).href;
const core = new URL('../../core/dist/esm/index.js', import.meta.url).href;

async function runFile(
  body: string,
  args: string[] = [],
  inspect?: (dir: string) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), 'trialkit-node-runtime-'));
  try {
    const file = join(dir, 'cases.mjs');
    await writeFile(
      file,
      `import { evalSuite } from ${JSON.stringify(adapter)};
import { defineEval } from ${JSON.stringify(core)};
${body}`,
    );
    const result = spawnSync(process.execPath, ['--test', '--test-reporter=tap', ...args, file], {
      cwd: dir,
      encoding: 'utf8',
      timeout: 10_000,
    });
    await inspect?.(dir);
    return result;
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

it('fails the native set checks test without filters and records its verdict when filtered out', async () => {
  const source = `evalSuite(defineEval({
  name: 'filtered eval',
  dataset: { cases: [{ id: 'ran', input: 'x' }] },
  task: (input) => input,
  scorers: [{ name: 'ok', version: '1', score: () => ({ value: 1, pass: true }) }],
  checks: [{ name: 'quality floor', evaluate: () => ({ value: 0, pass: false }) }],
}));`;

  const filtered = await runFile(source, ['--test-name-pattern=ran$'], async (dir) => {
    const results = join(dir, 'eval-results');
    const files = await readdir(results);
    expect(files).toHaveLength(1);
    const [record] = files;
    if (record === undefined) throw new Error('node:test did not record the filtered run');
    const history = await readFile(join(results, record), 'utf8');
    const lastLine = history.trimEnd().split('\n').at(-1);
    expect(JSON.parse(lastLine ?? '')).toMatchObject({
      type: 'RunCompleted',
      summary: { ok: false, cases: { pass: 1 }, checks: { fail: 1 } },
    });
  });
  expect(filtered.error).toBeUndefined();
  expect(filtered.signal).toBeNull();
  expect(filtered.stdout).toContain('quality floor: fail');

  const selected = await runFile(source);
  expect(selected.error).toBeUndefined();
  expect(selected.signal).toBeNull();
  expect(selected.status, selected.stdout + selected.stderr).toBe(1);
  expect(selected.stdout).toMatch(/not ok \d+ - set checks/);
});

it('withholds a rerun selector that also matches a generated cases suite', async () => {
  const result = await runFile(
    `import { describe } from 'node:test';
import { describeEval } from ${JSON.stringify(adapter)};
const options = { task: () => 0 };
describe('primary', () =>
  describe('group', () =>
    describeEval('child', { ...options, concurrent: true }, (it) => {
      it('unrelated', () => {});
    }),
  ),
);
describeEval('primary group child', options, (it) => it('cases', () => {}));
describe('literal > title', () =>
  describe('group', () =>
    describeEval('leaf', { ...options, concurrent: true }, (it) => {
      it('literal unrelated', () => {});
    }),
  ),
);
describeEval('literal >', options, (it) => it('title group leaf cases', () => {}));
describe(' > primary', () =>
  describe('group', () =>
    describeEval('branch', { ...options, concurrent: true }, (it) => {
      it('trimmed unrelated', () => {});
    }),
  ),
);
describeEval('> primary group', options, (it) => it('branch cases', () => {}));
describeEval('control', { ...options, concurrent: true }, (it) => it('intended', () => {}));`,
    [
      '--test-name-pattern=^(?:primary group child cases|literal > title group leaf cases|> primary group branch cases|control cases intended)$',
    ],
    async (dir) => {
      const results = join(dir, 'eval-results');
      const cases = new Map();
      for (const file of await readdir(results)) {
        for (const line of (await readFile(join(results, file), 'utf8')).trimEnd().split('\n')) {
          const event = JSON.parse(line);
          if (event.type === 'CaseCompleted') cases.set(event.caseId, event);
        }
      }
      expect([...cases.keys()].sort()).toEqual([
        'branch cases',
        'cases',
        'intended',
        'literal unrelated',
        'title group leaf cases',
        'trimmed unrelated',
        'unrelated',
      ]);
      expect(cases.get('cases')).not.toHaveProperty('test');
      expect(cases.get('title group leaf cases')).not.toHaveProperty('test');
      expect(cases.get('branch cases')).not.toHaveProperty('test');
      expect(cases.get('intended').test).toMatchObject({
        runner: 'node-test',
        name: 'intended',
        ancestors: ['control', 'cases'],
      });
    },
  );
  expect(result.status, result.stdout + result.stderr).toBe(0);
});
