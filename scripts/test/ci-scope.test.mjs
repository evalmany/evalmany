import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, renameSync, unlinkSync } from 'node:fs';
import { join, posix } from 'node:path';
import ts from 'typescript-5.4';
import { describe, expect, it } from 'vitest';
import { planAffected } from '../check-affected.mjs';
import { laneFor, worktreeChanges } from '../ci-scope.mjs';
import { scratchFolders, scratchGit, writeFiles } from './helpers.mjs';
import { readWorkflows } from './workflows.mjs';

const script = join(import.meta.dirname, '..', 'ci-scope.mjs');
const scratch = scratchFolders();
const typescript = 'typescript=true\npython=false\n';
const python = 'typescript=false\npython=true\n';
const both = 'typescript=true\npython=true\n';
const root = join(import.meta.dirname, '..', '..');

// These tests assert command arguments but do not read or run the named Python tests.
const commandArguments = {
  'scripts/test/replay-sdks.test.mjs': ['python/replay/tests/*'],
  'scripts/test/vitest-config.test.mjs': [
    'python/pytest/tests',
    'python/core/tests/test_boundary_regressions.py',
    'python/cli/tests/test_init_e2e.py',
  ],
};

/** Find Python subprocesses and explicit Python paths in test code. */
function pythonReferences(file, code) {
  const paths = new Set();
  const record = (text) => {
    const path = text.replaceAll('\\', '/').replace(/^(?:\.\.?\/)+/, '');
    if (path.startsWith('python/') || path === 'uv.lock' || path === 'pyproject.toml') {
      paths.add(path);
    }
  };
  function visit(node) {
    if (ts.isStringLiteralLike(node)) record(node.text);
    if (ts.isTemplateExpression(node)) {
      record(node.head.text + node.templateSpans.map((span) => `*${span.literal.text}`).join(''));
    }
    if (ts.isCallExpression(node)) {
      const callee = node.expression.getText();
      const args = node.arguments.map((arg) => (ts.isStringLiteralLike(arg) ? arg.text : '*'));
      const index = args.indexOf('python');
      if (/(^|\.)(join|resolve)$/.test(callee) && index >= 0 && args.length > index + 1) {
        record(args.slice(index).join('/'));
      }
      if (
        /(^|\.)(spawn|spawnSync|execFile|execFileSync)$/.test(callee) &&
        /^(uv|python3?)(\.exe)?$/.test(args[0])
      ) {
        record('pyproject.toml');
        record('uv.lock');
        record('python/*/src');
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true));
  return paths;
}

function unscopedInputs(file, code, pythonFiles) {
  return [...pythonReferences(file, code)]
    .filter((ref) => !commandArguments[file]?.includes(ref))
    .flatMap((ref) => {
      const tree = `${ref.replace(/\/$/, '')}/**`;
      return pythonFiles
        .filter(
          (path) =>
            laneFor(path) !== 'both' &&
            (posix.matchesGlob(path, ref) || posix.matchesGlob(path, tree)),
        )
        .map((path) => `${file}: ${path}`);
    });
}

it('selects both lanes for Python paths referenced by JS and TS tests', () => {
  const files = execFileSync('git', ['ls-files', '-c', '-o', '--exclude-standard', '-z'], {
    cwd: root,
    encoding: 'utf8',
  }).split('\0');
  const pythonFiles = files.filter((file) => /^python\/|^(pyproject\.toml|uv\.lock)$/.test(file));
  const testFile =
    /^(packages|scripts|examples|site|fixtures|action)\/.*\.(test|spec)\.[cm]?[jt]sx?$/;
  const testFiles = files.filter(
    (file) => testFile.test(file) && file !== 'scripts/test/ci-scope.test.mjs',
  );
  expect(testFiles).toContain('packages/cli/test/replay-workflow.test.ts');
  expect(
    testFiles.flatMap((file) =>
      unscopedInputs(file, readFileSync(join(root, file), 'utf8'), pythonFiles),
    ),
  ).toEqual([]);
});

it('reports a new test reading a Python-only fixture', () => {
  const code = `
    readFileSync('../../../python/core/tests/inline.json');
    readFileSync(join(repo, 'python', 'core', 'tests', 'joined.json'));
    readFileSync(new URL(\`../../../python/core/tests/templated-\${fixture}.json\`, import.meta.url));
  `;
  const file = 'packages/core/test/read-python.test.ts';
  const fixtures = [
    'python/core/tests/inline.json',
    'python/core/tests/joined.json',
    'python/core/tests/templated-sample.json',
  ];
  const unrelated = 'python/core/tests/not-read.json';
  expect(unscopedInputs(file, code, [...fixtures, unrelated])).toEqual(
    fixtures.map((path) => `${file}: ${path}`),
  );
});

function repository(files = {}) {
  const dir = scratch('evalmany-ci-scope-');
  const { git, env } = scratchGit(dir);
  git('init', '--quiet');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'commit.gpgSign', 'false');
  if (Object.keys(files).length > 0) writeFiles(dir, files);
  function commit() {
    git('add', '--all');
    git('commit', '--allow-empty', '--quiet', '-m', 'scope fixture');
    return git('rev-parse', 'HEAD');
  }
  const base = commit();
  function scope(from, to, flags = [], output) {
    return execFileSync(process.execPath, [script, from, to, ...flags], {
      cwd: dir,
      env: { ...env, GITHUB_OUTPUT: output ?? '' },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).replaceAll('\r\n', '\n');
  }
  return { dir, git, commit, base, scope };
}

describe('CI scope by changed path', () => {
  it.each([
    ['python', 'python/core/tests/test_read.py'],
    ['both', 'python/core/src/evalmany/core/_read.py'],
    ['both', 'python/pytest/src/pytest_evalmany/_runs.py'],
    ['both', 'python/cli/_build.py'],
    ['both', 'python/cli/LICENSE'],
    ['both', 'python/scorers/UNICODE-LICENSE'],
    ['both', 'uv.lock'],
    ['python', 'scripts/doc-code-python/app.py'],
    ['typescript', 'packages/core/src/run.ts'],
    ['typescript', 'examples/minimal/test.ts'],
    ['typescript', 'site/src/index.astro'],
    ['typescript', 'action/comment.mjs'],
    ['typescript', 'fixtures/contract/sample.ts'],
    ['both', 'package.json'],
    ['both', 'packages/core/package.json'],
    ['both', 'site/package.json'],
    ['both', 'examples/example/pyproject.toml'],
    ['both', 'pnpm-lock.yaml'],
    ['both', 'pnpm-workspace.yaml'],
    ['typescript', 'tsconfig.json'],
    ['typescript', 'tsconfig.cjs.json'],
    ['typescript', 'biome.json'],
    ['typescript', 'scripts/doc-code-app/index.ts'],
    ['both', 'spec/fixtures/parity.json'],
    ['both', '.github/workflows/check.yml'],
    ['both', 'scripts/parity/oracle.py'],
    ['both', 'README.md'],
    ['both', 'docs/nested/guide.md'],
    ['both', 'CONTRIBUTING.md'],
    ['both', 'python/core/AGENTS.md'],
    ['both', 'packages/core/CLAUDE.md'],
    ['both', 'new-tree/input'],
    ['both', 'package.json.bak'],
    ['both', 'python-other/example.py'],
    ['both', 'python/core/README.md'],
    ['both', 'python/core/pyproject.toml'],
    ['both', 'pyproject.toml'],
    ['both', 'python/judge/src/evalmany/judge/faithfulness.v1.json'],
    ['both', 'python/judge/src/evalmany/judge/metrics.py'],
    ['both', 'python/judge/src/evalmany/judge/_metric_decisions.py'],
    ['both', 'python/cli/tests/init/workflows/replay.yml'],
    ['both', 'python/cli/src/evalmany/cli/_render/report.py'],
    ['both', 'examples/quickstart-pytest/test_example.py'],
    ['both', 'examples/metric-recipes/real/samples/data.json'],
    ['both', 'examples/redteam/py/test_redteam.py'],
    ['both', 'examples/redteam-agent/py/test_redteam_agent.py'],
    ['both', 'action/action.yml'],
    ['both', 'api/npm/evalmany-core.txt'],
    ['both', 'api/python/evalmany-core.txt'],
  ])('selects %s for %s', (lane, path) => {
    expect(laneFor(path)).toBe(lane);
  });

  it('unions changes from both lanes and writes GitHub outputs', () => {
    const repo = repository();
    writeFiles(repo.dir, { 'python/new.py': 'Python', 'packages/new.ts': 'TypeScript' });
    const output = join(repo.dir, 'output');
    expect(repo.scope(repo.base, repo.commit(), [], output)).toBe('');
    expect(readFileSync(output, 'utf8')).toBe(both);
  });

  it('keeps both endpoints of a cross-lane rename', () => {
    const repo = repository({ 'packages/old name.ts': 'renamed' });
    writeFiles(repo.dir, { 'python/keep.py': 'folder' });
    const before = repo.commit();
    repo.git('mv', 'packages/old name.ts', 'python/new name.py');
    expect(repo.scope(before, repo.commit())).toBe(both);
  });

  it('counts a deleted path in its original lane', () => {
    const repo = repository({ 'python/obsolete.py': 'deleted' });
    repo.git('rm', 'python/obsolete.py');
    expect(repo.scope(repo.base, repo.commit())).toBe(python);
  });
});

describe('local affected check', () => {
  const plan = (repo) => planAffected(worktreeChanges(repo.base, repo.dir), repo.dir);
  const sharedChecks = ['check:docs', 'parity', 'check:api'].map((name) => ['pnpm', name]);
  const coreBuild = ['pnpm', '--filter', './packages/core', '--workspace-concurrency=1', 'build'];

  function runPlan(repo, native = false) {
    writeFiles(repo.dir, {
      '.git/fake-pnpm.cjs':
        'require("node:fs").writeSync(1, "child output\\n"); process.exitCode = 9;',
      ...(native ? { exec: 'require("./.git/fake-pnpm.cjs");\n' } : {}),
    });
    const checker = join(import.meta.dirname, '..', 'check-affected.mjs');
    return spawnSync(process.execPath, [checker, repo.base], {
      cwd: repo.dir,
      env: {
        ...Object.fromEntries(
          Object.entries(scratchGit(repo.dir).env).filter(
            ([key]) => key.toLowerCase() !== 'npm_execpath',
          ),
        ),
        npm_execpath: native ? process.execPath : join(repo.dir, '.git', 'fake-pnpm.cjs'),
      },
      encoding: 'utf8',
    });
  }

  it('narrows committed, staged and unstaged modifications in one TypeScript package', () => {
    const repo = repository({
      'packages/core/package.json': '{}',
      'packages/core/src/index.ts': '',
      'packages/core/src/helper.ts': '',
      'packages/core/test/suite.test.ts': '',
    });
    writeFiles(repo.dir, { 'packages/core/src/index.ts': 'export {};' });
    repo.commit();
    writeFiles(repo.dir, { 'packages/core/src/helper.ts': 'export {};' });
    repo.git('add', 'packages/core/src/helper.ts');
    writeFiles(repo.dir, { 'packages/core/test/suite.test.ts': '// edited' });

    expect(worktreeChanges(repo.base, repo.dir).changes).toEqual([
      { path: 'packages/core/src/helper.ts', status: 'M' },
      { path: 'packages/core/src/index.ts', status: 'M' },
      { path: 'packages/core/test/suite.test.ts', status: 'M' },
    ]);
    expect(plan(repo)).toEqual([
      [
        'pnpm',
        'exec',
        'biome',
        'check',
        '--error-on-warnings',
        '--no-errors-on-unmatched',
        './packages/core/src/helper.ts',
        './packages/core/src/index.ts',
        './packages/core/test/suite.test.ts',
      ],
      coreBuild,
      ['pnpm', '--dir', 'packages/core', 'run', 'typecheck'],
      ['pnpm', 'exec', 'vitest', 'run', `--changed=${repo.base}`, '--passWithNoTests'],
      ...sharedChecks,
    ]);
  });

  it('narrows Python test modifications to that package', () => {
    const path = 'python/cli/tests/test_compare.py';
    const repo = repository({ 'python/cli/pyproject.toml': '', [path]: '' });
    writeFiles(repo.dir, { [path]: '# edited' });
    expect(plan(repo)).toEqual([
      ['uv', 'run', '--no-sync', 'ruff', 'check', `./${path}`],
      ['uv', 'run', '--no-sync', 'ruff', 'format', '--check', `./${path}`],
      ['uv', 'run', '--no-sync', 'mypy', 'python/cli/tests'],
      ['uv', 'run', '--no-sync', 'python', '-m', 'pytest', '-p', 'no:xdist', 'python/cli/tests'],
    ]);
  });

  it('runs the normal lanes and all event-schema checks for a spec change', () => {
    const path = 'spec/schemas/events.schema.json';
    const repo = repository({ [path]: '{}' });
    writeFiles(repo.dir, { [path]: '{"type":"object"}' });
    expect(plan(repo).slice(1)).toEqual([
      ['pnpm', 'build'],
      ['pnpm', 'typecheck'],
      ['pnpm', 'test'],
      ...sharedChecks,
      ['pnpm', 'test:contract'],
    ]);
  });

  it.each([
    ['docs/comparison.json', 'test'],
    ['examples/support-triage/history/saved.jsonl', 'test:typescript'],
    ['package.json', 'test'],
    ['scripts/doc-code-app/fake.ts', 'test:typescript'],
    ['scripts/doc-code-python/fake.py', 'test:python'],
    ['site/scripts/links.mjs', 'test:typescript'],
  ])('uses the normal lane and shared checks for %s', (path, lane) => {
    const repo = repository({ [path]: '' });
    writeFiles(repo.dir, { [path]: 'edited' });
    const steps = plan(repo);
    expect(steps).toContainEqual(['pnpm', lane]);
    expect(steps.slice(-3)).toEqual(sharedChecks);
  });

  it.each(['untracked', 'staged', 'committed'])(
    'runs the normal lane for an %s addition',
    (stage) => {
      const path = 'packages/core/test/added.test.ts';
      const repo = repository({ 'packages/core/package.json': '{}' });
      writeFiles(repo.dir, { [path]: '' });
      if (stage === 'staged') repo.git('add', path);
      if (stage === 'committed') repo.commit();
      expect(plan(repo).slice(1)).toEqual([
        ['pnpm', 'typecheck:typescript'],
        ['pnpm', 'test:typescript'],
      ]);
    },
  );

  it('runs the normal lane for a case-only rename', () => {
    const before = 'packages/core/src/index.ts';
    const after = 'packages/core/src/INDEX.ts';
    const repo = repository({ 'packages/core/package.json': '{}', [before]: 'export {};' });
    repo.git('config', 'core.ignorecase', 'true');
    repo.git('mv', before, 'packages/core/src/temp.ts');
    repo.git('mv', 'packages/core/src/temp.ts', after);
    expect(worktreeChanges(repo.base, repo.dir).changes).toEqual([
      { path: after, status: 'A' },
      { path: before, status: 'D' },
    ]);
    expect(plan(repo).slice(1)).toEqual([
      coreBuild,
      ['pnpm', 'typecheck:typescript'],
      ['pnpm', 'test:typescript'],
      ...sharedChecks,
    ]);
  });

  it('runs the normal lane for an unstaged case-only rename', () => {
    const before = 'packages/core/src/index.ts';
    const after = 'packages/core/src/INDEX.ts';
    const repo = repository({ 'packages/core/package.json': '{}', [before]: 'export {};' });
    repo.git('config', 'core.ignorecase', 'true');
    const temporary = join(repo.dir, 'packages/core/src/temp.ts');
    renameSync(join(repo.dir, before), temporary);
    renameSync(temporary, join(repo.dir, after));
    expect(worktreeChanges(repo.base, repo.dir).changes).toContainEqual({
      path: after,
      status: 'A',
    });
    expect(plan(repo)).toContainEqual(['pnpm', 'test:typescript']);
  });

  it.each([
    ['action/comment.mjs', 'typescript'],
    ['python/core/tests/test_read.py', 'python'],
  ])('runs the whole lane after deleting %s (%s)', (path, lane) => {
    const repo = repository({ [path]: '' });
    unlinkSync(join(repo.dir, path));
    expect(plan(repo)).toEqual([
      ['pnpm', `typecheck:${lane}`],
      ['pnpm', `test:${lane}`],
    ]);
  });

  it('runs the site tests in the TypeScript lane when a site module is deleted', () => {
    const path = 'site/scripts/navigation.mjs';
    const repo = repository({ [path]: '' });
    repo.git('rm', path);
    const result = runPlan(repo);
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(9);
    expect(result.stdout).toMatch(/pnpm test:typescript[\s\S]*child output/);
  });

  it('builds the changed workspaces before checking the combined API', () => {
    const core = 'packages/core/src/index.ts';
    const cli = 'packages/cli/src/index.ts';
    const repo = repository({
      [core]: '',
      [cli]: '',
      'packages/core/package.json': '{}',
      'packages/cli/package.json': '{}',
    });
    writeFiles(repo.dir, { [core]: 'export type Core = true;', [cli]: 'export type Cli = true;' });
    const steps = plan(repo);
    const build = steps.findIndex((step) => step.includes('build'));
    const api = steps.findIndex((step) => step.includes('check:api'));
    expect(build).toBeLessThan(api);
    expect(steps[build]).toEqual([
      'pnpm',
      '--filter',
      './packages/cli',
      '--filter',
      './packages/core',
      '--workspace-concurrency=1',
      'build',
    ]);
  });

  it('does no work on an empty diff and rejects a missing base', () => {
    const repo = repository();
    expect(plan(repo)).toEqual([]);
    expect(() => worktreeChanges('missing-ref', repo.dir)).toThrow(/missing-ref.*git fetch/);
  });

  it.each(['JavaScript', 'native'])(
    'prints the plan and stops at the first failed check with %s pnpm',
    (launcher) => {
      const repo = repository();
      writeFiles(repo.dir, { 'test-change.ts': '' });
      const result = runPlan(repo, launcher === 'native');
      expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(9);
      expect(result.stdout).toMatch(/biome check[\s\S]*pnpm test[\s\S]*child output/);
      expect(result.stdout.match(/child output/g)).toHaveLength(1);
    },
  );
});

it('uses the merge base on a PR and the two endpoints on a push', () => {
  const repo = repository();
  writeFiles(repo.dir, { 'python/one.py': 'recent base change' });
  const base = repo.commit();
  repo.git('checkout', '--detach', repo.base);
  writeFiles(repo.dir, { 'packages/one.ts': 'head change' });
  const head = repo.commit();
  expect(repo.scope(base, head)).toBe(typescript);
  expect(repo.scope(base, head, ['--push'])).toBe(both);
});

it('runs both lanes on an empty diff', () => {
  const repo = repository();
  expect(repo.scope(repo.base, repo.commit())).toBe(both);
});

it.each(['', '0'.repeat(40), 'missing-ref'])(
  'runs both lanes without a usable base (%s)',
  (base) => {
    const repo = repository();
    writeFiles(repo.dir, { 'python/one.py': 'only Python changed' });
    expect(repo.scope(base, repo.commit())).toBe(both);
  },
);

it('runs both lanes if there is no merge base', () => {
  const repo = repository();
  repo.git('checkout', '--orphan', 'unrelated');
  writeFiles(repo.dir, { 'python/one.py': 'only Python changed' });
  expect(repo.scope(repo.base, repo.commit())).toBe(both);
});

describe('scope selection in the workflow', () => {
  const workflow = readWorkflows().find(({ name }) => name === 'check.yml').workflow;
  const step = workflow.jobs.check.steps.find(({ id }) => id === 'scope');

  it.each([
    ['is missing', undefined],
    ['throws after emitting partial output', 'console.log("typescript=false"); throw Error();'],
    ['emits nothing', ''],
    ['emits malformed output', 'console.log("typescript=true");'],
    ['skips both lanes', 'console.log("typescript=false\\npython=false");'],
    ['selects Python only', 'console.log("typescript=false\\npython=true");', python],
    ['selects TypeScript only', 'console.log("typescript=true\\npython=false");', typescript],
    ['selects both lanes', 'console.log("typescript=true\\npython=true");'],
  ])('publishes valid outputs when the script %s', (_name, source, expected = both) => {
    const cwd = scratch('evalmany-workflow-scope-');
    if (source !== undefined) writeFiles(cwd, { 'scripts/ci-scope.mjs': source });
    execFileSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', step.run], {
      cwd,
      env: {
        ...process.env,
        GITHUB_OUTPUT: 'github-output',
        BASE_SHA: '',
        HEAD_SHA: '',
        RANGE: '',
      },
      stdio: 'pipe',
    });
    const outputs = readFileSync(join(cwd, 'github-output'), 'utf8').replaceAll('\r\n', '\n');
    expect(outputs).toBe(expected);
  });
});
