import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { printTimes } from '../check.mjs';
import { withTimeout } from '../child-process.mjs';
import { planRefresh, staleReport } from '../refresh.mjs';
import { pnpmEnv, scratchFolders } from './helpers.mjs';

const script = join(import.meta.dirname, '..', 'refresh.mjs');
const scratch = scratchFolders();
const lanes = (phases) => phases.flat();

it('writes in the order that converges: build, templates, judge build, then what reads dist', () => {
  const { phases, skipped } = planRefresh({ built: true });
  expect(skipped).toEqual([]);
  expect(lanes(phases)).toEqual([
    {
      lane: 'refresh',
      steps: [
        'build',
        'generate:templates',
        'build:judge',
        'api:update',
        'generate:init',
        'generate:init-python',
        'generate:cli-fixtures',
        'generate:outcomes',
        'docs:comparison',
        'docs:reports',
        'format',
      ],
    },
  ]);
});

it('checks each kind in a lane of its own, so one stale kind does not hide another', () => {
  const { phases, skipped } = planRefresh({ check: true, built: true });
  expect(skipped).toEqual([]);
  expect(lanes(phases).map(({ steps }) => steps)).toEqual([
    ['generate:templates --check'],
    ['check:api'],
    ['generate:init --check'],
    ['generate:init-python --check'],
    ['generate:cli-fixtures --check'],
    ['docs:comparison --check'],
    ['docs:reports --check'],
    ['format:check'],
  ]);
});

it('skips the checks that read dist when nothing is built, and names them', () => {
  const { phases, skipped } = planRefresh({ check: true, built: false });
  expect(skipped).toEqual([
    'generate:templates --check',
    'check:api',
    'generate:init --check',
    'generate:cli-fixtures --check',
    'docs:reports --check',
  ]);
  expect(lanes(phases).map(({ steps }) => steps[0])).toEqual([
    'generate:init-python --check',
    'docs:comparison --check',
    'format:check',
  ]);
});

it('names each stale kind with the command that writes it', () => {
  const report = staleReport(['check:api', 'generate:templates --check', 'format:check']);
  expect(report).toMatch(/^Stale: judge templates, .*\. Fix: pnpm generate:templates$/m);
  expect(report).toMatch(/^Stale: api\/ snapshots\. Fix: pnpm api:update$/m);
  expect(report).toMatch(
    /^Stale: formatting\. Fix: pnpm format \(it fixes formatting only; fix a lint finding by hand\)$/m,
  );
  expect(report).not.toMatch(/init goldens/);
  expect(report).toMatch(/pnpm refresh/);
});

const fakePnpm = `
const steps = process.argv.slice(3).join(' ');
console.log('start ' + steps);
if (process.env.FAIL_STEPS.split(',').includes(steps)) {
  console.log('stale: file-of-' + steps);
  process.exitCode = 42;
}
`;

const distFolders = ['packages/cli/dist/esm', 'packages/judge/dist/esm'];

/** `built` gives the scratch folder the dist folders that `refresh` looks for. */
async function run(args, fail, { built = true } = {}) {
  const cwd = scratch('trialkit-refresh-');
  if (built) for (const folder of distFolders) mkdirSync(join(cwd, folder), { recursive: true });
  const pnpm = join(cwd, 'fake-pnpm.mjs');
  writeFileSync(pnpm, fakePnpm);
  const child = spawn(
    process.execPath,
    [script, ...args],
    withTimeout({
      stdio: ['ignore', 'pipe', 'pipe'],
      cwd,
      env: pnpmEnv(pnpm, { FAIL_STEPS: fail.join(','), REFRESH_ROOT: cwd }),
    }),
  );
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (text) => (stdout += text));
  child.stderr.setEncoding('utf8').on('data', (text) => (stderr += text));
  const [status] = await once(child, 'close');
  return { status, stdout, stderr };
}

const started = (output) => [...output.matchAll(/^start (.+)$/gm)].map((match) => match[1]);

it('exits 1 in check mode, runs every check and names each stale kind with its fix', async () => {
  const { status, stdout, stderr } = await run(
    ['--check'],
    ['docs:comparison --check', 'format:check'],
  );
  expect(status, `${stdout}\n${stderr}`).toBe(1);
  expect(started(stdout).sort()).toEqual(
    planRefresh({ check: true, built: true })
      .phases.flat()
      .map(({ steps }) => steps[0])
      .sort(),
  );
  expect(stdout).toContain('stale: file-of-docs:comparison --check');
  expect(stderr).toMatch(/^Stale: README comparison block\. Fix: pnpm docs:comparison$/m);
  expect(stderr).toMatch(
    /^Stale: formatting\. Fix: pnpm format \(it fixes formatting only; fix a lint finding by hand\)$/m,
  );
});

it('skips the checks that read dist in a folder that has none, and says so', async () => {
  const { status, stdout, stderr } = await run(['--check'], [], { built: false });
  expect(status, `${stdout}\n${stderr}`).toBe(0);
  expect(started(stdout).sort()).toEqual(
    planRefresh({ check: true, built: false })
      .phases.flat()
      .map(({ steps }) => steps[0])
      .sort(),
  );
  expect(stdout).toMatch(/^Skip check:api: dist is not built\.$/m);
});

it('passes in check mode when every check passes', async () => {
  const { status, stdout, stderr } = await run(['--check'], []);
  expect(status, `${stdout}\n${stderr}`).toBe(0);
  expect(stderr).toBe('');
});

it('writes in order and stops at the first failing step', async () => {
  const { status, stdout, stderr } = await run([], ['generate:templates']);
  expect(status, `${stdout}\n${stderr}`).toBe(1);
  expect(started(stdout)).toEqual(['build', 'generate:templates']);
  expect(stderr).toMatch(/Refresh failed/);
});

it('rejects an unknown argument', async () => {
  const { status, stderr } = await run(['--fix'], []);
  expect(status).toBe(1);
  expect(stderr).toMatch(/Usage: pnpm refresh or pnpm refresh --check/);
});

it('checks formatting with the tools and files of the format step, without writing', () => {
  const { scripts } = JSON.parse(
    readFileSync(join(import.meta.dirname, '..', '..', 'package.json'), 'utf8'),
  );
  // `uv run --no-sync` keeps a check from changing the Python environment.
  const check = scripts.format
    .replace(' --write', '')
    .replace(' --fix', '')
    .replace(/ruff format$/, 'ruff format --check')
    .replaceAll('uv run', 'uv run --no-sync');
  expect(scripts['format:check']).toBe(check);
});

it('sizes the timing columns from the longest step and lane', () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  const results = [
    { step: 'generate:cli-fixtures --check', lane: 'api', seconds: '1.2', ok: true },
    { step: 'check:api', lane: 'init-python', seconds: '10.0', ok: false },
  ];
  try {
    printTimes(results, '10.0');
    const [header, ...rows] = log.mock.calls.map(([text]) => text.trim());
    for (const [index, { lane, seconds }] of results.entries()) {
      expect(rows[index].indexOf(lane)).toBe(header.indexOf('Lane'));
      expect(rows[index].indexOf(seconds) + seconds.length).toBe(header.indexOf('Seconds') + 7);
    }
  } finally {
    log.mockRestore();
  }
});
