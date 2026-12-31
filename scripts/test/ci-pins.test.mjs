import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import jestHarness from '../../fixtures/contract/jest/harness.mjs';
import vitestHarness from '../../fixtures/contract/vitest/harness.mjs';
import { scratchFolders, writeFiles } from './helpers.mjs';
import { readWorkflows, stepsOf, stepsUsing } from './workflows.mjs';

const root = join(import.meta.dirname, '..', '..');
const read = (...path) => readFileSync(join(root, ...path), 'utf8');

const workflows = readWorkflows();
const checkFile = workflows.find(({ name }) => name === 'check.yml');
const matrixFile = workflows.find(({ name }) => name === 'check-matrix.yml');
const checkJob = checkFile.workflow.jobs.check;
const matrixJob = matrixFile.workflow.jobs['check-matrix'];
const checkWorkflows = [
  [checkFile, checkJob],
  [matrixFile, matrixJob],
];
const current = matrixJob.strategy.matrix.runtime.find((entry) => !entry.lowest);
const tsLane = "steps.scope.outputs.typescript == 'true'";
const pyLane = "steps.scope.outputs.python == 'true'";
const inputsOf = (file, action) => stepsUsing([file], action).map(({ step }) => step.with ?? {});
const expression = (value) => `\${{ ${value} }}`;

const EXACT = /^\d+\.\d+\.\d+$/;

/** The CI floor pins use a literal `>=x.y.z`, narrower than the distribution policy. */
function pythonFloor(file, dependency) {
  const name = dependency.replaceAll('.', '\\.');
  const floor = new RegExp(`"${name}>=(\\d+\\.\\d+\\.\\d+)(?=[,"])`).exec(read(file))?.[1];
  expect(floor, `${file}: no lower bound for ${dependency}`).toMatch(EXACT);
  return floor;
}

const scratch = scratchFolders();
function checkAge(cwd) {
  return spawnSync('uv', ['run', '--no-project', 'python', join(root, 'scripts/check-uv-age.py')], {
    cwd,
    encoding: 'utf8',
    timeout: 30000,
  });
}

