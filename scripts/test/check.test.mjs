import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { planCheck } from '../check.mjs';
import { withTimeout } from '../child-process.mjs';
import { scratchFolders, scratchGit, writeFiles } from './helpers.mjs';

const script = join(import.meta.dirname, '..', 'check.mjs');
const scratch = scratchFolders();
const setup = ['lint', 'typecheck', 'build', 'check:api', 'sync:python'];
const laneB = ['test:replay-sdks', 'verify:packages', 'smoke', 'parity', 'test:contract'];
const finish = ['check:docs', 'check:changed'];

function repository(dir) {
  const { git } = scratchGit(dir);
  git('init', '--quiet');
  git(
    '-c',
    'user.name=Tester',
    '-c',
    'user.email=test@example.invalid',
    'commit',
    '--allow-empty',
    '-m',
    'base',
  );
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  return git;
}

it('runs the full gate in three phases even when there is nothing to merge', () => {
  const cwd = scratch('trialkit-check-');
  repository(cwd);
  expect(planCheck({ cwd })).toEqual({
    phases: [
      [{ lane: 'setup', steps: setup }],
      [
        { lane: 'A', steps: ['test'] },
        { lane: 'B', steps: laneB },
      ],
      [{ lane: 'finish', steps: finish }],
    ],
    skipped: [],
  });
});

it.each([
  ['packages/core/test/run.test.ts', false],
  ['python/demo/tests/test_sample.py', false],
  ['docs/guide.md', false],
  ['examples/minimal/test/replay.test.ts', false],
  ['packages/core/src/index.ts', true],
  ['python/core/pyproject.toml', true],
  ['spec/fixtures/cases.json', true],
  ['fixtures/jest/package.json', true],
  ['scripts/test/check.test.mjs', true],
  ['examples/minimal/package.json', true],
  ['.github/workflows/check.yml', true],
  ['api/core/index.d.ts', true],
  ['package.json', true],
  ['README.md', true],
])('decides the merge gate for %s', (path, release) => {
  const cwd = scratch('trialkit-check-');
  const git = repository(cwd);
  writeFiles(cwd, { [path]: 'added\n' });
  git('add', '--', path);
  const { phases, skipped } = planCheck({ merge: true, cwd });
  expect(phases[1][1].steps).toEqual(release ? laneB : ['test:replay-sdks', 'smoke', 'parity']);
  expect(skipped).toEqual(release ? [] : ['verify:packages', 'test:contract']);
});

it('includes unstaged changes and skips only when the diff is readable', () => {
  const cwd = scratch('trialkit-check-');
  const git = repository(cwd);
  const merge = () => planCheck({ merge: true, cwd });
  expect(merge().skipped).toEqual(['verify:packages', 'test:contract']);
  git('update-ref', '-d', 'refs/remotes/origin/main');
  expect(merge().phases[1][1].steps).toEqual(laneB);
  expect(merge().skipped).toEqual([]);

  writeFiles(cwd, { 'packages/core/src/index.ts': 'source\n' });
  git('add', 'packages/core/src/index.ts');
  git('-c', 'user.name=Tester', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'source');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD^');
  expect(merge().skipped).toEqual([]);
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  writeFiles(cwd, { 'packages/core/src/index.ts': 'changed\n' });
  expect(merge().skipped).toEqual([]);
});

const fakePnpm = `
import { existsSync, watch, writeFileSync } from 'node:fs';

const waitFor = (file) => new Promise((resolve) => {
  const check = () => {
    if (!existsSync(file)) return;
    watcher.close();
    clearTimeout(guard);
    resolve();
  };
  const guard = setTimeout(() => {
    console.error('Handshake did not reach ' + file);
    process.exit(99);
  }, 15_000);
  const watcher = watch('.', check);
  check();
});

const command = process.argv.at(-1);
if (command === 'test') throw Error('The gate must use the prepared test script');
const step = command === 'test:prepared' ? 'test' : command;
console.log('start ' + step);
if (step === 'test') {
  writeFileSync('a-started', '');
  await waitFor('b-started');
  writeFileSync('a-continued', '');
  if (process.env.FAIL_STEPS === 'verify:packages') await waitFor('b-failed');
} else if (step === 'test:replay-sdks') {
  await waitFor('a-started');
  console.error('both lanes started');
  writeFileSync('b-started', '');
  await waitFor('a-continued');
}
console.log('end ' + step);
if (process.env.FAIL_STEPS.split(',').includes(step)) process.exitCode = 42;
`;

