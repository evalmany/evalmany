// Locks the public API of each published package in a snapshot under `api/`, so that an export
// change that nobody meant fails a check.
//
//   node scripts/api-surface.mjs           write the snapshots (pnpm api:update)
//   node scripts/api-surface.mjs --check   exit 1 and print a diff for each package whose API
//                                          changed (pnpm check:api; run after `pnpm build`)
//
// TypeScript: `api/npm/<package>.txt` holds every declaration file that the `exports` map reaches
// (the ESM and the CommonJS `types` targets, and each file that they import within the package),
// so a type-only export, a local option type and a CommonJS difference all show in a diff. Python:
// `api/python/<distribution>.txt` holds the stubs that mypy's `stubgen` makes from the source of
// the distribution (`api-surface.py`). Both drop comments and blank lines and have LF line ends, so
// only a change of the API changes a snapshot.
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, posix, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript-5.4';
import { execFile } from './child-process.mjs';
import { publishedPackages } from './published-packages.mjs';

const SNAPSHOTS = 'api';
const REPOSITORY = fileURLToPath(new URL('..', import.meta.url));
const PYTHON_SCRIPT = fileURLToPath(new URL('api-surface.py', import.meta.url));

/** The file name of a snapshot: `@trialkit/core` is `trialkit-core`. */
function fileName(name) {
  return `${name.replace(/^@/, '').replace('/', '-')}.txt`;
}

/**
 * Each `types` file in the `exports` map, with its subpath and the condition that names it
 * (`import.types`, `require.types`, `types`). A file is a path relative to the package.
 */
function typesMap(exports) {
  const found = [];
  const visit = (value, subpath, condition) => {
    if (typeof value !== 'object' || value === null) return;
    for (const [key, child] of Object.entries(value)) {
      const path = condition === '' ? key : `${condition}.${key}`;
      if (key === 'types' && typeof child === 'string') {
        found.push({ subpath, condition: path, file: posix.normalize(child) });
      } else visit(child, subpath, path);
    }
  };
  for (const [subpath, conditions] of Object.entries(exports)) {
    if (subpath !== './package.json') visit(conditions, subpath, '');
  }
  return found;
}

const DECLARATION = /\.d\.[cm]?ts$/;
const DECLARATION_OF = { '.js': '.d.ts', '.cjs': '.d.cts', '.mjs': '.d.mts' };

/**
 * The declaration file that a relative import names: `./a.js` is `./a.d.ts`, `./a.cjs` is
 * `./a.d.cts` and `./a.mjs` is `./a.d.mts`. NodeNext needs the extension, so an import without
 * one is an error, not a guess. It never names JavaScript.
 */
function declarationFor(dir, from, specifier) {
  const base = posix.join(posix.dirname(from), specifier);
  const extension = Object.keys(DECLARATION_OF).find((ending) => base.endsWith(ending));
  if (!DECLARATION.test(base) && extension === undefined) {
    throw new Error(
      `${from} imports ${specifier} without an extension: write .js, .cjs or .mjs (the index of a folder is ./folder/index.js)`,
    );
  }
  const file = extension ? `${base.slice(0, -extension.length)}${DECLARATION_OF[extension]}` : base;
  const path = join(dir, file);
  if (!(existsSync(path) && statSync(path).isFile())) {
    throw new Error(`${from} imports ${specifier}, which has no declaration file`);
  }
  return file;
}

/** The declaration files of a package that its `exports` reach, by relative path. */
function declarationFiles(dir, pkg) {
  const files = new Map();
  const queue = typesMap(pkg.exports).map(({ file }) => file);
  for (const file of queue) {
    if (files.has(file)) continue;
    const path = join(dir, file);
    if (!existsSync(path)) throw new Error(`${pkg.name}: ${file} is missing: run pnpm build`);
    const text = readFileSync(path, 'utf8');
    files.set(file, text);
    const { importedFiles, referencedFiles } = ts.preProcessFile(text, true, true);
    for (const { fileName: specifier } of [...importedFiles, ...referencedFiles]) {
      if (specifier.startsWith('.')) queue.push(declarationFor(dir, file, specifier));
    }
  }
  return files;
}

/**
 * The text of a declaration file without comments (and so without a source map line), and without
 * trailing spaces or blank lines. The whitespace inside a string or a template literal stays, as
 * the scanner reads a literal as one token.
 */