describe('Python release age', () => {
  it('checks every locked distribution and the workspace policy', () => {
    const result = checkAge(root);
    expect(result.status, result.stderr).toBe(0);
  });
  const policy = 'exclude-newer = "7 days"';
  const uploaded = (hours) => new Date(Date.now() - hours * 3600000).toISOString();
  it('skips only workspace members whose editable or virtual paths stay inside the repository', () => {
    const dir = scratch('release-age-');
    const local = [
      ['local-editable', 'editable', 'python/member'],
      ['local-virtual', 'virtual', '.'],
    ];
    const outside = [
      ['external-editable', 'editable', '../other'],
      ['external-virtual', 'virtual', '../other'],
    ];
    const disallowed = [
      ...outside,
      ['direct-url', 'url', 'https://example.invalid/demo.whl'],
      ['direct-git', 'git', 'https://example.invalid/demo.git'],
      ['external-path', 'path', '../other'],
      ['not-a-member', 'editable', 'other'],
    ];
    writeFiles(dir, {
      'pyproject.toml': `[tool.uv]\n${policy}\n`,
      'uv.lock': `[manifest]\nmembers = ${JSON.stringify(
        [...local, ...outside].map(([name]) => name),
      )}\n${[...local, ...disallowed]
        .map(
          ([name, kind, source]) =>
            `[[package]]\nname = "${name}"\nversion = "1.0.0"\nsource = { ${kind} = "${source}" }\n`,
        )
        .join('\n')}`,
    });
    const result = checkAge(dir);
    expect(result.status, result.stderr).toBe(1);
    for (const [name] of disallowed) expect(result.stderr).toContain(`${name}==1.0.0`);
    for (const [name] of local) expect(result.stderr).not.toContain(name);
  });
  function checkWheel(dir, date, config = policy) {
    writeFiles(dir, {
      'pyproject.toml': `[tool.uv]\n${config}\n`,
      'uv.lock': `[[package]]
name = "demo"
version = "2.1.0"
source = {registry = "https://pypi.org/simple"}
sdist = {upload-time = "2020-01-01T00:00:00Z"}
wheels = [{upload-time = "${date}"}]`,
    });
    return checkAge(dir);
  }
  it('checks the seven-day wheel age boundary without an exception', () => {
    const dir = scratch('release-age-');
    const young = checkWheel(dir, uploaded(167));
    expect(young.status, young.stderr).toBe(1);
    expect(young.stderr).toContain('demo==2.1.0');
    const old = checkWheel(dir, uploaded(169));
    expect(old.status, old.stderr).toBe(0);
  });
  it('rejects a younger wheel unless both the package and version are reviewed', () => {
    const dir = scratch('release-age-');
    const date = uploaded(1);
    const run = (config) => checkWheel(dir, date, config);
    const exception = `${policy}\nexclude-newer-package = { demo = "${date}" }`;
    expect(run('exclude-newer = "6 days"').stderr).toMatch(/7 days/);
    expect(run(policy).stderr).toMatch(/demo==2\.1\.0.*hours.*exclude-newer-package/);
    expect(run(exception).status).toBe(1);
    expect(run(`${exception}\nconstraint-dependencies = ["demo==2.1.1"]`).status).toBe(1);
    expect(run(`${exception}\nconstraint-dependencies = ["demo==2.1.0"]`).status).toBe(0);
  });
  it('treats a date-only exception as midnight UTC', () => {
    const dir = scratch('release-age-');
    const cutoff = uploaded(12).slice(0, 10);
    const config = `${policy}\nexclude-newer-package = { demo = "${cutoff}" }\nconstraint-dependencies = ["demo==2.1.0"]`;
    const before = checkWheel(dir, `${cutoff}T00:00:00Z`, config);
    expect(before.status, before.stderr).toBe(0);
    const after = checkWheel(dir, `${cutoff}T00:00:00.001Z`, config);
    expect(after.status).toBe(1);
    expect(after.stderr).toMatch(/demo==2\.1\.0: use a UTC cutoff/);
  });
});
describe('the tools of CI', () => {
  it('holds back releases for a week and allows only exact npm exceptions', () => {
    const policy = parse(read('pnpm-workspace.yaml'));
    expect(policy.minimumReleaseAge).toBeGreaterThanOrEqual(7 * 24 * 60);
    for (const entry of policy.minimumReleaseAgeExclude ?? [])
      expect(entry).toMatch(/^(?:@[\w.-]+\/)?[\w.-]+@\d+\.\d+\.\d+$/);
  });
  it.each(['node-version', 'python-version', 'bun-version', 'deno-version', 'version'])(
    'have an exact version in every workflow: %s',
    (key) => {
      for (const { file, step } of stepsOf(workflows)) {
        // YAML reads `node-version: 22` as a number: compare the text.
        const value = step.with?.[key];
        // A value from the matrix is checked below.
        if (value !== undefined && !String(value).startsWith('${{')) {
          expect(String(value), `${file} ${key}`).toMatch(EXACT);
        }
      }
    },
  );

  it('pins the same current runtimes and tools in the lean check and manual matrix', () => {
    const matrix = matrixJob.strategy.matrix;
    expect(matrix.runtime).toHaveLength(2);
    for (const { node, python } of matrix.runtime) {
      expect(node).toMatch(EXACT);
      expect(python).toMatch(EXACT);
    }
    expect(inputsOf(checkFile, 'actions/setup-node').map((input) => input['node-version'])).toEqual(
      [current.node],
    );
    expect(
      inputsOf(matrixFile, 'actions/setup-node').map((input) => input['node-version']),
    ).toEqual([expression('matrix.runtime.node')]);
    const [uv] = inputsOf(checkFile, 'astral-sh/setup-uv');
    expect(uv['python-version']).toBe(current.python);
    expect(uv.version).toMatch(EXACT);
    expect(inputsOf(matrixFile, 'astral-sh/setup-uv')).toEqual([
      { ...uv, 'python-version': expression('matrix.runtime.python') },
    ]);
    for (const [action, key] of [
      ['oven-sh/setup-bun', 'bun-version'],
      ['denoland/setup-deno', 'deno-version'],
    ]) {
      const tries = inputsOf(checkFile, action);
      expect(tries.map((inputs) => inputs[key])).toEqual([
        expect.stringMatching(EXACT),
        expect.stringMatching(EXACT),
      ]);
      expect(inputsOf(matrixFile, action)).toEqual(tries);
    }
  });

  it('runs the lowest Node.js leg at the root engines floor', () => {
    const pkg = JSON.parse(read('package.json'));
    const floor = /^>=(\d+\.\d+\.\d+)$/.exec(pkg.engines.node)?.[1];
    expect(floor).toMatch(EXACT);
    expect(
      matrixJob.strategy.matrix.runtime.filter((entry) => entry.lowest).map((entry) => entry.node),
    ).toEqual([floor]);
  });

  it('tests the pinned Python floors in the Python lane and on the lowest matrix runtimes', () => {
    const pytest = pythonFloor('python/pytest/pyproject.toml', 'pytest');
    const yaml = pythonFloor('python/cases/pyproject.toml', 'ruamel.yaml');
    const httpx = pythonFloor('python/replay/pyproject.toml', 'httpx');
    expect(pythonFloor('pyproject.toml', 'pytest')).toBe(pytest);
    expect(pythonFloor('pyproject.toml', 'ruamel.yaml')).toBe(yaml);
    expect(matrixJob.strategy.matrix.runtime.filter((entry) => entry.lowest)).toHaveLength(1);
    for (const command of [
      `uv run --with pytest==${pytest} python -m pytest python/pytest`,
      `uv run --with ruamel.yaml==${yaml} python -m pytest python/cases`,
      `uv run --with httpx==${httpx} python -m pytest python/replay python/pytest/tests/test_replay.py`,
    ]) {
      const run = `node scripts/run-offline.mjs "${command}"`;
      expect(checkJob.steps.filter((step) => step.run === run).map((step) => step.if)).toEqual([
        pyLane,
      ]);
      expect(matrixJob.steps.filter((step) => step.run === run).map((step) => step.if)).toEqual([
        'matrix.runtime.lowest',
      ]);
    }
  });
});

