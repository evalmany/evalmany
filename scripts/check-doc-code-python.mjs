// Type-checks the Python code blocks of the docs with `mypy --strict`, against the packages of this
// repository, so that an example that a reader copies type-checks. The docs are the guide, the
// migration notes, the contracts of `spec/`, and the README of each Python package and each example
// (`pythonDocs`). Each ```python block is one module in a scratch folder, checked as `pnpm
// typecheck` checks the library: every function has types, and `await` is inside an `async def`
// function. A test that takes the fixtures `eval_run` and `eval_score` annotates them with the
// types of `trialkit.pytest`, and a script runs its coroutine with `asyncio.run`. Import app
// modules from `doc-code-python/`. A block that cannot type-check (the API of another tool, a
// fragment) has `<!-- not type-checked: reason -->` above it. Run `pnpm sync:replay-sdks` to fill the
// cache for the offline check.
//
// `doc-code-blocks.mjs` has what this check shares with the check of the TypeScript blocks, and
// `test/check-doc-code-python.test.mjs` feeds each rule a bad doc.
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { basename, delimiter, join, relative, resolve } from 'node:path';
import { execFile } from './child-process.mjs';
import { describeToolFailure, toolExit } from './compilers.mjs';
import {
  keptBlocks,
  listDocs,
  placeOf,
  referenceDocs,
  slashes,
  writeBlocks,
} from './doc-code-blocks.mjs';

const repoRoot = join(import.meta.dirname, '..');

/**
 * The docs whose blocks are checked, as paths below `root`: the guide, the migration notes, the
 * contracts of `spec/`, and the README of each Python package and each example (a new one is in the
 * list at once).
 */
export const pythonDocs = (root = repoRoot) =>
  listDocs(root, {
    files: ['docs/guide.md', 'docs/migrating.md'],
    markdown: ['spec'],
    readmes: ['python', 'examples'],
  });

/**
 * A doc that may have no Python block, and whose blocks the check still type-checks: the migration
 * notes are about TypeScript, and `referenceDocs` show data and commands. Every other doc must have
 * a block that the check keeps.
 */
const OPTIONAL = ['docs/migrating.md'];

const LANGUAGES = ['python', 'py'];

/** The folder containing imported modules of the reader's app, below the root. */
const APP = 'scripts/doc-code-python';

/**
 * The settings of the repository come from `pyproject.toml` (`[tool.mypy]`:
 * strict, Python 3.11, the source folders of the packages), so the library is checked as `pnpm
 * typecheck` checks it, and the cache of `.mypy_cache` serves both.
 */
const FLAGS = [
  '--strict',
  '--no-pretty',
  '--no-color-output',
  '--no-error-summary',
  '--show-error-codes',
  '--show-column-numbers',
];

const MYPY = {
  label: 'mypy',
  command: 'uv',
  args: [
    'run',
    '--offline',
    '--isolated',
    '--locked',
    '--all-packages',
    '--group',
    'replay-httpx2-current',
    'mypy',
  ],
};

/**
 * Runs mypy on `files`. It returns the errors (the `error:` lines), how mypy failed (`undefined`
 * when it exited with 0), whether it `crashed` (it ended in another way than with the exit code 1 or
 * 2 that mypy has for errors: a crash, a kill, a signal, the time limit), and what it printed. A
 * run can fail with no error at all, and it can print errors and then crash: neither has checked the
 * blocks.
 */