function cleanText(declarationText) {
  const scanner = ts.createScanner(
    ts.ScriptTarget.Latest,
    false,
    ts.LanguageVariant.Standard,
    declarationText.replaceAll('\r\n', '\n'),
  );
  const comment = [ts.SyntaxKind.SingleLineCommentTrivia, ts.SyntaxKind.MultiLineCommentTrivia];
  const braces = [];
  const lines = [];
  let line = '';
  const endLine = () => {
    if (line.trim() !== '') lines.push(line.trimEnd());
    line = '';
  };
  for (let token = scanner.scan(); token !== ts.SyntaxKind.EndOfFileToken; token = scanner.scan()) {
    if (comment.includes(token)) continue;
    if (token === ts.SyntaxKind.NewLineTrivia) {
      endLine();
      continue;
    }
    if (token === ts.SyntaxKind.OpenBraceToken) braces.push(false);
    else if (token === ts.SyntaxKind.TemplateHead) braces.push(true);
    else if (token === ts.SyntaxKind.CloseBraceToken && braces.pop()) {
      // The `}` of a `${...}` in a template literal type goes on with the template.
      if (scanner.reScanTemplateToken(false) === ts.SyntaxKind.TemplateMiddle) braces.push(true);
    }
    line += scanner.getTokenText();
  }
  endLine();
  return lines.join('\n');
}

/** The name that a top-level statement declares, or undefined for an import or an export list. */
function declaredName(node) {
  const declaration = node.declarationList?.declarations[0] ?? node;
  return declaration.name?.text;
}

/**
 * The statements of a declaration file in order of their names, without comments, blank lines or
 * trailing spaces. Statements of one name (overloads, an interface and a value) keep their order.
 */
function normalizedDeclarations(declarationText) {
  const clean = cleanText(declarationText);
  const source = ts.createSourceFile('file.d.ts', clean, ts.ScriptTarget.Latest);
  return source.statements
    .map((node) => {
      const body = clean.slice(node.getStart(source), node.end);
      return { key: declaredName(node) ?? `\0${body}`, body };
    })
    .sort(compareKeys)
    .map(({ body }) => body);
}

function compareKeys(a, b) {
  if (a.key === b.key) return 0;
  return a.key < b.key ? -1 : 1;
}

/** The snapshot of one TypeScript package, read from its built declarations. */
export function npmSnapshot(dir, pkg) {
  const files = declarationFiles(dir, pkg);
  const lines = [`# ${pkg.name}`];
  if (pkg.bin) lines.push('', `bin: ${Object.keys(pkg.bin).sort().join(', ')}`);
  const mapped = typesMap(pkg.exports).map(
    ({ subpath, condition, file }) => `${subpath} ${condition}: ${file}`,
  );
  lines.push('', 'exports:', ...mapped.sort());
  for (const file of [...files.keys()].sort()) {
    lines.push('', `=== ${file} ===`, ...normalizedDeclarations(files.get(file)));
  }
  return `${lines.join('\n')}\n`;
}

/** The snapshots of the published TypeScript packages, by path under `api/`. */
export function npmSnapshots(root) {
  return new Map(
    publishedPackages(root).map(({ dir, pkg }) => [
      `${SNAPSHOTS}/npm/${fileName(pkg.name)}`,
      npmSnapshot(dir, pkg),
    ]),
  );
}

/** The snapshots of the Python distributions, by path under `api/`. */
export function pythonSnapshots(root) {
  const stdout = execFile(
    'uv',
    ['run', '--no-sync', '--project', REPOSITORY, 'python', PYTHON_SCRIPT, root],
    {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      stdio: 'pipe',
    },
  );
  return new Map(
    Object.entries(JSON.parse(stdout)).map(([name, text]) => [
      `${SNAPSHOTS}/python/${fileName(name)}`,
      text,
    ]),
  );
}

/** The snapshot files on disk, by path under `api/`. */
function snapshotFiles(root) {
  const files = new Map();
  const base = join(root, SNAPSHOTS);
  if (!existsSync(base)) return files;
  for (const path of readdirSync(base, { recursive: true })) {
    if (path.endsWith('.txt')) {
      files.set(`${SNAPSHOTS}/${path.replaceAll('\\', '/')}`, join(base, path));
    }
  }
  return files;
}

/** The lines of a text without the final line end, so `''` has no line. */
function linesOf(text) {
  return text === '' ? [] : text.replace(/\n$/, '').split('\n');
}

