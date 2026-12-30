import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parseCLI } from 'vitest/node';

const root = join(import.meta.dirname, '..', '..');
const scriptsAt = (file) => JSON.parse(readFileSync(join(root, file), 'utf8')).scripts;
const scripts = scriptsAt('package.json');
const commandsOf = (pipeline) => pipeline.split(' && ').map((part) => part.trim().split(/\s+/));
const testCommands = [scripts['test:typescript'], scripts['test:python']].flatMap((script) =>
  commandsOf(script.slice(script.indexOf('"') + 1, -1)),
);
const isPytest = (args) => args[0] === 'uv' && args[1] === 'run' && args.includes('pytest');
const pytestCommands = testCommands.filter(isPytest);

function values(args, key) {
  const result = [];
  const prefix = `${key}=`;
  for (const [index, arg] of args.entries()) {
    if (arg === key) result.push(args[index + 1]);
    else if (arg.startsWith(prefix)) result.push(arg.slice(prefix.length));
  }
  return result;
}

it('keeps the pytest timeout in each configuration that runs Python tests', () => {
  const files = [
    'pyproject.toml',
    'examples/metric-recipes/pyproject.toml',
    'examples/quickstart-pytest/pyproject.toml',
    'examples/redteam/pyproject.toml',
    'examples/redteam-agent/pyproject.toml',
  ];
  const readTimeouts = `
import json, pathlib, sys, tomllib
print(json.dumps({
    name: tomllib.loads(pathlib.Path(name).read_text("utf-8"))["tool"]["pytest"]["ini_options"].get("timeout")
    for name in sys.argv[1:]
}))
`;
  const configured = execFileSync(
    'uv',
    ['run', '--no-sync', 'python', '-c', readTimeouts, ...files],
    {
      cwd: root,
      encoding: 'utf8',
      timeout: 15_000,
    },
  );
  expect(JSON.parse(configured)).toEqual(Object.fromEntries(files.map((file) => [file, 300])));
});

it('makes Biome warnings fail instead of passing the check', () => {
  const biome = commandsOf(scripts.lint).find(
    (args) => args[0] === 'biome' && args.includes('check'),
  );
  expect(biome).toContain('--error-on-warnings');
});

it('runs the site tests in the TypeScript lane of the gate', () => {
  expect(testCommands).toContainEqual(['pnpm', '--filter', 'site', 'test']);
});

describe('the pytest worker cap', () => {
  it('prepares Python before standalone tests and only reads it during the prepared tests', () => {
    expect(scripts.test).toContain('pnpm sync:python && pnpm test:prepared');
    expect(commandsOf(scripts['sync:python'])).toEqual([
      ['uv', 'run', '--no-project', 'python', 'scripts/check-uv-age.py'],
      ['uv', 'sync', '--locked', '--all-packages', '--group', 'replay-httpx2-current'],
    ]);
    const pythonCommands = [
      ...pytestCommands,
      ...['metric-recipes', 'quickstart-pytest', 'redteam', 'redteam-agent'].flatMap((example) =>
        commandsOf(scriptsAt(`examples/${example}/package.json`).test).filter(isPytest),
      ),
    ];
    expect(pythonCommands).toHaveLength(6);
    for (const args of pythonCommands) expect(args).toContain('--no-sync');
  });

  function expectXdistCap(args) {
    expect([...values(args, '-n'), ...values(args, '--numprocesses')]).toEqual(['auto']);
    expect(values(args, '--maxprocesses')).toEqual(['8']);
  }

  it('caps metric-recipes pytest at eight xdist workers', () => {
    const args = commandsOf(scriptsAt('examples/metric-recipes/package.json').test).find(isPytest);
    expectXdistCap(args);
  });

  it('runs nested pytest sessions apart, on four workers, without omitting their files', () => {
    expect(pytestCommands).toHaveLength(2);
    const [parallel, nested] = pytestCommands;
    for (const path of [
      'python/pytest/tests',
      'python/core/tests/test_boundary_regressions.py',
      'python/cli/tests/test_init_e2e.py',
    ]) {
      expect(values(parallel, '--ignore')).toContain(path);
      expect(nested).toContain(path);
    }
    expectXdistCap(parallel);
    expect(values(nested, '-n')).toEqual(['4']);
    expect(values(nested, '--dist')).toEqual(['loadfile']);
  });
});

