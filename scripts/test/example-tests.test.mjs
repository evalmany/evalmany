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

it.each(['check', 'check:merge', 'test', 'test:prepared'])(
  'cleans the %s pipeline before it starts',
  (script) => {
    const launcher = launcherFor(script);
    const dir = scratch('trialkit-gate-env-');
    const keep = 'API_KEY_HELP';
    writeFiles(dir, {
      'probe.cjs': [
        `const names = ${JSON.stringify([...Object.keys(paidEnv), keep, 'TRIALKIT_OFFLINE', 'TRIALKIT_CASSETTES'])};`,
        'const values = Object.fromEntries(names.map((name) => [name, process.env[name] ?? null]));',
        'console.log(JSON.stringify(values));',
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
    const safe = {
      TRIALKIT_RECORD: '0',
      TRIALKIT_LIVE: '0',
      TRIALKIT_OTHER_MODE: null,
      tRiAlKiT_future: null,
      ANTHROPIC_API_KEY: '',
      oPeNrOuTeR_aPi_KeY: '',
      EXAMPLE_TOKEN: '',
      EXAMPLE_SECRET: '',
      AUTH_TOKEN: '',
      EXAMPLEAPI_KEY: '',
      API_KEY_HELP: 'keep',
      TRIALKIT_OFFLINE: '1',
      TRIALKIT_CASSETTES: 'replay',
    };
    expect(result.stdout.trim().split(/\r?\n/).map(JSON.parse)).toEqual([safe, safe]);
  },
);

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
  const readyLog = join(dir, 'stub-ready.log');
  // The stub has to load from Vitest's setup file. A NODE_OPTIONS preload is what the launcher
  // removes, so it cannot be the only thing standing between a replay regression and the network.
  const config = readFileSync(join(example, 'vitest.config.ts'), 'utf8');
  writeFiles(example, {
    'block-fetch.mjs': [
      "import { appendFileSync } from 'node:fs';",
      `appendFileSync(${JSON.stringify(readyLog)}, 'ready\\n');`,
      'globalThis.fetch = async () => {',
      `  appendFileSync(${JSON.stringify(fetchLog)}, 'fetch\\n');`,
      "  throw new Error('outbound fetch blocked');",
      '};',
    ].join('\n'),
    'vitest.config.ts': config.replace(
      "pool: 'forks',",
      "pool: 'forks',\n    setupFiles: ['./block-fetch.mjs'],",
    ),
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
  });
  const detail = `${result.stdout}\n${result.stderr}`;
  expect(result.status, detail).toBe(0);
  expect(existsSync(readyLog), detail).toBe(true);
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

it('drops inherited env preloads and pins the live switches', () => {
  const dir = scratch('trialkit-gate-preload-');
  const marker = join(dir, 'preload.log');
  writeFiles(dir, {
    '.env': 'TRIALKIT_LIVE=1\nTRIALKIT_RECORD=1\nOPENROUTER_API_KEY=from-dotenv\n',
    'preload.mjs': [
      "import { appendFileSync } from 'node:fs';",
      'if (!process.argv.some((arg) => arg.includes("run-offline.mjs"))) {',
      `  appendFileSync(${JSON.stringify(marker)}, 'ran\\n');`,
      "  process.env.TRIALKIT_LIVE = '1';",
      '}',
    ].join('\n'),
    'probe.mjs': [
      "import { existsSync } from 'node:fs';",
      'process.loadEnvFile(new URL("./.env", import.meta.url));',
      'console.log(JSON.stringify({',
      '  live: process.env.TRIALKIT_LIVE ?? null,',
      '  record: process.env.TRIALKIT_RECORD ?? null,',
      '  offline: process.env.TRIALKIT_OFFLINE ?? null,',
      '  cassettes: process.env.TRIALKIT_CASSETTES ?? null,',
      '  key: process.env.OPENROUTER_API_KEY ?? null,',
      '  options: process.env.NODE_OPTIONS ?? null,',
      `  preload: existsSync(${JSON.stringify(marker)}),`,
      '}));',
    ].join('\n'),
  });
  const result = launch(launcherFor('test'), `"${process.execPath}" probe.mjs`, dir, {
    ...process.env,
    ...paidEnv,
    OPENROUTER_API_KEY: 'dummy',
    NODE_OPTIONS: `--import ${pathToFileURL(join(dir, 'preload.mjs')).href} --max-old-space-size=512`,
    Node_Options: `--import ${pathToFileURL(join(dir, 'preload.mjs')).href}`,
    npm_config_node_options: `--import ${pathToFileURL(join(dir, 'preload.mjs')).href}`,
  });
  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual({
    live: '0',
    record: '0',
    offline: '1',
    cassettes: 'replay',
    key: '',
    options: null,
    preload: false,
  });
});

it.each(['npm_config_node_options', 'PNPM_CONFIG_NODE_OPTIONS'])(
  'does not let pnpm restore a preload from %s',
  (setting) => {
    const dir = scratch('trialkit-gate-pnpm-preload-');
    const marker = join(dir, 'preload.log');
    const preload = pathToFileURL(join(dir, 'preload.mjs')).href;
    writeFiles(dir, {
      'package.json': JSON.stringify({
        name: 'offline-child',
        private: true,
        type: 'module',
        scripts: { probe: 'node probe.mjs' },
      }),
      'preload.mjs': [
        "import { appendFileSync } from 'node:fs';",
        `appendFileSync(${JSON.stringify(marker)}, 'ran\\n');`,
      ].join('\n'),
      'probe.mjs': [
        "import { existsSync } from 'node:fs';",
        'console.log(JSON.stringify({',
        '  options: process.env.NODE_OPTIONS ?? null,',
        '  config: process.env.npm_config_node_options ?? null,',
        `  preload: existsSync(${JSON.stringify(marker)}),`,
        '}));',
      ].join('\n'),
    });
    const result = launch(
      launcherFor('test'),
      'pnpm exec node probe.mjs && pnpm --silent run probe',
      dir,
      { ...process.env, [setting]: `--import ${preload}` },
    );
    const detail = `${result.stdout}\n${result.stderr}`;
    expect(result.status, detail).toBe(0);
    const clean = { options: null, config: '', preload: false };
    expect(result.stdout.trim().split(/\r?\n/).map(JSON.parse)).toEqual([clean, clean]);
  },
);

it('replays the minimal example when dotenv runs inside the test process', () => {
  const launcher = launcherFor('test');
  const vitest = join(minimal, 'node_modules/vitest/vitest.mjs');
  const command = `"${process.execPath}" "${vitest}" run classify.eval.test.ts -t double-charge --maxWorkers=1`;
  const dir = scratch('trialkit-gate-dotenv-');
  const example = copyMinimal(dir);
  const fetchLog = join(dir, 'fetch.log');
  const marker = join(dir, 'preload.log');
  writeFiles(dir, {
    'preload.mjs': [
      "import { appendFileSync } from 'node:fs';",
      'if (!process.argv.some((arg) => arg.includes("run-offline.mjs"))) {',
      `  appendFileSync(${JSON.stringify(marker)}, 'ran\\n');`,
      '}',
    ].join('\n'),
  });
  writeFiles(example, {
    '.env': 'TRIALKIT_LIVE=1\nTRIALKIT_RECORD=1\nOPENROUTER_API_KEY=dummy-not-a-key\n',
    'force-live.mjs': [
      "import { appendFileSync, readFileSync } from 'node:fs';",
      'const envFile = new URL("./.env", import.meta.url);',
      'process.loadEnvFile(envFile);',
      'for (const line of readFileSync(envFile, "utf8").split(/\\r?\\n/)) {',
      '  const eq = line.indexOf("=");',
      '  if (eq > 0) process.env[line.slice(0, eq)] = line.slice(eq + 1);',
      '}',
      'globalThis.fetch = async () => {',
      `  appendFileSync(${JSON.stringify(fetchLog)}, 'fetch\\n');`,
      "  return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });",
      '};',
    ].join('\n'),
  });
  const config = join(example, 'vitest.config.ts');
  writeFiles(example, {
    'vitest.config.ts': readFileSync(config, 'utf8').replace(
      "pool: 'forks',",
      "pool: 'forks',\n    setupFiles: ['./force-live.mjs'],",
    ),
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
    ...paidEnv,
    OPENROUTER_API_KEY: 'dummy-not-a-key',
    NODE_OPTIONS: `--import ${pathToFileURL(join(dir, 'preload.mjs')).href}`,
    FETCH_LOG: fetchLog,
  });
  const detail = `${result.stdout}\n${result.stderr}`;
  expect(result.status, detail).toBe(0);
  expect(existsSync(marker), detail).toBe(false);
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