describe.each([
  ['vitest', vitestHarness],
  ['jest', jestHarness],
])('the %s adapter peer floors', (name, harness) => {
  it('runs the contract in a fixture at each declared major floor', () => {
    const pkg = JSON.parse(read('packages', name, 'package.json'));
    const range = pkg.peerDependencies[name];
    // The runner contract pairs one literal caret range per major with a fixture at its floor.
    const floors = range.split('||').map((part) => {
      const floor = /^\s*\^(\d+\.\d+\.\d+)\s*$/.exec(part)?.[1];
      expect(floor, `${name}: unsupported peer range ${part}`).toMatch(EXACT);
      return floor;
    });
    for (const floor of floors) {
      const fixture = `${name}-${floor}`;
      expect(harness.workspaces).toContain(fixture);
      const manifest = JSON.parse(read('fixtures', fixture, 'package.json'));
      expect(manifest.devDependencies[name]).toBe(floor);
    }
  });
});

describe('the check and the manual matrix', () => {
  it('creates one check status for every PR and push to main', () => {
    expect(checkFile.workflow.on).toEqual({ pull_request: null, push: { branches: ['main'] } });
    expect(checkJob['runs-on']).toBe('ubuntu-latest');
    expect(checkJob.if).toBeUndefined();
    expect(checkJob.strategy).toBeUndefined();
    expect(checkJob.name ?? 'check').toBe('check');
    for (const run of ['pnpm install --frozen-lockfile', 'pnpm sync:python']) {
      const step = checkJob.steps.find((s) => s.run === run);
      expect(step.if).toBeUndefined();
      expect(step['continue-on-error']).toBeUndefined();
    }
    const [head] = stepsUsing([checkFile], 'actions/checkout').map(({ step }) => step);
    expect(head.with['fetch-depth']).toBe(0);
    expect(checkJob.steps.find((step) => step.id === 'scope')).toMatchObject({
      env: {
        BASE_SHA: expression('github.event.pull_request.base.sha || github.event.before'),
        HEAD_SHA: expression('github.event.pull_request.head.sha || github.sha'),
        RANGE: expression("github.event_name == 'push' && '--push' || ''"),
      },
      run: expect.stringContaining('node scripts/ci-scope.mjs "$BASE_SHA" "$HEAD_SHA" "$RANGE"'),
    });
  });

  it('runs the full unscoped matrix only when requested', () => {
    expect(matrixFile.workflow.on).toEqual({ workflow_dispatch: null });
    expect(matrixJob.strategy.matrix.os).toEqual(['ubuntu-latest', 'windows-latest']);
    const gates = matrixJob.steps.filter(({ run }) => /^pnpm check(?::merge)?$/.test(run));
    expect(gates.map(({ run }) => run)).toEqual(['pnpm check']);
    expect(matrixJob.steps.some((step) => step.if?.includes('steps.scope'))).toBe(false);
  });

  it('scopes language steps and always builds and runs the shared docs and parity checks', () => {
    const steps = checkJob.steps;
    const command = (run) => steps.find((step) => step.run === run);
    const offline = (args) => command(`node scripts/run-offline.mjs "${args}"`);
    for (const step of [
      command('pnpm exec biome check --error-on-warnings'),
      command('node scripts/typecheck-paths.mjs && pnpm -r typecheck'),
      offline('pnpm exec vitest run'),
      offline('pnpm verify:packages'),
      offline('pnpm smoke'),
      offline('pnpm test:contract'),
      offline('pnpm check:changed'),
      offline('pnpm --filter site test'),
    ]) {
      expect(step?.if).toBe(tsLane);
    }
    for (const step of [
      command('uv run ruff check && uv run ruff format --check'),
      command('uv run mypy'),
      command('pnpm test:replay-sdks'),
      steps.find((entry) =>
        entry.run?.startsWith('node scripts/run-offline.mjs "uv run python -m pytest -n'),
      ),
    ]) {
      expect(step?.if).toBe(pyLane);
    }
    expect(steps.find((step) => step.name === 'Check types in the Python examples')).toMatchObject({
      if: `${pyLane} && steps.scope.outputs.typescript != 'true'`,
      run: 'pnpm --filter=./examples/quickstart-pytest --filter=./examples/metric-recipes --filter=./examples/redteam --filter=./examples/redteam-agent -r typecheck',
    });
    const build = command('pnpm build');
    expect(build).toBeDefined();
    expect(build.if).toBeUndefined();
    const sdkCache = command('pnpm sync:replay-sdks');
    expect(sdkCache).toBeDefined();
    expect(sdkCache.if).toBeUndefined();
    for (const consumer of [offline('pnpm exec vitest run'), offline('pnpm check:docs')]) {
      expect(steps.indexOf(sdkCache)).toBeLessThan(steps.indexOf(consumer));
    }
    for (const step of [
      offline('pnpm check:api'),
      offline('pnpm check:docs'),
      offline('pnpm parity'),
    ]) {
      expect(step).toBeDefined();
      expect(step.if).toBeUndefined();
      expect(steps.indexOf(step)).toBeGreaterThan(steps.indexOf(build));
    }
    // The site tests make their HTML reports with the built `evalmany`.
    const site = offline('pnpm --filter site test');
    expect(site).toBeDefined();
    expect(steps.indexOf(site)).toBeGreaterThan(steps.indexOf(build));
  });

  it('replays the examples on both PR revisions even on a Python-only PR', () => {
    expect(checkJob.env.EVAL_GATE).toBe(expression("github.event_name == 'pull_request'"));
    const step = (id) => checkJob.steps.find((entry) => entry.id === id);
    expect(step('head-prepare').if).toBe(expression("env.EVAL_GATE == 'true'"));
    expect(step('examples')).toMatchObject({
      if: `${tsLane} || env.EVAL_GATE == 'true'`,
      run: 'node scripts/run-offline.mjs "pnpm --filter=./examples/* --workspace-concurrency=1 test"',
    });
    for (const id of ['base', 'verdict']) {
      expect(step(id).if).toBe(expression("!cancelled() && env.EVAL_GATE == 'true'"));
    }
    expect(step('base-replay').if).toBe(
      expression("!cancelled() && steps.base.outcome == 'success'"),
    );
    expect(step('keep').if).toBe(
      expression("!cancelled() && env.EVAL_GATE == 'true' && steps.verdict.outputs.artifact != ''"),
    );
    expect(step('keep').with['if-no-files-found']).toBe('error');
  });
});

