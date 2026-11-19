import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { readWorkflows, stepsOf, stepsUsing } from './workflows.mjs';

const root = join(import.meta.dirname, '..', '..');
const read = (...path) => readFileSync(join(root, ...path), 'utf8');

const workflows = readWorkflows();
const checkFile = workflows.find(({ name }) => name === 'check.yml');
const checkJob = checkFile?.workflow.jobs.check;
const checkSteps = stepsOf(checkFile ? [checkFile] : []).map(({ step }) => step);

/** The `with` of each step of check.yml that uses the action, in the order of the steps. */
const inputsOf = (action) => stepsUsing([checkFile], action).map(({ step }) => step.with ?? {});

const EXACT = /^\d+\.\d+\.\d+$/;

describe('the tools of CI', () => {
  it('are read: check.yml has the job and the steps that the tests below look at', () => {
    expect(checkJob).toBeDefined();
    expect(checkSteps.length).toBeGreaterThan(10);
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

  it('are set in check.yml: the runtimes of its matrix, uv, Bun and Deno', () => {
    // A key that a rename drops would leave nothing to check above.
    const first = (action, key) => inputsOf(action).map((inputs) => inputs[key]);
    expect(first('actions/setup-node', 'node-version')).toEqual([`\${{ matrix.runtime.node }}`]);
    expect(first('astral-sh/setup-uv', 'python-version')).toEqual([
      `\${{ matrix.runtime.python }}`,
    ]);
    expect(first('astral-sh/setup-uv', 'version')).toHaveLength(1);
    // Each of Bun and Deno has two steps: the second is the second try of the first.
    expect(first('oven-sh/setup-bun', 'bun-version')).toHaveLength(2);
    expect(first('denoland/setup-deno', 'deno-version')).toHaveLength(2);
  });

  it.each(['node', 'python'])('have an exact %s version in the matrix of check.yml', (key) => {
    const { runtime } = checkJob.strategy.matrix;

    expect(runtime).toHaveLength(2);
    for (const entry of runtime) expect(String(entry[key])).toMatch(EXACT);
  });

  it('run the tests of the plugin on the oldest pytest in exactly one leg of the matrix', () => {
    const { runtime } = checkJob.strategy.matrix;
    const floor = checkSteps.filter(
      (step) => step.run === "uv run --with 'pytest==9.0.3' pytest python/pytest",
    );

    expect(runtime.filter((entry) => entry.lowest === true)).toHaveLength(1);
    expect(floor.map((step) => step.if)).toEqual(['matrix.runtime.lowest']);
  });

  it('tests the Python parser and OpenTelemetry SDK floors', () => {
    const lowest = (run) => checkSteps.filter((step) => step.run === run).map((step) => step.if);

    expect(lowest("uv run --with 'ruamel.yaml==0.17.11' pytest python/cases")).toEqual([
      'matrix.runtime.lowest',
    ]);
    expect(
      lowest("uv run --with 'opentelemetry-sdk==1.45.1' pytest python/core/tests/test_otel_sdk.py"),
    ).toHaveLength(1);
    expect(lowest("uv run --with 'opentelemetry-sdk==1.45.1' mypy")).toHaveLength(1);
  });
});

describe('the setup of CI', () => {
  // 3 of the 9 failed runs of the workflow died in the download of Deno with HTTP 504, and each of
  // them failed two or three legs.
  it.each([
    ['oven-sh/setup-bun', 'bun'],
    ['denoland/setup-deno', 'deno'],
  ])('tries the download of %s a second time, with a step that is the same', (action, id) => {
    const steps = stepsUsing([checkFile], action).map(({ step }) => step);
    expect(steps).toHaveLength(2);
    const [firstTry, secondTry] = steps;

    expect(firstTry.id).toBe(id);
    expect(firstTry['continue-on-error']).toBe(true);
    expect(secondTry.if).toBe(`steps.${id}.outcome == 'failure'`);
    // A second failure fails the job, and a version that only one step has would run two versions.
    expect(secondTry['continue-on-error']).toBeUndefined();
    expect(secondTry.uses).toBe(firstTry.uses);
    expect(secondTry.with).toEqual(firstTry.with);
  });

  // When the Actions cache was down, three setup steps waited 5 minutes each (run 43095103730).
  it('keeps the caches of uv and Bun off, so that only the store of pnpm needs the Actions cache', () => {
    const [uv] = inputsOf('astral-sh/setup-uv');

    expect(uv['enable-cache']).toBe(false);
    for (const bun of inputsOf('oven-sh/setup-bun')) expect(bun['no-cache']).toBe(true);
    expect(inputsOf('actions/setup-node')[0].cache).toBe('pnpm');
  });

  it('gives each job a limit that leaves room for a stalled setup, and each setup step its own', () => {
    // The leg of run 43095103730 took 29.1 of 30 minutes.
    expect(checkJob['timeout-minutes']).toBeGreaterThan(30);
    const setup = checkSteps.filter((step) =>
      /^(pnpm\/action-setup|actions\/setup-|astral-sh\/setup-|oven-sh\/setup-|denoland\/setup-)/.test(
        step.uses ?? '',
      ),
    );

    expect(setup).toHaveLength(7);
    for (const step of setup) {
      // The cache client retries for 5 minutes and goes on without the cache. A hung step stops.
      expect(step['timeout-minutes'], step.uses).toBeGreaterThan(5);
      expect(step['timeout-minutes'], step.uses).toBeLessThanOrEqual(15);
    }
  });

  it('gives `pnpm check` a limit of its own, below the limit of the job', () => {
    const [gate] = checkSteps.filter((step) => step.run === 'pnpm check');

    expect(gate['timeout-minutes']).toBeLessThan(checkJob['timeout-minutes']);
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
  const [{ version: uv }] = inputsOf('astral-sh/setup-uv');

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
  const installs = checkSteps.filter((step) => /^Install actionlint/.test(step.name ?? ''));
  const gate = checkSteps.findIndex((step) => step.run === 'pnpm check');

  it('is installed on each OS of the matrix, before the gate that runs it', () => {
    expect(installs.map((step) => step.if)).toEqual([
      "runner.os == 'Linux'",
      "runner.os == 'Windows'",
    ]);
    expect([...new Set(checkJob.strategy.matrix.os)].sort()).toEqual([
      'ubuntu-latest',
      'windows-latest',
    ]);
    for (const step of installs) expect(checkSteps.indexOf(step), step.name).toBeLessThan(gate);
  });

  it('has an exact version, which the archive names and the download addresses come from', () => {
    const [linux, windows] = installs.map((step) => step.run);

    expect(checkJob.env.ACTIONLINT_VERSION).toMatch(EXACT);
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
