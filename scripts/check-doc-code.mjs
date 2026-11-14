// Type-checks the TypeScript code blocks of the user docs against the built packages, so that an
// example that a reader copies compiles. Each ```ts block is one module in a scratch project. A name
// that the app of the reader defines (`client`, `db`, `./classify.ts`) comes from
// `doc-code-prelude.d.ts`, the one place where a doc may use a name that no package exports. A block
// that cannot compile (the API of another tool) has the line `<!-- not type-checked: reason -->`
// above it. The check reads `dist`: run `pnpm build` first. It runs the lowest TypeScript that
// trialkit supports and the one that the repository builds with (`findCompilers` of
// `install-test.mjs`). `test/check-doc-code.test.mjs` feeds each rule a bad doc.
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join, posix, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parse } from '../site/scripts/markdown.mjs';
import { compile, findCompilers } from './install-test.mjs';

const repoRoot = join(import.meta.dirname, '..');

/** The docs whose blocks are checked: the ones that a new user reads first. */
export const DOCS = ['README.md', 'docs/guide.md', 'docs/migrating.md'];

const PRELUDE = 'scripts/doc-code-prelude.d.ts';

const LANGUAGES = new Set(['ts', 'typescript']);

/** The line above a block that the check leaves out, with the reason. */
const NOT_CHECKED = /^<!--\s*not type-checked:\s*(\S.*?)\s*-->$/;

/** The errors for a name that no package exports: the app of the reader may define it. */
const NEEDS_PRELUDE = new Set(['TS2304', 'TS2307', 'TS2552', 'TS18004']);

/** The settings of the repository (`tsconfig.base.json`) for an ESM app that a bundler builds. */
const COMPILER_OPTIONS = {
  noEmit: true,
  target: 'es2022',
  lib: ['esnext'],
  module: 'esnext',
  moduleResolution: 'bundler',
  allowImportingTsExtensions: true,
  types: ['node'],
  strict: true,
  noUncheckedIndexedAccess: true,
  exactOptionalPropertyTypes: true,
  noImplicitOverride: true,
  noFallthroughCasesInSwitch: true,
  noImplicitReturns: true,
  noPropertyAccessFromIndexSignature: true,
  verbatimModuleSyntax: true,
  isolatedModules: true,
  skipLibCheck: true,
};

const slashes = (path) => path.replaceAll('\\', '/');

const clip = (text) => (text.length > 200 ? `${text.slice(0, 197)}...` : text);

/**
 * The TypeScript blocks of a Markdown text, as `{ line, code, reason }`: the line of the opening
 * fence, the code, and the reason why the check leaves the block out (`undefined` for a block that
 * it checks). A block in a list or a quote counts.
 */
export function typeScriptBlocks(text) {
  const blocks = [];
  const visit = (node) => {
    const children = node.children ?? [];
    for (const [index, child] of children.entries()) {
      if (child.type === 'code' && LANGUAGES.has(child.lang)) {
        const above = children[index - 1];
        const reason =
          above?.type === 'html' ? NOT_CHECKED.exec(above.value.trim())?.[1] : undefined;
        blocks.push({ line: child.position.start.line, code: child.value, reason });
      } else {
        visit(child);
      }
    }
  };
  visit(parse(text));
  return blocks;
}

/**
 * The `paths` of the compiler options: each module that a package exports, as the declaration file
 * in `dist` that its `types` condition names. `missing` lists the files that the build did not make.
 */