async function runGate(fail, { merge = false, native = false } = {}) {
  const cwd = scratch('trialkit-check-run-');
  if (merge) repository(cwd);
  const dir = merge ? '.git' : '.';
  writeFiles(cwd, { [join(dir, 'fake-pnpm.mjs')]: fakePnpm });
  // When Node stands in for a native pnpm, `run` is its script argument.
  if (native) writeFiles(cwd, { run: 'import("./fake-pnpm.mjs");\n' });
  // Keep the fake pnpm script out of the merge diff.
  const child = spawn(
    process.execPath,
    [script, ...(merge ? ['--merge'] : [])],
    withTimeout({
      stdio: ['ignore', 'pipe', 'pipe'],
      killSignal: 'SIGKILL',
      cwd,
      env: {
        ...Object.fromEntries(
          Object.entries(process.env).filter(([key]) => key.toLowerCase() !== 'npm_execpath'),
        ),
        npm_execpath: native ? process.execPath : join(cwd, dir, 'fake-pnpm.mjs'),
        FAIL_STEPS: fail.join(','),
      },
    }),
  );
  let stdout = '';
  let stderr = '';
  let releaseA = fail.length === 1 && fail[0] === 'verify:packages';
  child.stdout.setEncoding('utf8').on('data', (text) => {
    stdout += text;
    if (releaseA && /^== verify:packages \(B\) [\d.]+ s FAILED$/m.test(stdout)) {
      releaseA = false;
      writeFileSync(join(cwd, 'b-failed'), '');
    }
  });
  child.stderr.setEncoding('utf8').on('data', (text) => {
    stderr += text;
  });
  const [status] = await once(child, 'close');
  return { status, stdout, stderr };
}

const startedSteps = (output) => [...output.matchAll(/^start (.+)$/gm)].map((match) => match[1]);

it.each(['JavaScript', 'native'])(
  'overlaps the middle lanes and prints whole output blocks with %s pnpm',
  async (launcher) => {
    const { status, stdout, stderr } = await runGate([], { native: launcher === 'native' });
    expect(status, `${stdout}\n${stderr}`).toBe(0);
    const steps = startedSteps(stdout);
    expect(steps.slice(0, setup.length)).toEqual(setup);
    expect(steps.slice(setup.length, -finish.length).filter((name) => name !== 'test')).toEqual(
      laneB,
    );
    expect(steps.slice(-2)).toEqual(finish);
    expect(stdout).toMatch(/== test \(A\) [\d.]+ s ok\r?\nstart test\r?\nend test/);
    const replayBlock = stdout
      .split(/^== /m)
      .find((block) => block.startsWith('test:replay-sdks '));
    expect(replayBlock).toMatch(/^test:replay-sdks \(B\) [\d.]+ s ok\r?\n/);
    expect(replayBlock.trim().split(/\r?\n/).slice(1).sort()).toEqual([
      'both lanes started',
      'end test:replay-sdks',
      'start test:replay-sdks',
    ]);
    expect(stdout.indexOf('end test:contract')).toBeLessThan(stdout.indexOf('start check:docs'));
    expect(stdout.indexOf('end test\n')).toBeLessThan(stdout.indexOf('start check:docs'));
    expect(stdout).toMatch(/Step +Lane +Seconds +Status/);
  },
);

it('prints both merge skips with their reason and does not run the skipped steps', async () => {
  const { status, stdout, stderr } = await runGate([], { merge: true });
  expect(status, `${stdout}\n${stderr}`).toBe(0);
  expect(stdout).toMatch(/^Skip verify:packages: no release inputs changed since origin\/main\.$/m);
  expect(stdout).toMatch(/^Skip test:contract: no release inputs changed since origin\/main\.$/m);
  expect(startedSteps(stdout)).not.toContain('verify:packages');
  expect(startedSteps(stdout)).not.toContain('test:contract');
});

it.each([
  [['test'], 'test:contract'],
  [['test', 'verify:packages'], 'verify:packages'],
])('reports failures %j without interrupting the other lane', async (fail, lastB) => {
  const { status, stdout, stderr } = await runGate(fail);
  expect(status, `${stdout}\n${stderr}`).toBe(1);
  expect(
    startedSteps(stdout)
      .slice(setup.length)
      .filter((name) => name !== 'test'),
  ).toEqual(laneB.slice(0, laneB.indexOf(lastB) + 1));
  expect(stdout).toContain(`end ${lastB}`);
  for (const step of fail) {
    expect(stdout).toMatch(new RegExp(`^== ${step} \\(\\w+\\) [\\d.]+ s FAILED$`, 'm'));
  }
});

it('lets lane A finish after lane B fails, and does not start the finish phase', async () => {
  const { status, stdout, stderr } = await runGate(['verify:packages']);
  expect(status, `${stdout}\n${stderr}`).toBe(1);
  const bFailure = stdout.match(/^== verify:packages \(B\) [\d.]+ s FAILED$/m);
  const aSuccess = stdout.match(/^== test \(A\) [\d.]+ s ok$/m);
  expect(bFailure).not.toBeNull();
  expect(aSuccess?.index).toBeGreaterThan(bFailure?.index);
  expect(stdout).toContain('end test\n');
  expect(startedSteps(stdout)).not.toContain('smoke');
  expect(startedSteps(stdout)).not.toContain('check:docs');
});

it('does not start either lane when setup fails', async () => {
  const { status, stdout } = await runGate(['typecheck']);
  expect(status).toBe(1);
  expect(startedSteps(stdout)).toEqual(['lint', 'typecheck']);
});