function runMypy({ mypy, root, scratch, app, files, timeoutMs }) {
  const path = [scratch, app, process.env.MYPYPATH].filter(Boolean).join(delimiter);
  // UTF-8, so that a message with a quote or a name outside ASCII reads the same on every system.
  const env = { ...process.env, MYPYPATH: path, PYTHONUTF8: '1' };
  const limit = timeoutMs === undefined ? {} : { timeout: timeoutMs };
  let result = { text: '', failure: undefined, crashed: false };
  try {
    execFile(mypy.command, [...mypy.args, ...FLAGS, ...files], {
      cwd: root,
      env,
      encoding: 'utf8',
      stdio: 'pipe',
      ...limit,
    });
  } catch (error) {
    result = toolExit(error);
  }
  const errors = [];
  for (const line of result.text.split(/\r?\n/)) {
    // `file:line:column: error: text  [code]`; a note after it is left out.
    const match = /^(.+?):(\d+):\d+: error: (.*?)(?: {2}\[([\w-]+)\])?$/.exec(line);
    if (match)
      errors.push({ at: match[1], line: Number(match[2]), text: match[3], code: match[4] });
  }
  return { errors, ...result };
}

function mypyFailure(mypy, result) {
  return describeToolFailure({
    ...result,
    found: result.errors.length,
    label: mypy.label,
    hint: ' (if the uv SDK cache is missing, run `pnpm sync:replay-sdks`)',
  });
}

/** An error as `{ where, rank, text }`: see `locate` in `check-doc-code.mjs`. */
function locate({ at, line, text, code }, blocks, docs, root) {
  const hint = code === 'import-not-found' ? ` (declare imported app modules in ${APP}/)` : '';
  const message = `${code === undefined ? '' : `${code}: `}${text}${hint}`;
  const place = placeOf(basename(slashes(at)), line, blocks, docs);
  if (place) return { ...place, text: message };
  const file = slashes(relative(root, resolve(root, at))).replace(/^(\.\.\/)+/, '');
  return { where: `${file}:${line}`, rank: Number.MAX_SAFE_INTEGER, text: message };
}

/** What mypy finds in the blocks `kept` in `scratch`, one text for each problem. */
function mypyProblems({ kept, docs, ...settings }) {
  const { scratch, mypy, root } = settings;
  const files = kept.map((block) => join(scratch, block.name));
  writeBlocks(scratch, kept, ({ code }) => `${code}\n`);
  const result = runMypy({ ...settings, files });
  const failure = mypyFailure(mypy, result);
  if (failure !== undefined) return [failure];
  return result.errors
    .map((error) => locate(error, kept, docs, root))
    .sort((a, b) => a.rank - b.rank)
    .map(({ where, text }) => `${where}: ${text}`);
}

/**
 * What stops the Python blocks of the docs from type-checking, one text for each problem. `sources`
 * is `{ file: text }`, the docs to check (by default the files of `pythonDocs`, read from `root`).
 * `prelude` is the folder of the prelude, `mypy` the command that runs it (`{ label, command,
 * args }`) and `timeoutMs` its time limit: they are for a test.
 */
export function pythonDocCodeProblems({
  root = repoRoot,
  sources = Object.fromEntries(
    pythonDocs(root).map((doc) => [doc, readFileSync(join(root, doc), 'utf8')]),
  ),
  app = join(root, APP),
  mypy = MYPY,
  timeoutMs,
} = {}) {
  const { kept, problems } = keptBlocks({
    sources,
    languages: LANGUAGES,
    label: 'Python',
    optional: [...OPTIONAL, ...referenceDocs(Object.keys(sources))],
    fileName: (number) => `block_${number}.py`,
  });
  // Mypy has nothing to read without a block, and the problems say why.
  if (kept.length === 0) return problems;
  const cache = join(root, 'node_modules', '.cache');
  mkdirSync(cache, { recursive: true });
  const scratch = mkdtempSync(join(cache, 'doc-code-python-'));
  try {
    const docs = Object.keys(sources);
    const found = mypyProblems({ kept, docs, root, scratch, app, mypy, timeoutMs });
    return [...problems, ...found];
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const problems = pythonDocCodeProblems();
  for (const text of problems) console.log(`✗ ${text}`);
  if (problems.length === 0) console.log('✓ every Python block of the docs type-checks');
  process.exitCode = problems.length > 0 ? 1 : 0;
}
