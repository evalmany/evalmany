import { spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, it } from 'vitest';
import { withTimeout } from '../child-process.mjs';
import { scratchFolders, writeFiles } from './helpers.mjs';

const root = join(import.meta.dirname, '..', '..');
const minimal = join(root, 'examples/minimal');
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const scratch = scratchFolders();
const paidEnv = {
  TRIALKIT_RECORD: '1',
  TRIALKIT_LIVE: '1',
  TRIALKIT_OTHER_MODE: '1',
  tRiAlKiT_future: '1',
  ANTHROPIC_API_KEY: 'dummy',
  oPeNrOuTeR_aPi_KeY: 'dummy',
  EXAMPLE_TOKEN: 'dummy',
  EXAMPLE_SECRET: 'dummy',
  AUTH_TOKEN: 'dummy',
  EXAMPLEAPI_KEY: 'dummy',
};

function launcherFor(script) {
  const match = /^node (scripts\/run-offline\.mjs) "[^"]+"$/.exec(manifest.scripts[script]);
  if (!match)
    throw new Error(`Root ${script} must run its entire pipeline through run-offline.mjs`);
  return join(root, match[1]);
}

function launch(launcher, command, cwd, env, args = []) {
  const result = spawnSync(
    process.execPath,
    [launcher, command, ...args],
    withTimeout({ cwd, env, encoding: 'utf8', killSignal: 'SIGKILL' }),
  );
  if (result.error) throw result.error;
  return result;
}

it.each(['check', 'test'])('cleans the %s pipeline before it starts', (script) => {
  const launcher = launcherFor(script);
  const dir = scratch('trialkit-gate-env-');
  const keep = 'API_KEY_HELP';
  writeFiles(dir, {
    'probe.cjs': [
      `const names = ${JSON.stringify([...Object.keys(paidEnv), keep])};`,
      'const present = names.filter((name) => process.env[name] !== undefined);',
      'console.log(JSON.stringify(present));',
      'process.exitCode = Number(process.argv[2]);',
    ].join('\n'),
  });
  const probe = `"${process.execPath}" probe.cjs`;
  const result = launch(launcher, `${probe} 0 && ${probe} 7 && ${probe} 0`, dir, {
    ...process.env,
    ...paidEnv,
    [keep]: 'keep',
  });
  expect(result.status, result.stderr).toBe(7);
  expect(result.stdout.trim().split(/\r?\n/).map(JSON.parse)).toEqual([[keep], [keep]]);
});

it('forwards extra arguments verbatim to the last command in the pipeline', () => {
  const dir = scratch('trialkit-gate-args-');
  writeFiles(dir, { 'probe.cjs': 'console.log(JSON.stringify(process.argv.slice(2)));\n' });
  const probe = `"${process.execPath}" probe.cjs`;
  const args = ['--', 'file with spaces.py', '', `a"b'c`, 'a&b|c', '%PATH%!PATH!', 'a\\'];
  const result = launch(launcherFor('test'), `${probe} first && ${probe}`, dir, process.env, args);
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout.trim().split(/\r?\n/).map(JSON.parse)).toEqual([['first'], args]);
});

function copyMinimal(dir) {
  const copy = join(dir, 'minimal');
  mkdirSync(copy, { recursive: true });
  for (const path of [
    'cassette.json',
    'classify.eval.test.ts',
    'openrouter.ts',
    'package.json',
    'src',
    'vitest.config.ts',
  ]) {
    cpSync(join(minimal, path), join(copy, path), { recursive: true });
  }
  const { dependencies, devDependencies } = JSON.parse(
    readFileSync(join(copy, 'package.json'), 'utf8'),
  );
  for (const name of Object.keys({ ...dependencies, ...devDependencies })) {
    const link = join(copy, 'node_modules', name);
    mkdirSync(dirname(link), { recursive: true });
    symlinkSync(realpathSync.native(join(minimal, 'node_modules', name)), link, 'junction');
  }
  return copy;
}

it('replays the minimal example despite live and record settings in the parent', () => {
  const launcher = launcherFor('test');
  const vitest = join(minimal, 'node_modules/vitest/vitest.mjs');
  const command = `"${process.execPath}" "${vitest}" run --maxWorkers=1`;
  const dir = scratch('trialkit-gate-replay-');
  const example = copyMinimal(dir);
  const fetchLog = join(dir, 'fetch.log');
  writeFiles(dir, {
    'block-fetch.mjs': [
      "import { appendFileSync } from 'node:fs';",
      'globalThis.fetch = async () => {',
      `  appendFileSync(${JSON.stringify(fetchLog)}, 'fetch\\n');`,
      "  throw new Error('outbound fetch blocked');",
      '};',
    ].join('\n'),
  });
  const cassette = join(example, 'cassette.json');
  const before = readFileSync(cassette);
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => !/^(VITEST|NODE_OPTIONS$|NODE_CHANNEL_FD$)/i.test(key),
    ),
  );
  const result = launch(launcher, command, example, {
    ...env,
    TRIALKIT_LIVE: '1',
    TRIALKIT_RECORD: '1',
    OPENROUTER_API_KEY: 'dummy-not-a-key',
    NODE_OPTIONS: `--import ${pathToFileURL(join(dir, 'block-fetch.mjs')).href}`,
  });
  const detail = `${result.stdout}\n${result.stderr}`;
  expect(result.status, detail).toBe(0);
  expect(existsSync(fetchLog), detail).toBe(false);
  expect(readFileSync(cassette).equals(before), detail).toBe(true);
  const results = join(example, 'eval-results');
  const files = readdirSync(results).filter((name) => name.endsWith('.jsonl'));
  expect(files, detail).toHaveLength(1);
  const events = readFileSync(join(results, files[0]), 'utf8').trim().split(/\r?\n/);
  expect(JSON.parse(events[0])).toMatchObject({
    type: 'RunStarted',
    labels: { model: expect.stringMatching(/^replay:/) },
  });
  expect(JSON.parse(events.at(-1))).toMatchObject({ type: 'RunCompleted', summary: { ok: true } });
});
