// Checks which test files `vitest run --changed` selects in examples/support-triage, for the changes
// that the example's guide talks about. A selection that is too wide reruns evals for nothing. One
// that is too narrow lets a regression through unrun: a prompt change that skips the eval is the
// worst case.
//
//   node scripts/changed-check.mjs
//
// Vitest finds the changed files with Git, so the script never touches this working tree (its
// uncommitted work would count as changes). It copies the example into a temporary Git repository
// with the same layout, commits the copy, and then edits one file at a time. After each edit it
// compares what `vitest list --changed HEAD` prints with the lists below. The copy links the
// `node_modules` of the example, so Vitest resolves the same packages. The script needs Git and the
// installed dependencies of the example, nothing else. A shallow clone is fine: it reads no history.
//
// When you add a test file, or an import that changes which tests reach a file, update the lists.
import { spawnSync } from 'node:child_process';
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

const root = join(import.meta.dirname, '..');
const EXAMPLE = 'examples/support-triage';
const exampleDir = join(root, EXAMPLE);
/** A healthy `vitest list` takes about a second. Vite and Vitest run in it, so allow some slack. */
const VITEST_TIMEOUT_MS = 60_000;
/** Generated, or not part of the module graph: the copy leaves them out. */
const NOT_COPIED = new Set([
  'node_modules',
  'eval-results',
  'history-sample',
  'trialkit-report.html',
  // The recordings are the bulk of the example (~900 KB of JSON) and no module imports one, so
  // `vitest list` never reads them. The change rows below still edit a cassette, so
  // `createRepository` writes an empty file where the copy skipped one.
  'evals/cassettes',
]);

/** Whether the copy of the example leaves out the path `relativePath` (either separator). */
export const notCopied = (relativePath) => {
  const path = relativePath.split(sep).join('/');
  return [...NOT_COPIED].some((name) => path === name || path.startsWith(`${name}/`));
};

// A test file is `[<project>] <path>`, as `vitest list --filesOnly` shows it. The lists cover the
// projects that `pnpm test` runs (`unit` and `replay`): see `testProjects`.
const everything = [
  '[replay] evals/summary-judge.calibration.test.ts',
  '[replay] evals/triage.blackbox.test.ts',
  '[replay] evals/triage.eval.test.ts',
  '[unit] test/blackbox.test.ts',
  '[unit] test/eval.test.ts',
  '[unit] test/server.test.ts',
  '[unit] test/triage.test.ts',
];

/** Each change edits `file`, and then `vitest run --changed` must run `selects`. */
export const changes = [
  { name: 'a documentation change', file: 'README.md', selects: [] },
  // The step imports the prompt, so every test that reaches the step reruns: the unit tests and
  // all the evals. This is what `--changed` is for.
  { name: 'a prompt change', file: 'src/triage.ts', selects: everything },
  // The eval imports the dataset, it does not read it from disk. So both evals, the calibration and
  // the tests of the eval wiring rerun. The unit tests of the step, the cassette and the service do not.
  {
    name: 'a dataset change',
    file: 'evals/tickets.json',
    selects: [
      '[replay] evals/summary-judge.calibration.test.ts',
      '[replay] evals/triage.blackbox.test.ts',
      '[replay] evals/triage.eval.test.ts',
      '[unit] test/blackbox.test.ts',
      '[unit] test/eval.test.ts',
    ],
  },
  // The eval definition is imported by both evals, the calibration and the tests of the eval wiring.
  // The unit tests of the step, the cassette and the service do not reach it.
  {
    name: 'a change to the eval definition',
    file: 'evals/triage.eval.ts',
    selects: [
      '[replay] evals/summary-judge.calibration.test.ts',
      '[replay] evals/triage.blackbox.test.ts',
      '[replay] evals/triage.eval.test.ts',
      '[unit] test/blackbox.test.ts',
      '[unit] test/eval.test.ts',
    ],
  },
  // Eval setup and unit tests import model code. The service imports only types.
  {
    name: 'a change to the model code',
    file: 'src/model.ts',
    selects: [
      '[replay] evals/summary-judge.calibration.test.ts',
      '[replay] evals/triage.blackbox.test.ts',
      '[replay] evals/triage.eval.test.ts',
      '[unit] test/eval.test.ts',
      '[unit] test/triage.test.ts',
    ],
  },
  // `evals/calibration.ts` imports the labels. The calibration test and the tests of the eval wiring import it.
  {
    name: 'a change to the judge labels',
    file: 'evals/summary-labels.json',
    selects: ['[replay] evals/summary-judge.calibration.test.ts', '[unit] test/eval.test.ts'],
  },
  {
    name: 'a unit test change',
    file: 'test/triage.test.ts',
    selects: ['[unit] test/triage.test.ts'],
  },
  // The component eval calls the step, not the service, so it does not rerun.
  {
    name: 'a change to the HTTP service',
    file: 'src/server.ts',
    selects: [
      '[replay] evals/triage.blackbox.test.ts',
      '[unit] test/blackbox.test.ts',
      '[unit] test/server.test.ts',
    ],
  },
  // A test reads a recording from disk when it runs. Vitest sees imports only, so a new recording
  // selects nothing: run `pnpm test` after `pnpm record`.
  { name: 'a new recording', file: 'evals/cassettes/calibration.json', selects: [] },
  // Vitest reruns everything when its configuration changes.
  { name: 'a change to the Vitest configuration', file: 'vitest.config.ts', selects: everything },
];