describe('example runner limits', () => {
  it('runs at most two local example workspaces at once', () => {
    const args = testCommands.find(
      (command) => command[0] === 'pnpm' && values(command, '--filter').includes('./examples/*'),
    );
    expect(values(args, '--filter')).toEqual(['./examples/*']);
    expect(values(args, '--workspace-concurrency')).toEqual(['2']);
  });

  it('caps every example Vitest test command', () => {
    const examples = readdirSync(join(root, 'examples'), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => join(root, 'examples', entry.name, 'package.json'))
      .filter(existsSync);
    const vitestTests = examples.flatMap((file) => {
      const manifest = JSON.parse(readFileSync(file, 'utf8'));
      const script = manifest.scripts?.test;
      const commands = typeof script === 'string' ? commandsOf(script) : [];
      const invocations = commands
        .map((args) => (args[0] === 'pnpm' && args[1] === 'exec' ? args.slice(2) : args))
        .filter((args) => args[0] === 'vitest');
      if (manifest.dependencies?.vitest || manifest.devDependencies?.vitest) {
        expect(invocations.length, file).toBeGreaterThan(0);
      }
      return invocations.map((args) => ({ file, args }));
    });
    expect(vitestTests.length).toBeGreaterThan(0);
    for (const { file, args } of vitestTests) {
      expect(parseCLI(args).options.maxWorkers, file).toBe(8);
    }
  });

  it('runs the nested Studio Vitest fixture in one fork', async () => {
    const options = await testOptions('packages/studio/test/fixtures/test-form/vitest.config.mjs');
    expect(options.maxWorkers).toBe(1);
  });
});

/** The Vitest configs of the repository that Git tracks or would track, relative to the root. */
function configFiles() {
  const listed = execFileSync(
    'git',
    ['ls-files', '--cached', '--others', '--exclude-standard', '--', '*vitest.config.*'],
    { cwd: root, encoding: 'utf8', timeout: 120_000 },
  );
  return listed
    .split('\n')
    .filter((file) => file && existsSync(join(root, file)))
    .sort();
}

/** The `test` options of a config file. A config can be a function of the mode (the minimal example). */
async function testOptions(file) {
  const { default: config } = await import(pathToFileURL(join(root, file)).href);
  const resolved =
    typeof config === 'function' ? await config({ mode: 'test', command: 'serve' }) : config;
  return resolved.test;
}

const files = configFiles();
if (files.length === 0) throw new Error('No Vitest configs found');

describe('the Vitest configs of the repository', () => {
  // `process.chdir` fails in a worker thread: with `--pool=threads`, 39 tests failed.
  it.each(files)('%s runs test files in forked processes', async (file) => {
    expect((await testOptions(file)).pool).toBe('forks');
  });

  // Each parent limit is its sequential child hang guards plus 60 s. Contract workspaces retain
  // their deliberately short limits to test that adapters turn those limits off.
  it.each([
    ['vitest.config.ts', 3 * 120_000 + 60_000, 120_000 + 60_000],
    ['examples/metric-recipes/vitest.config.ts', 3 * 120_000 + 60_000, 120_000],
    ['examples/history/vitest.config.ts', 120_000 + 60_000, 120_000],
    ['examples/config-from-db/vitest.config.ts', 120_000 + 60_000, 120_000],
    ['examples/redteam/vitest.config.ts', 120_000 + 60_000, 120_000],
  ])('%s leaves room for child deadlines', async (file, testLimit, hookLimit) => {
    const { testTimeout, hookTimeout } = await testOptions(file);
    expect(testTimeout).toBe(testLimit);
    expect(hookTimeout).toBe(hookLimit);
  });

  // A package that imported another one by name ran the build of that package (`dist`), so after an
  // edit in `packages/core/src` the tests of `packages/judge` ran the old code.
  it('the root config resolves a workspace package to its source, as tsc does', async () => {
    const byName = await import('@evalmany/core');
    const byFile = await import('../../packages/core/src/index.ts');

    expect(byName.runEval).toBe(byFile.runEval);
  });

  // Many files wait for a child process or the network. With one worker (the default on a runner
  // with 2 vCPUs), the wall time of the run was the sum of the times of the files. With 31 workers
  // on a 32-thread machine, module loading starved the tests that wait for a child process.
  it('the root config runs between 3 and 8 files at a time on any machine', async () => {
    const { workerCount } = await import(pathToFileURL(join(root, 'vitest.config.ts')).href);
    expect([2, 4, 5, 9, 32, 128].map(workerCount)).toEqual([3, 3, 4, 8, 8, 8]);
    expect((await testOptions('vitest.config.ts')).maxWorkers).toBe(
      workerCount(availableParallelism()),
    );
  });
});
