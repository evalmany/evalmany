// Type-checks the TypeScript code blocks of the docs against the built packages, so that an
// example that a reader copies compiles. The docs are the README, the guide, the migration notes,
// the design and the README of each package (`typeScriptDocs`). Each ```ts block is one module in a
// scratch project. A name that the app of the reader defines (`client`, `db`, `./classify.ts`) comes
// from `doc-code-prelude.d.ts`, and a file of the app that a pattern cannot name (`./src/classify.ts`)
// is a file of `doc-code-app/`: the one place where a doc may use a name that no package exports. A
// block that cannot compile (the API of another tool, a fragment) has the line
// `<!-- not type-checked: reason -->` above it. The check reads `dist`: run `pnpm build` first. It
// runs the lowest TypeScript that trialkit supports and the one that the repository builds with
// (`findCompilers` of `install-test.mjs`). `doc-code-blocks.mjs` has what this check shares with the
// check of the Python blocks, and `test/check-doc-code.test.mjs` feeds each rule a bad doc.
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, posix, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import { clip, keptBlocks, listDocs, placeOf, slashes, writeBlocks } from './doc-code-blocks.mjs';
import { compile, findCompilers } from './install-test.mjs';

const repoRoot = join(import.meta.dirname, '..');

/**
 * The docs whose blocks are checked, as paths below `root`: the ones that a new user reads first,
 * the design, and the README of each package (a new package is in the list at once).
 */
export const typeScriptDocs = (root = repoRoot) =>
  listDocs(root, {
    files: ['README.md', 'docs/guide.md', 'docs/migrating.md', 'docs/design.md'],
    readmes: 'packages',
  });

/**
 * A doc that may have no TypeScript block, and whose blocks the check still compiles: the design
 * explains and shows no code. Every other doc must have a block that the check keeps.
 */
const OPTIONAL = ['docs/design.md'];

const PRELUDE = 'scripts/doc-code-prelude.d.ts';

/** The files of the app that a relative import names: `rootDirs` merges the folder with the blocks. */
const APP = 'scripts/doc-code-app';

const LANGUAGES = ['ts', 'typescript'];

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

/**
 * The `paths` of the compiler options: each module that a package exports, as the declaration file
 * in `dist` that its `types` condition names. `missing` has a problem for each file that the build
 * did not make.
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
      if (!existsSync(file))
        missing.push(`${slashes(relative(root, file))} is missing: run pnpm build`);
      paths[posix.join(name, key)] = [slashes(relative(scratch, file))];
    }
  }
  return { paths, missing };
}

/**
 * The modules of another tool that an adapter README imports and the root of the repository does not
 * link, each as `{ name, from }`: `from` is the folder of the package whose install has the module,
 * or the name of a module found before it, whose own install has this one (Jest brings `expect`).
 */
const TOOLS = [
  { name: '@jest/globals', from: 'packages/jest' },
  { name: 'expect', from: '@jest/globals' },
];

/** The `paths` for `TOOLS`, as `workspacePaths` gives them: where each module is installed. */
function toolPaths(root, scratch) {
  const paths = {};
  const missing = [];
  const manifests = new Map();
  for (const { name, from } of TOOLS) {
    try {
      const anchor = manifests.get(from) ?? join(root, from, 'package.json');
      const manifest = createRequire(anchor).resolve(`${name}/package.json`);
      manifests.set(name, manifest);
      paths[name] = [slashes(relative(scratch, dirname(manifest)))];
    } catch {
      missing.push(`${name} is not installed for ${from}: run pnpm install`);
    }
  }
  return { paths, missing };
}

/**
 * A diagnostic as `{ where, rank, text }`: where it is in the docs (a doc, a line), its place in the
 * list (the order of the docs, then the line), and its text with its code. A diagnostic in a file
 * that is not a block (the prelude) comes last.
 */
function locate({ at, code, text }, blocks, docs) {
  const match = /^(.+)\((\d+),\d+\)$/.exec(at ?? '');
  const hint = NEEDS_PRELUDE.has(code) ? ` (a name of the reader's app goes in ${PRELUDE})` : '';
  const line = Number(match?.[2]);
  const place = match ? placeOf(match[1], line, blocks, docs) : undefined;
  if (place) return { ...place, text: `${code}: ${text}${hint}` };
  const file = match ? `${slashes(match[1]).replace(/^(\.\.\/)+/, '')}:${line}` : 'tsc';
  return { where: file, rank: Number.MAX_SAFE_INTEGER, text: `${code}: ${text}${hint}` };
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
function compileProblems({ compilers, scratch, blocks, docs, timeoutMs }) {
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
      const place = locate(diagnostic, blocks, docs);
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
 * is `{ file: text }`, the docs to check (by default the files of `typeScriptDocs`, read from
 * `root`). `compilers` and `timeoutMs` are for a test.
 */
export function docCodeProblems({
  root = repoRoot,
  sources = Object.fromEntries(
    typeScriptDocs(root).map((doc) => [doc, readFileSync(join(root, doc), 'utf8')]),
  ),
  compilers = findCompilers(),
  timeoutMs,
} = {}) {
  const cache = join(root, 'node_modules', '.cache');
  mkdirSync(cache, { recursive: true });
  const scratch = mkdtempSync(join(cache, 'doc-code-'));
  try {
    const { kept, problems } = keptBlocks({
      sources,
      languages: LANGUAGES,
      label: 'TypeScript',
      optional: OPTIONAL,
      fileName: (number) => `block-${number}.ts`,
    });
    // `export {}` makes each block a module, so that two blocks can declare the same name.
    writeBlocks(scratch, kept, ({ code }) => `${code}\nexport {};\n`);
    const workspace = workspacePaths(root, scratch);
    const tools = toolPaths(root, scratch);
    const missing = [...workspace.missing, ...tools.missing];
    if (missing.length > 0) return [...problems, ...missing];
    const prelude = slashes(relative(scratch, join(root, PRELUDE)));
    const app = slashes(relative(scratch, join(root, APP)));
    const paths = { ...workspace.paths, ...tools.paths };
    const options = { ...COMPILER_OPTIONS, paths, rootDirs: ['.', app] };
    writeFileSync(
      join(scratch, 'tsconfig.json'),
      JSON.stringify({ compilerOptions: options, files: [prelude, ...kept.map((b) => b.name)] }),
    );
    const docs = Object.keys(sources);
    return [...problems, ...compileProblems({ compilers, scratch, blocks: kept, docs, timeoutMs })];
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