/** The folder of the copy: `main` makes it, and `cleanUp` removes it. */
let workDir;
/** The links to the real `node_modules` that the copy holds: `cleanUp` removes them first. */
const links = [];
/** The environment of the child processes. */
let childEnv;

function main() {
  workDir = mkdtempSync(join(realpathSync.native(tmpdir()), 'trialkit-changed-'));
  process.on('exit', cleanUp);
  process.on('SIGINT', () => process.exit(130));
  process.on('SIGTERM', () => process.exit(143));

  // Git and Vitest (which calls Git) must work in the copy, and only there. A Git hook that runs
  // this script sets `GIT_DIR` and `GIT_INDEX_FILE`, which would send every command to this
  // repository. So the child processes get no `GIT_*` variable of the caller, and no Git settings of
  // the person who runs the check (autocrlf, a global ignore file, signing, hooks).
  const gitConfig = join(workDir, 'gitconfig');
  writeFileSync(gitConfig, '');
  childEnv = {
    ...Object.fromEntries(
      Object.entries(process.env).filter(([name]) => !name.toUpperCase().startsWith('GIT_')),
    ),
    GIT_CONFIG_GLOBAL: gitConfig,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'trialkit',
    GIT_AUTHOR_EMAIL: 'trialkit@example.invalid',
    GIT_COMMITTER_NAME: 'trialkit',
    GIT_COMMITTER_EMAIL: 'trialkit@example.invalid',
  };

  const started = performance.now();
  const problems = [];
  try {
    const { copy } = createRepository();
    const run = { copy, vitest: vitestScript(), projects: testProjects() };
    for (const change of changes) problems.push(...checkChange(change, run));
  } catch (error) {
    problems.push(error instanceof Error ? error.message : String(error));
  }

  for (const problem of problems) console.log(`✗ ${problem}`);
  if (problems.length === 0) {
    const seconds = ((performance.now() - started) / 1000).toFixed(1);
    console.log(
      `✓ vitest --changed selects the expected tests for ${changes.length} changes (${seconds} s)`,
    );
  }
  process.exitCode = problems.length > 0 ? 1 : 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) main();

/** Copies the example into a new Git repository, links its dependencies and commits. */
function createRepository() {
  const repo = join(workDir, 'repo');
  const copy = join(repo, EXAMPLE);
  mkdirSync(repo);
  git(repo, 'init', '-q', '--initial-branch=main');
  // The links are not part of the example: they must not count as changes.
  appendFileSync(join(repo, '.git', 'info', 'exclude'), 'node_modules/\n');

  // tsconfig.json extends the base file of the repository root, and Vite reads it for each module.
  cpSync(join(root, 'tsconfig.base.json'), join(repo, 'tsconfig.base.json'));
  cpSync(exampleDir, copy, {
    recursive: true,
    filter: (source) => !notCopied(relative(exampleDir, source)),
  });
  // A change may edit a file the copy left out (a cassette payload). Git sees a change only for a
  // tracked file, so the copy makes an empty one; `vitest list` reads the module graph, not the
  // bytes. A path the example does not have is still a mistake: `checkChange` reports it.
  for (const { file } of changes) {
    const path = join(copy, file);
    if (notCopied(file) && existsSync(join(exampleDir, file)) && !existsSync(path)) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, '');
    }
  }
  linkDependencies(copy);

  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'the example, unchanged');
  return { repo, copy };
}

/**
 * Vitest resolves the imports of the example from its `node_modules`. The links point at the real
 * directories, so the copy needs no install. An entry that starts with a dot is a cache (`.vite`):
 * the copy makes its own.
 */