function workspacePaths(root, scratch) {
  const paths = {};
  const missing = [];
  const dirs = readdirSync(join(root, 'packages'), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  for (const dir of dirs) {
    const manifest = join(root, 'packages', dir, 'package.json');
    const { name, exports = {} } = JSON.parse(readFileSync(manifest, 'utf8'));
    for (const [key, target] of Object.entries(exports)) {
      const types = target.types ?? target.import?.types;
      if (types === undefined) continue;
      const file = join(root, 'packages', dir, types);
      if (!existsSync(file)) missing.push(slashes(relative(root, file)));
      paths[posix.join(name, key)] = [slashes(relative(scratch, file))];
    }
  }
  return { paths, missing };
}

/**
 * A diagnostic as `{ where, rank, text }`: where it is in the docs (a doc, a line), its place in the
 * list (the order of the docs, then the line), and its text with its code. A diagnostic in a file
 * that is not a block (the prelude) comes last.
 */
function locate({ at, code, text }, files, docs) {
  const match = /^(.+)\((\d+),\d+\)$/.exec(at ?? '');
  const block = match ? files.get(match[1]) : undefined;
  const hint = NEEDS_PRELUDE.has(code) ? ` (a name of the reader's app goes in ${PRELUDE})` : '';
  const line = Number(match?.[2]);
  if (block) {
    const docLine = block.line + line;
    return {
      where: `${block.doc}:${docLine}`,
      rank: docs.indexOf(block.doc) * 1e6 + docLine,
      text: `${code}: ${text}${hint}`,
    };
  }
  const file = match ? `${slashes(match[1]).replace(/^(\.\.\/)+/, '')}:${line}` : 'tsc';
  return { where: file, rank: Number.MAX_SAFE_INTEGER, text: `${code}: ${text}${hint}` };
}

/**
 * Writes each block that the check keeps to `scratch` as a module, and returns the blocks as
 * `files` (`{ name: { doc, line } }`) with the problems of the docs. A doc with no block to check
 * is a problem, also when it has blocks and all are left out: the check never passes on nothing.
 */
function writeBlocks(scratch, sources) {
  const files = new Map();
  const problems = [];
  for (const [doc, text] of Object.entries(sources)) {
    const blocks = typeScriptBlocks(text);
    const before = files.size;
    for (const { line, code, reason } of blocks) {
      if (reason !== undefined) continue;
      const name = `block-${files.size + 1}.ts`;
      files.set(name, { doc, line });
      // `export {}` makes each block a module, so that two blocks can declare the same name.
      writeFileSync(join(scratch, name), `${code}\nexport {};\n`);
    }
    if (files.size === before) problems.push(`${doc}: found no TypeScript block to check`);
  }
  return { files, problems };
}

/**
 * Why a compiler checked nothing, or `undefined`. A compiler that ended in another way than with the
 * exit code for errors checked nothing, whatever it printed before. A compiler that failed and
 * named no error checked nothing either.
 */
function compilerFailure(compiler, { diagnostics, failure, crashed, text }) {
  if (!crashed && (failure === undefined || diagnostics.length > 0)) return undefined;
  const named = diagnostics.length === 0 ? ' and named no error' : ', so its errors do not count';
  return `${compiler.label}: tsc ${failure}${named}: ${clip(text.trim()) || '(no output)'}`;
}

/**
 * What the compilers find in the project of `scratch`, one text for each place and code (the
 * compilers word some messages in their own way). An error that every compiler reports needs no
 * label; one that only some report has theirs.
 */
function compileProblems({ compilers, scratch, files, docs, timeoutMs }) {
  const problems = [];
  const found = new Map();
  for (const compiler of compilers) {
    const result = compile(compiler, scratch, timeoutMs);
    const failure = compilerFailure(compiler, result);
    if (failure !== undefined) {
      problems.push(failure);
      continue;
    }
    for (const diagnostic of result.diagnostics) {
      const place = locate(diagnostic, files, docs);
      const key = `${place.where} ${diagnostic.code}`;
      const entry = found.get(key) ?? { ...place, labels: [] };
      found.set(key, { ...entry, labels: [...entry.labels, compiler.label] });
    }
  }
  for (const { where, text, labels } of [...found.values()].sort((a, b) => a.rank - b.rank)) {
    const only = labels.length < compilers.length ? ` [${labels.join(', ')}]` : '';
    problems.push(`${where}: ${text}${only}`);
  }
  return problems;
}

/**
 * What stops the TypeScript blocks of the docs from compiling, one text for each problem. `sources`
 * is `{ file: text }`, the docs to check (by default the files of `DOCS`, read from `root`).
 * `compilers` and `timeoutMs` are for a test.
 */
export function docCodeProblems({
  root = repoRoot,
  sources = Object.fromEntries(DOCS.map((doc) => [doc, readFileSync(join(root, doc), 'utf8')])),
  compilers = findCompilers(),
  timeoutMs,
} = {}) {
  const cache = join(root, 'node_modules', '.cache');
  mkdirSync(cache, { recursive: true });
  const scratch = mkdtempSync(join(cache, 'doc-code-'));
  try {
    const { files, problems } = writeBlocks(scratch, sources);
    const { paths, missing } = workspacePaths(root, scratch);
    if (missing.length > 0) {
      return [...problems, ...missing.map((file) => `${file} is missing: run pnpm build`)];
    }
    const prelude = slashes(relative(scratch, join(root, PRELUDE)));
    const options = { ...COMPILER_OPTIONS, paths };
    writeFileSync(
      join(scratch, 'tsconfig.json'),
      JSON.stringify({ compilerOptions: options, files: [prelude, ...files.keys()] }),
    );
    const docs = Object.keys(sources);
    return [...problems, ...compileProblems({ compilers, scratch, files, docs, timeoutMs })];
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const problems = docCodeProblems();
  for (const text of problems) console.log(`✗ ${text}`);
  if (problems.length === 0) console.log('✓ every TypeScript block of the docs type-checks');
  process.exitCode = problems.length > 0 ? 1 : 0;
}
