import {
  chmodSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { stringify } from 'yaml';
import { formatChildFailure } from '../child-process.mjs';
import { checkInitEvents, initializeConsumer, runGeneratedReplay } from '../install-test.mjs';
import { scratchFolders, scratchGit, writeFiles } from './helpers.mjs';

const root = join(import.meta.dirname, '..', '..');
const scratch = scratchFolders();

it.each([false, true])('keeps the runner failure even if the receipt is present: %s', (receipt) => {
  const dir = scratch('trialkit-replay-failure-');
  const cli = join(root, 'packages/cli/dist/esm/bin.js');
  const notes = receipt ? 'echo "exit_code=23" >> "$GITHUB_OUTPUT"\n' : '';
  const step = { id: 'head_replay', run: `cat runner.log >&2\n${notes}exit 23\n` };
  writeFiles(dir, {
    'runner.log': 'runner setup failed\n',
    '.github/workflows/trialkit.yml': stringify({
      jobs: { compare: { steps: [step] } },
    }),
  });
  let error;
  try {
    runGeneratedReplay(dir, cli, 'vitest');
  } catch (failure) {
    error = failure;
  }
  const diagnostic = formatChildFailure(error);
  expect(diagnostic).toMatch(/^bash[\s\S]*exited with 23\nrunner setup failed\n/);
  expect(diagnostic).toContain(receipt ? 'Runner failure' : 'matching exit_code');
});

it('keeps init in the scratch app and requires a fresh native pnpm report', () => {
  const repo = realpathSync.native(scratch('trialkit-init-replay-'));
  const dir = join(repo, 'app');
  const { git } = scratchGit(repo);
  git('init', '--quiet', '--template=');
  const status = () =>
    git('status', '--porcelain=v1', '--untracked-files=all', '--', '.', ':(exclude)app');
  const before = status();
  const cli = join(root, 'packages/cli/dist/esm/bin.js');
  const adapter = join(root, 'packages/vitest');
  const vitest = realpathSync.native(join(adapter, 'node_modules/vitest'));
  const bin = join(vitest, 'vitest.mjs');
  writeFiles(dir, {
    'package.json': '{"type":"module","devDependencies":{"vitest":"5.0.5"}}',
    'node_modules/.bin/vitest.cmd': `@"${process.execPath}" "${bin}" %*\r\n`,
    'node_modules/.bin/vitest': `#!/bin/sh\nexec "${process.execPath.replaceAll('\\', '/')}" "${bin.replaceAll('\\', '/')}" "$@"\n`,
  });
  chmodSync(join(dir, 'node_modules/.bin/vitest'), 0o755);
  mkdirSync(join(dir, 'node_modules/@trialkit'));
  symlinkSync(adapter, join(dir, 'node_modules/@trialkit/vitest'), 'junction');
  symlinkSync(vitest, join(dir, 'node_modules/vitest'), 'junction');
  initializeConsumer(dir, cli, 'vitest', 'pnpm');
  expect(status()).toBe(before);

  const path = join(dir, '.github/workflows/trialkit.yml');
  const workflow = readFileSync(path, 'utf8');
  const replay = () => runGeneratedReplay(dir, cli, 'vitest');
  const results = join(dir, 'eval-results');
  replay();
  expect(checkInitEvents(results, 'vitest')).toEqual(expect.any(String));

  // A report left by another invocation must not substitute for the expected report.
  for (const [needle, replacement, message] of [
    ['pnpm run eval --reporter=json', 'pnpm run eval -- --reporter=json', 'Runner failure'],
    ['head-replay.json', '../head-replay.json', 'Runner failure'],
    ['echo "exit_code=$status" >> "$GITHUB_OUTPUT"', ':', 'matching exit_code'],
    ['echo "exit_code=$status"', 'printf "exit_code=0\\nexit_code=0\\n"', 'matching exit_code'],
    ['echo "exit_code=$status"', 'echo "exit_code=1"', 'matching exit_code'],
  ]) {
    const mutated = workflow.replace(needle, replacement);
    expect(mutated).not.toBe(workflow);
    writeFileSync(path, mutated);
    rmSync(results, { recursive: true, force: true });
    expect(replay).toThrow(message);
    if (needle !== 'pnpm run eval --reporter=json') {
      expect(checkInitEvents(results, 'vitest')).toEqual(expect.any(String));
    }
  }
});
