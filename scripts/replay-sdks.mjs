// Real Python SDKs on fake transports. --sync fills uv's cache; the gate itself is offline.

import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from './child-process.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const GROUPS = ['replay-httpx', 'replay-httpx2-floor', 'replay-httpx2-current'];
const SYNC = 'pnpm sync:replay-sdks';
const METADATA = `import json, pathlib, tomllib
print(json.dumps(tomllib.loads(pathlib.Path('python/replay/pyproject.toml').read_text('utf-8'))['dependency-groups']))`;

/** Missing rows and unpinned SDKs are errors, not a smaller matrix. */
export function sdkRows(groups) {
  return GROUPS.map((group) => {
    const pins = groups[group];
    const names =
      group === 'replay-httpx'
        ? ['httpx', 'openai', 'anthropic']
        : ['httpx2', 'openai', 'anthropic'];
    if (
      !Array.isArray(pins) ||
      pins.length !== names.length ||
      !names.every((name) =>
        pins.some((pin) => new RegExp(`^${name}==\\d+\\.\\d+\\.\\d+$`).test(pin)),
      )
    ) {
      throw new Error(
        `${group}: expected exact transport, openai and anthropic pins in python/replay/pyproject.toml`,
      );
    }
    return { group, pins };
  });
}

/** Strip credentials even when a contributor invokes the gate from a live-call shell. */
export function offlineEnv(env) {
  const clean = { ...env };
  for (const key of [
    'OPENAI_API_KEY',
    'ANTHROPIC_API_KEY',
    'OPENROUTER_API_KEY',
    'DATABRICKS_TOKEN',
    'MLFLOW_TRACKING_TOKEN',
    'TRIALKIT_LIVE',
    'TRIALKIT_RECORD',
    'TYPESAFE_API_KEY',
  ]) {
    delete clean[key];
  }
  return clean;
}

export function runReplaySdks({
  sync = false,
  run = execFile,
  env = process.env,
  log = console.log,
} = {}) {
  const clean = offlineEnv(env);
  const metadata = run('uv', ['run', '--offline', '--no-sync', 'python', '-c', METADATA], {
    cwd: root,
    env: clean,
    encoding: 'utf8',
  });
  const rows = sdkRows(JSON.parse(metadata));
  for (const { group, pins } of rows) {
    log(`${sync ? 'Syncing' : 'Testing'} ${group}: ${pins.join(', ')}`);
    if (sync) {
      run('uv', ['sync', '--locked', '--all-packages', '--group', group], {
        cwd: root,
        env: clean,
        stdio: 'inherit',
      });
    }
    const args = [
      'run',
      ...(sync ? [] : ['--offline']),
      '--no-sync',
      ...pins.flatMap((pin) => ['--with', pin]),
      'python',
    ];
    if (sync) args.push('-c', 'import openai, anthropic');
    else
      args.push(
        '-m',
        'pytest',
        '-q',
        'python/replay/tests/test_sdks.py',
        'python/replay/tests/test_adapters.py',
        'python/replay/tests/test_stream_close.py',
      );
    try {
      run('uv', args, {
        cwd: root,
        env: { ...clean, TRIALKIT_REPLAY_SDK_GROUP: group },
        stdio: 'inherit',
      });
    } catch (error) {
      throw new Error(
        `${group} failed. If the uv cache is missing, run \`${SYNC}\` before \`pnpm check\`.`,
        { cause: error },
      );
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.length > 1 || (args.length === 1 && args[0] !== '--sync'))
    throw new Error('Usage: node scripts/replay-sdks.mjs [--sync]');
  runReplaySdks({ sync: args[0] === '--sync' });
}
