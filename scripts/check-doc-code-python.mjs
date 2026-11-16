// Type-checks the Python code blocks of the docs with `mypy --strict`, against the packages of this
// repository, so that an example that a reader copies type-checks. The docs are the guide, the
// migration notes and the README of each Python package (`pythonDocs`). Each ```python block is one
// module in a scratch folder. A name that the app of the reader defines (`model`, `conversation`) comes
// from `doc-code-python/doc_code_prelude.py`, and a module of the app (`from classify import classify`)
// is a file of that folder: the one place where a doc may use a name that no package exports. A block
// that cannot type-check (the API of another tool, a fragment) has the line
// `<!-- not type-checked: reason -->` above it. The check needs the Python workspace (`uv sync`).
//
// Python has no ambient names, so the check gives each block the names of the prelude that it uses and
// does not define. It reads the blocks once with no prelude, and mypy names each undefined name; the
// blocks then get `from doc_code_prelude import <those names>`, so that a block may define a name of
// the prelude itself, as a TypeScript block shadows a declared global. Each block file starts with a
// comment that sets two things for that file only, so that the library keeps the strict settings. A
// block may `await` at the top, as the fragment of a test body does. A block may leave a function
// untyped: the fixtures `run` and `score` of the pytest plugin have no public type, so a test that
// takes them cannot be typed, and the bodies of untyped functions are still checked.
// `doc-code-blocks.mjs` has what this check shares with the check of the TypeScript blocks, and
// `test/check-doc-code-python.test.mjs` feeds each rule a bad doc.
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { basename, delimiter, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFile } from './child-process.mjs';
import { clip, keptBlocks, listDocs, placeOf, slashes, writeBlocks } from './doc-code-blocks.mjs';

const repoRoot = join(import.meta.dirname, '..');

/**
 * The docs whose blocks are checked, as paths below `root`: the guide, the migration notes and the
 * README of each Python package (a new package is in the list at once).
 */
export const pythonDocs = (root = repoRoot) =>
  listDocs(root, { files: ['docs/guide.md', 'docs/migrating.md'], readmes: 'python' });

/**
 * A doc that may have no Python block, and whose blocks the check still type-checks: the migration
 * notes are about TypeScript. Every other doc must have a block that the check keeps.
 */
const OPTIONAL = ['docs/migrating.md'];

const LANGUAGES = ['python', 'py'];

/** The folder of the prelude, below the root, and the module in it that lists the names. */
const PRELUDE_DIR = 'scripts/doc-code-python';
const PRELUDE = 'doc_code_prelude';

/** The lines that each file has before the code of its block: the comment for mypy, the import. */
const HEADER_LINES = 2;
const HEADER_COMMENT =
  '# mypy: allow-untyped-defs, allow-incomplete-defs, disable-error-code="top-level-await"';

/**
 * The flags of both runs. The settings of the repository come from `pyproject.toml` (`[tool.mypy]`:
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

/** The codes for a name or a module that nothing provides: the app of the reader may define it. */
const NEEDS_PRELUDE = new Set(['name-defined', 'import-not-found', 'import']);

/** The exit codes with which mypy ends when it finds errors, and when a blocking error (syntax) stops it. */
const MYPY_ERROR_EXITS = [1, 2];

/** The command that runs mypy in the environment that `uv sync` made, without installing anything. */
const MYPY = { label: 'mypy', command: 'uv', args: ['run', '--no-sync', 'mypy'] };

/**
 * The names that the prelude offers: the list `__all__` of its module. A name that it only defines or
 * imports is not offered, and the list stays the one place that says what a doc may assume.
 */