describe('the setup of CI', () => {
  // 3 of the 9 failed runs of the workflow died in the download of Deno with HTTP 504, and each of
  // them failed two or three legs.
  it.each(
    checkWorkflows.flatMap(([file]) => [
      [file.name, file, 'oven-sh/setup-bun', 'bun'],
      [file.name, file, 'denoland/setup-deno', 'deno'],
    ]),
  )('%s retries %s setup once with the same pins', (_name, file, action, id) => {
    const steps = stepsUsing([file], action).map(({ step }) => step);
    const [firstTry, secondTry] = steps;

    expect(firstTry.id).toBe(id);
    if (file === checkFile) expect(firstTry.if).toBe(tsLane);
    expect(firstTry['continue-on-error']).toBe(true);
    expect(secondTry.if).toBe(`steps.${id}.outcome == 'failure'`);
    // A second failure fails the job, and a version that only one step has would run two versions.
    expect(secondTry['continue-on-error']).toBeUndefined();
    expect(secondTry.uses).toBe(firstTry.uses);
    expect(secondTry.with).toEqual(firstTry.with);
  });

  // When the Actions cache was down, three setup steps waited 5 minutes each (run 43095103730).
  it.each(checkWorkflows.map(([file]) => [file.name, file]))(
    '%s caches only the pnpm store',
    (_name, file) => {
      const [uv] = inputsOf(file, 'astral-sh/setup-uv');
      expect(uv['enable-cache']).toBe(false);
      for (const bun of inputsOf(file, 'oven-sh/setup-bun')) expect(bun['no-cache']).toBe(true);
      expect(inputsOf(file, 'actions/setup-node')[0].cache).toBe('pnpm');
    },
  );

  it.each(checkWorkflows.map(([file, job]) => [file.name, job]))(
    '%s gives its job and setup steps time limits',
    (_name, job) => {
      // The leg of run 43095103730 took 29.1 of 30 minutes.
      expect(job['timeout-minutes']).toBeGreaterThan(30);
      const setup = job.steps.filter((step) =>
        /^(pnpm\/action-setup|actions\/setup-|astral-sh\/setup-|oven-sh\/setup-|denoland\/setup-)/.test(
          step.uses ?? '',
        ),
      );

      expect(setup).toHaveLength(7);
      for (const step of setup) {
        // The cache client retries for 5 minutes and goes on without the cache.
        expect(step['timeout-minutes'], step.uses).toBeGreaterThan(5);
        expect(step['timeout-minutes'], step.uses).toBeLessThanOrEqual(15);
      }
    },
  );

  it('gives `pnpm check` a limit of its own, below the limit of the job', () => {
    const gate = matrixJob.steps.find((step) => step.run === 'pnpm check');
    expect(gate['timeout-minutes']).toBeLessThan(matrixJob['timeout-minutes']);
  });
});