/** The lines of two texts as one script: equal (` `), removed (`-`) and added (`+`). */
function editScript(before, after) {
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) start++;
  let endBefore = before.length;
  let endAfter = after.length;
  while (endBefore > start && endAfter > start && before[endBefore - 1] === after[endAfter - 1]) {
    endBefore--;
    endAfter--;
  }
  const from = before.slice(start, endBefore);
  const to = after.slice(start, endAfter);
  const equal = (line) => [' ', line];
  return [
    ...before.slice(0, start).map(equal),
    ...changedMiddle(from, to),
    ...before.slice(endBefore).map(equal),
  ];
}

/** The script of the lines between the shared start and the shared end, by common subsequence. */
function changedMiddle(from, to) {
  // `common[i][j]` is the length of the longest common subsequence of `from[i..]` and `to[j..]`.
  const common = Array.from({ length: from.length + 1 }, () => new Uint32Array(to.length + 1));
  for (let i = from.length - 1; i >= 0; i--) {
    for (let j = to.length - 1; j >= 0; j--) {
      common[i][j] =
        from[i] === to[j] ? common[i + 1][j + 1] + 1 : Math.max(common[i + 1][j], common[i][j + 1]);
    }
  }
  const script = [];
  let i = 0;
  let j = 0;
  while (i < from.length && j < to.length) {
    if (from[i] === to[j]) {
      script.push([' ', from[i++]]);
      j++;
    } else if (common[i + 1][j] >= common[i][j + 1]) script.push(['-', from[i++]]);
    else script.push(['+', to[j++]]);
  }
  return [
    ...script,
    ...from.slice(i).map((line) => ['-', line]),
    ...to.slice(j).map((line) => ['+', line]),
  ];
}

/** A unified diff of two snapshot texts, with three lines of context. */
export function unifiedDiff(before, after, name) {
  const script = editScript(linesOf(before), linesOf(after));
  const context = 3;
  const changed = script.flatMap(([op], index) => (op === ' ' ? [] : [index]));
  const groups = [];
  for (const index of changed) {
    const last = groups.at(-1);
    if (last && index - last[1] <= 2 * context) last[1] = index;
    else groups.push([index, index]);
  }
  const out = [`--- a/${name}`, `+++ b/${name}`];
  for (const [first, last] of groups) {
    const from = Math.max(0, first - context);
    const to = Math.min(script.length, last + context + 1);
    const count = (ops, end) => script.slice(0, end).filter(([op]) => ops.includes(op)).length;
    const size = (ops) => script.slice(from, to).filter(([op]) => ops.includes(op)).length;
    out.push(
      `@@ -${count(' -', from) + 1},${size(' -')} +${count(' +', from) + 1},${size(' +')} @@`,
      ...script.slice(from, to).map(([op, line]) => `${op}${line}`),
    );
  }
  return out.join('\n');
}

/**
 * Each snapshot that differs from the file on disk, and each file without a package. A line end of
 * `\r\n` in a file counts as `\n`.
 */
export function surfaceProblems(root, expected) {
  const files = snapshotFiles(root);
  const problems = [];
  for (const path of [...new Set([...expected.keys(), ...files.keys()])].sort()) {
    const wanted = expected.get(path) ?? '';
    const found = files.has(path)
      ? readFileSync(files.get(path), 'utf8').replaceAll('\r\n', '\n')
      : '';
    if (wanted === found) continue;
    const reason = changeReason(files.has(path), expected.has(path));
    problems.push(`${path}: ${reason}\n${unifiedDiff(found, wanted, path)}`);
  }
  return problems;
}

function changeReason(onDisk, wanted) {
  if (!onDisk) return 'a new package has no snapshot';
  if (!wanted) return 'no published package has this snapshot';
  return 'the public API changed';
}

/** Write the snapshots and delete the files of packages that are gone. */
export function writeSnapshots(root, expected) {
  for (const [path, file] of snapshotFiles(root)) if (!expected.has(path)) rmSync(file);
  for (const [path, text] of expected) {
    const file = join(root, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
  }
}

function main() {
  const root = process.cwd();
  const expected = new Map([...npmSnapshots(root), ...pythonSnapshots(root)]);
  if (!process.argv.includes('--check')) {
    writeSnapshots(root, expected);
    console.log(
      `api: wrote ${expected.size} snapshots to ${relative(root, join(root, SNAPSHOTS))}/`,
    );
    return;
  }
  const problems = surfaceProblems(root, expected);
  for (const problem of problems) console.error(`✗ ${problem}\n`);
  if (problems.length > 0) {
    console.error('If the change is intended, run `pnpm api:update` and commit the api/ folder.');
    process.exitCode = 1;
  } else console.log(`✓ api: ${expected.size} snapshots match the built packages`);
}

if (import.meta.main) main();