function linkDependencies(copy) {
  const source = join(exampleDir, 'node_modules');
  let entries;
  try {
    entries = readdirSync(source);
  } catch {
    throw new Error(`${EXAMPLE}/node_modules is missing: run pnpm install`);
  }
  const target = join(copy, 'node_modules');
  mkdirSync(target);
  for (const entry of entries.filter((name) => !name.startsWith('.'))) {
    const real = realpathSync.native(join(source, entry));
    // A junction needs no privilege on Windows. Elsewhere it is an ordinary symbolic link.
    if (!statSync(real).isDirectory()) continue;
    const link = join(target, entry);
    symlinkSync(real, link, 'junction');
    links.push(link);
  }
}

/** The script of the example's own Vitest, which Node.js runs with no shell. */
function vitestScript() {
  const require = createRequire(join(exampleDir, 'package.json'));
  let manifest;
  try {
    manifest = require.resolve('vitest/package.json');
  } catch {
    throw new Error(`vitest is not installed for ${EXAMPLE}: run pnpm install`);
  }
  const { bin } = JSON.parse(readFileSync(manifest, 'utf8'));
  return join(dirname(manifest), typeof bin === 'string' ? bin : bin.vitest);
}

/** The projects that `pnpm test` runs, so that this check follows that script. */
function testProjects() {
  const { scripts } = JSON.parse(readFileSync(join(exampleDir, 'package.json'), 'utf8'));
  return [...scripts.test.matchAll(/--project\s+(\S+)/g)].flatMap(([, name]) => [
    '--project',
    name,
  ]);
}

/** Edits `file`, asks Vitest which tests the edit selects, and puts the file back. Returns the problems. */
function checkChange({ name, file, selects }, { copy, vitest, projects }) {
  const path = join(copy, file);
  let original;
  try {
    original = readFileSync(path);
  } catch {
    return [
      `${name}: ${EXAMPLE}/${file} does not exist; update the list in scripts/changed-check.mjs`,
    ];
  }
  const at = performance.now();
  let selected;
  // One more line break is a change for Git, and it keeps a TypeScript or JSON file valid.
  appendFileSync(path, '\n');
  try {
    selected = listChanged(copy, vitest, projects);
  } catch (error) {
    return [`${name}: ${error.message}`];
  } finally {
    writeFileSync(path, original);
  }

  const problems = selectionProblems({ name, file }, selected, selects);
  if (problems.length === 0) {
    console.log(
      `✓ ${name}: ${selected.length} test files (${Math.round(performance.now() - at)} ms)`,
    );
  }
  return problems;
}

/**
 * What `vitest --changed` selected against what it must select for the change `{ name, file }`:
 * the problem and the differences, or nothing. `selected` and `selects` are lists of `[project] path`.
 */
export function selectionProblems({ name, file }, selected, selects) {
  const expected = [...selects].sort();
  const missing = expected.filter((test) => !selected.includes(test));
  const unexpected = selected.filter((test) => !expected.includes(test));
  if (missing.length + unexpected.length === 0) return [];
  return [
    `${name} (${EXAMPLE}/${file}): vitest --changed selected the wrong tests`,
    ...missing.map((test) => `    missing:    ${test}`),
    ...unexpected.map((test) => `    unexpected: ${test}`),
  ];
}

/**
 * `vitest list --changed HEAD`: the sorted `[project] path` of each test file that it selects. It
 * throws when Vitest does not finish, exits with an error, or prints no JSON: a Vitest that crashed
 * must not read as "no test selected", which is the right answer for a change to the docs.
 */
export function listChanged(copy, vitest, projects, spawn = spawnSync) {
  const args = [vitest, 'list', '--changed', 'HEAD', '--filesOnly', '--json', ...projects];
  const result = spawn(process.execPath, args, {
    cwd: copy,
    encoding: 'utf8',
    env: childEnv,
    timeout: VITEST_TIMEOUT_MS,
  });
  if (result.error) throw new Error(`vitest list did not finish: ${result.error.message}`);
  if (result.status !== 0)
    throw new Error(`vitest list exited with ${result.status}:\n${result.stderr}`);
  let files;
  try {
    files = JSON.parse(result.stdout);
  } catch {
    throw new Error(`vitest list printed no JSON:\n${result.stdout}${result.stderr}`);
  }
  return files
    .map(({ file, projectName }) => `[${projectName}] ${relative(copy, file).split(sep).join('/')}`)
    .sort();
}

function git(cwd, ...args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', env: childEnv });
  if (result.error) throw new Error(`git did not run: ${result.error.message}`);
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed:\n${result.stderr}`);
  return result.stdout;
}

/** Removes the copy. The links go first, so that nothing can reach the real `node_modules`. */
function cleanUp() {
  for (const link of links) rmSync(link, { force: true });
  rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