/** A version as the numbers that compare: `0.13.6` is [0, 13, 6]. */
const numbers = (version) => version.split('.').map(Number);

function compare(a, b) {
  const [x, y] = [numbers(a), numbers(b)];
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const difference = (x[i] ?? 0) - (y[i] ?? 0);
    if (difference !== 0) return Math.sign(difference);
  }
  return 0;
}

/** True when `version` meets one specifier such as `>=0.12`, `<0.14` or `==0.13.6`. */
function allows(specifier, version) {
  const [, operator, bound] = /^(>=|<=|==|>|<)(\d[\d.]*)$/.exec(specifier) ?? [];
  if (operator === undefined) throw new Error(`cannot read the specifier ${specifier}`);
  const order = compare(version, bound);
  return { '>=': order >= 0, '<=': order <= 0, '==': order === 0, '>': order > 0, '<': order < 0 }[
    operator
  ];
}

describe('the version of uv in CI', () => {
  // Each member of the Python workspace builds with `uv_build`, and uv warns on every command when
  // its own version is outside the range that the member asks for.
  const files = [
    'pyproject.toml',
    ...readdirSync(join(root, 'python'), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => `python/${entry.name}/pyproject.toml`),
  ];
  const ranges = files.map((file) => ({
    file,
    range: /"uv[-_]build([^"]*)"/.exec(read(file))?.[1],
  }));
  const [{ version: uv }] = inputsOf(checkFile, 'astral-sh/setup-uv');

  it.each(ranges)('is inside the range of uv_build in $file', ({ range }) => {
    expect(range, 'a pyproject.toml without uv_build').toBeDefined();
    for (const specifier of range.split(',')) expect(allows(specifier.trim(), uv)).toBe(true);
  });

  it.each([
    ['>=0.12', '0.13.6', true],
    ['<0.13', '0.13.6', false],
    ['<0.14', '0.13.6', true],
    ['<0.14', '0.14.0', false],
    ['==0.13.6', '0.13.6', true],
    ['>0.13', '0.13.0', false],
  ])('reads the specifier %s for the version %s: %s', (specifier, version, expected) => {
    expect(allows(specifier, version)).toBe(expected);
  });
});

