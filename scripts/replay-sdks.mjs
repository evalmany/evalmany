// Real Python SDKs on fake transports. --sync fills uv's cache; the gate itself is offline.

import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from './child-process.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const GROUPS = ['replay-httpx', 'replay-httpx2-floor', 'replay-httpx2-current'];
const SYNC = 'pnpm sync:replay-sdks';
const METADATA = `import json, pathlib, tomllib
data = tomllib.loads(pathlib.Path('python/replay/pyproject.toml').read_text('utf-8'))
print(json.dumps(dict(groups=data['dependency-groups'], extras=data['project']['optional-dependencies'])))`;

/** Missing rows and unpinned SDKs are errors, not a smaller matrix. */
export function sdkRows(groups, extras) {
  return GROUPS.map((group) => {
    const pins = groups?.[group];
    const transport = group === 'replay-httpx' ? 'httpx' : 'httpx2';
    const names = [transport, 'openai', 'anthropic'];
    if (
      !Array.isArray(pins) ||
      pins.length !== names.length ||
      !names.every((name) => {
        const exact = new RegExp(`^${name}==\\d+\\.\\d+\\.\\d+$`);
        return pins.some((pin) => typeof pin === 'string' && exact.test(pin));
      })
    ) {
      throw new Error(
        `${group}: expected exact transport, openai and anthropic pins in python/replay/pyproject.toml`,
      );
    }
    if (group !== 'replay-httpx2-current')
      requireFloor(group, transport, pins, extras?.[transport]);
    return { group, pins };
  });
}

function requireFloor(group, transport, pins, extra) {
  const range = new RegExp(
    `^${transport}>=(\\d+)\\.(\\d+)(?:\\.(\\d+))?(?:,<\\d+(?:\\.\\d+){0,2})?$`,
  );
  const minimum =
    Array.isArray(extra) && extra.length === 1 && typeof extra[0] === 'string'
      ? range.exec(extra[0])
      : null;
  if (minimum === null) {
    throw new Error(`${group}: expected a published ${transport} extra with a >=X.Y[.Z] floor`);
  }
  const [, major, minor, patch = '0'] = minimum;
  const pin = `${transport}==${major}.${minor}.${patch}`;
  if (!pins.includes(pin)) {
    throw new Error(`${group}: pin ${pin} to test the published ${transport} floor`);
  }
}

export function runReplaySdks({
  sync = false,
  run = execFile,
  env = process.env,
  log = console.log,
} = {}) {
  const metadata = run('uv', ['run', '--offline', '--no-sync', 'python', '-c', METADATA], {
    cwd: root,
    env,
    encoding: 'utf8',
  });
  const { groups, extras } = JSON.parse(metadata);
  const rows = sdkRows(groups, extras);
  for (const { group, pins } of rows) {
    log(`${sync ? 'Syncing' : 'Testing'} ${group}: ${pins.join(', ')}`);
    if (sync) {
      run('uv', ['sync', '--locked', '--all-packages', '--group', group], {
        cwd: root,
        env,
        stdio: 'inherit',
      });
      // The project venv can satisfy a pin, so `--with` below would not download it. A later
      // `uv sync` removes the group, and the offline test then needs every pin from the cache.
      run(
        'uv',
        [
          'run',
          '--isolated',
          '--no-project',
          ...pins.flatMap((pin) => ['--with', pin]),
          'python',
          '-c',
          'import openai, anthropic',
        ],
        { cwd: root, env, stdio: 'inherit' },
      );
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
        '-p',
        'no:xdist',
        '-p',
        'no:cacheprovider',
        'python/replay/tests/test_sdks.py',
        'python/replay/tests/test_adapters.py',
        'python/replay/tests/test_cassette_setup.py',
        'python/replay/tests/test_stream_close.py',
        'python/replay/tests/test_buffered_stream.py',
        'python/replay/tests/test_buffered_save.py',
        'python/replay/tests/test_header_octets.py',
      );
    try {
      run('uv', args, {
        cwd: root,
        env: { ...env, EVALMANY_REPLAY_SDK_GROUP: group },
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