function preludeNames(prelude) {
  const source = readFileSync(join(prelude, `${PRELUDE}.py`), 'utf8');
  const list = /^__all__\s*=\s*\[([^\]]*)\]/m.exec(source)?.[1];
  if (list === undefined)
    throw new Error(`${slashes(prelude)}/${PRELUDE}.py: found no __all__ list`);
  return [...list.matchAll(/["']([A-Za-z_]\w*)["']/g)].map((match) => match[1]);
}

/**
 * Runs mypy on `files`. It returns the errors (the `error:` lines), how mypy failed (`undefined`
 * when it exited with 0), whether it `crashed` (it ended in another way than with the exit code 1 or
 * 2 that mypy has for errors: a crash, a kill, a signal, the time limit), and what it printed. A
 * run can fail with no error at all, and it can print errors and then crash: neither has checked the
 * blocks.
 */
function runMypy({ mypy, root, scratch, prelude, files, timeoutMs }) {
  const path = [scratch, prelude, process.env.MYPYPATH].filter(Boolean).join(delimiter);
  // UTF-8, so that a message with a quote or a name outside ASCII reads the same on every system.
  const env = { ...process.env, MYPYPATH: path, PYTHONUTF8: '1' };
  const limit = timeoutMs === undefined ? {} : { timeout: timeoutMs };
  let text = '';
  let failure;
  let crashed = false;
  try {
    execFile(mypy.command, [...mypy.args, ...FLAGS, ...files], {
      cwd: root,
      env,
      encoding: 'utf8',
      stdio: 'pipe',
      ...limit,
    });
  } catch (error) {
    text = `${error.stdout ?? ''}${error.stderr ?? ''}`;
    // No exit code (a number) means that a signal or the time limit ended mypy.
    const exited = typeof error.status === 'number';
    failure = exited
      ? `exited with ${error.status}`
      : `was stopped (${error.code ?? error.signal})`;
    crashed = !(exited && MYPY_ERROR_EXITS.includes(error.status));
  }
  const errors = [];
  for (const line of text.split(/\r?\n/)) {
    // `file:line:column: error: text  [code]`; a note after it is left out.
    const match = /^(.+?):(\d+):\d+: error: (.*?)(?: {2}\[([\w-]+)\])?$/.exec(line);
    if (match)
      errors.push({ at: match[1], line: Number(match[2]), text: match[3], code: match[4] });
  }
  return { errors, failure, crashed, text };
}

/** Why mypy checked nothing, or `undefined`. The rule of `compilerFailure` in `check-doc-code.mjs`. */
function mypyFailure(mypy, { errors, failure, crashed, text }) {
  if (!crashed && (failure === undefined || errors.length > 0)) return undefined;
  const named = errors.length === 0 ? ' and named no error' : ', so its errors do not count';
  const hint = errors.length === 0 ? ' (`uv sync` installs mypy)' : '';
  return `${mypy.label} ${failure}${named}${hint}: ${clip(text.trim()) || '(no output)'}`;
}

/**
 * The names of the prelude that each block uses and does not define, as `{ file: [names] }`: mypy
 * calls such a name undefined when it reads the block alone.
 */
function namesNeeded(errors, offered) {
  const needed = {};
  for (const { at, text, code } of errors) {
    const name = /^Name "(\w+)" is not defined$/.exec(text)?.[1];
    if (code !== 'name-defined' || name === undefined || !offered.includes(name)) continue;
    const file = basename(slashes(at));
    needed[file] = [...new Set([...(needed[file] ?? []), name])].sort();
  }
  return needed;
}

/** An error as `{ where, rank, text }`: see `locate` in `check-doc-code.mjs`. */
function locate({ at, line, text, code }, blocks, docs, root) {
  const hint = NEEDS_PRELUDE.has(code)
    ? ` (a name of the reader's app goes in ${PRELUDE_DIR})`
    : '';
  const message = `${code === undefined ? '' : `${code}: `}${text}${hint}`;
  const place = placeOf(basename(slashes(at)), line - HEADER_LINES, blocks, docs);
  if (place) return { ...place, text: message };
  const file = slashes(relative(root, resolve(root, at))).replace(/^(\.\.\/)+/, '');
  return { where: `${file}:${line}`, rank: Number.MAX_SAFE_INTEGER, text: message };
}

/** The file for a block: the header (the comment, then the import of its names), and its code. */
function fileText({ code }, names) {
  const imports = names.length > 0 ? `from ${PRELUDE} import ${names.join(', ')}` : '';
  return `${HEADER_COMMENT}\n${imports}\n${code}\n`;
}

/**
 * What mypy finds in the blocks `kept` in `scratch`, one text for each problem. The first run reads
 * the blocks alone, to learn which names of the prelude each one needs; the second reads them with
 * those names.
 */
function mypyProblems({ kept, docs, ...settings }) {
  const { scratch, mypy, prelude, root } = settings;
  const offered = preludeNames(prelude);
  const files = kept.map((block) => join(scratch, block.name));
  writeBlocks(scratch, kept, (block) => fileText(block, []));
  const first = runMypy({ ...settings, files });
  const stopped = mypyFailure(mypy, first);
  if (stopped !== undefined) return [stopped];
  const needed = namesNeeded(first.errors, offered);
  writeBlocks(scratch, kept, (block) => fileText(block, needed[block.name] ?? []));
  const second = runMypy({ ...settings, files });
  const failure = mypyFailure(mypy, second);
  if (failure !== undefined) return [failure];
  return second.errors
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
  prelude = join(root, PRELUDE_DIR),
  mypy = MYPY,
  timeoutMs,
} = {}) {
  const { kept, problems } = keptBlocks({
    sources,
    languages: LANGUAGES,
    label: 'Python',
    optional: OPTIONAL,
    fileName: (number) => `block_${number}.py`,
  });
  // Mypy has nothing to read without a block, and the problems say why.
  if (kept.length === 0) return problems;
  const cache = join(root, 'node_modules', '.cache');
  mkdirSync(cache, { recursive: true });
  const scratch = mkdtempSync(join(cache, 'doc-code-python-'));
  try {
    const docs = Object.keys(sources);
    const found = mypyProblems({ kept, docs, root, scratch, prelude, mypy, timeoutMs });
    return [...problems, ...found];
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const problems = pythonDocCodeProblems();
  for (const text of problems) console.log(`✗ ${text}`);
  if (problems.length === 0) console.log('✓ every Python block of the docs type-checks');
  process.exitCode = problems.length > 0 ? 1 : 0;
}