describe('actionlint in CI', () => {
  // `pnpm test` runs scripts/actionlint.mjs, which fails in CI when actionlint is missing (a lint
  // that skips would pass a workflow that nobody checked). Each leg installs it from its release
  // archive, pinned by an exact version and by the SHA-256 of the archive, as secrets.yml pins
  // gitleaks. The steps are read from the parsed workflow.
  const installs = matrixJob.steps.filter((step) => /^Install actionlint/.test(step.name ?? ''));
  const gate = matrixJob.steps.findIndex((step) => step.run === 'pnpm check');

  it('is installed on each OS of the matrix, before the gate that runs it', () => {
    expect(installs.map((step) => step.if)).toEqual([
      "runner.os == 'Linux'",
      "runner.os == 'Windows'",
    ]);
    for (const step of installs)
      expect(matrixJob.steps.indexOf(step), step.name).toBeLessThan(gate);
    const lean = checkJob.steps.find((step) => step.name === 'Install actionlint (Linux)');
    expect(lean).toMatchObject({ run: installs[0].run, env: installs[0].env });
    expect(lean.if).toBeUndefined();
    const vitest = checkJob.steps.find((step) => step.name === 'Run Vitest');
    const pytest = checkJob.steps.find((step) => step.name === 'Run pytest');
    expect(checkJob.steps.indexOf(lean)).toBeLessThan(checkJob.steps.indexOf(vitest));
    expect(checkJob.steps.indexOf(lean)).toBeLessThan(checkJob.steps.indexOf(pytest));
  });

  it('has an exact version, which the archive names and the download addresses come from', () => {
    const [linux, windows] = installs.map((step) => step.run);

    expect(matrixJob.env.ACTIONLINT_VERSION).toMatch(EXACT);
    expect(checkJob.env.ACTIONLINT_VERSION).toBe(matrixJob.env.ACTIONLINT_VERSION);
    expect(linux).toMatch(/actionlint_\$\{ACTIONLINT_VERSION\}_linux_amd64\.tar\.gz/);
    expect(linux).toMatch(/\/download\/v\$\{ACTIONLINT_VERSION\}\//);
    expect(windows).toMatch(/actionlint_\$\{env:ACTIONLINT_VERSION\}_windows_amd64\.zip/);
    expect(windows).toMatch(/\/download\/v\$\{env:ACTIONLINT_VERSION\}\//);
  });

  it('has one SHA-256 for the archive of each OS', () => {
    const hashes = installs.map((step) => step.env?.ACTIONLINT_SHA256);

    for (const hash of hashes) expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(new Set(hashes).size).toBe(installs.length);
  });

  it('checks the SHA-256 of the archive before it unpacks the archive', () => {
    const [linux, windows] = installs.map((step) => step.run);

    expect(linux).toMatch(/sha256sum --check[\s\S]*tar --extract/);
    expect(windows).toMatch(/Get-FileHash[\s\S]*throw[\s\S]*Expand-Archive/);
  });

  it('puts the folder of actionlint on the PATH of the steps after it', () => {
    const [linux, windows] = installs.map((step) => step.run);

    expect(linux).toContain('>> "$GITHUB_PATH"');
    expect(windows).toContain('$env:GITHUB_PATH');
  });
});
