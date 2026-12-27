// Fails when a workspace's tsconfig.json does not map an `@evalmany/*` module that its code imports.
// `pnpm check` runs the typecheck before the build, so in CI there is no `dist` to fall back on, and
// such a module is "not found" there. Locally a `dist` from an earlier build hides the gap, so this
// check reads the imports and the paths instead of relying on the typecheck. `workspaceAliases`
// gives the same paths to Vitest (`vitest.config.ts`), so that a test imports the source that `tsc`
// checks, not an older build.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
// TypeScript 7 has no JavaScript API; the 5.4 compiler (a devDependency) parses tsconfig files,
// which may have comments.
import ts from 'typescript-5.4';
import { moduleReferences, moduleSourceReader } from './module-references.mjs';

const SOURCE = /\.(?:[cm]?ts|tsx)$/;
const SKIPPED = new Set(['node_modules', 'dist', '.astro', 'eval-results']);

/** The `@evalmany/*` modules in the TypeScript files of `files`, less those under a skipped folder. */
function importsIn(files, base, readSource) {
  const found = new Set();
  for (const file of files) {
    const parts = relative(base, file).split(/[\\/]/);
    if (!SOURCE.test(file) || parts.some((part) => SKIPPED.has(part))) continue;
    const source = readSource(file, readFileSync(file, 'utf8'));
    for (const id of moduleReferences(source).imports) {
      if (id.startsWith('@evalmany/')) found.add(id);
    }
  }
  return found;
}

/** The TypeScript files under `dir`, at any depth. */
function filesUnder(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name));
}

/** The workspace's files and module settings, including inherited tsconfig options. */
function projectOf(config) {
  const { config: json, error } = ts.readConfigFile(config, ts.sys.readFile);
  if (error)
    throw new Error(`${config}: ${ts.flattenDiagnosticMessageText(error.messageText, '\n')}`);
  return ts.parseJsonConfigFileContent(json, ts.sys, dirname(config));
}

/** The `compilerOptions.paths` of a tsconfig.json, which may have comments: `{ id: [file] }`. */
function readPaths(file) {
  const { config, error } = ts.parseConfigFileTextToJson(file, readFileSync(file, 'utf8'));
  if (error)
    throw new Error(`${file}: ${ts.flattenDiagnosticMessageText(error.messageText, '\n')}`);
  return config?.compilerOptions?.paths ?? {};
}

/** The `paths` keys of a tsconfig.json, which may have comments. */
export function pathKeys(file) {
  return new Set(Object.keys(readPaths(file)));
}

/**
 * The `paths` of the tsconfig.json of each package as aliases for Vite, `{ find, replacement }`:
 * the module that `find` names exactly, and the absolute path of its source. Two packages that map
 * one module to two files are an error: the alias could not give both what `tsc` gives it.
 */
export function workspaceAliases(root) {
  const sources = new Map();
  for (const name of readdirSync(join(root, 'packages')).sort()) {
    const config = join(root, 'packages', name, 'tsconfig.json');
    if (!existsSync(config)) continue;
    for (const [id, [target]] of Object.entries(readPaths(config))) {
      const source = resolve(dirname(config), target);
      if (sources.get(id) !== undefined && sources.get(id) !== source) {
        throw new Error(`${id} maps to ${sources.get(id)} and to ${source}`);
      }
      sources.set(id, source);
    }
  }
  const exact = (id) => new RegExp(`^${id.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}$`);
  return [...sources].map(([id, source]) => ({ find: exact(id), replacement: source }));
}

/** The folder of the package that holds `file`: the nearest folder with a package.json. */
function packageOf(file) {
  let dir = dirname(file);
  while (!existsSync(join(dir, 'package.json'))) {
    const up = dirname(dir);
    if (up === dir) return undefined;
    dir = up;
  }
  return dir;
}

/** The `@evalmany/*` modules of `files` that are not the package `name` itself. */
function foreignImports(files, name, base, readSource) {
  return [...importsIn(files, base, readSource)].filter(
    (id) => id !== name && !id.startsWith(`${name}/`),
  );
}

/**
 * The modules that a workspace must map: those that its files import, and those that the sources
 * it maps import in turn. `tsc` checks a mapped source as part of the workspace, so the imports of
 * that source resolve through the workspace's paths too, and a missing one fails only in CI, where
 * no `dist` hides it.
 */
function neededModules(dir, config) {
  const paths = readPaths(config);
  const own = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).name;
  const needed = new Set();
  const scanned = new Set([dir]);
  const { fileNames, options } = projectOf(config);
  const readSource = moduleSourceReader(options);
  const pending = foreignImports(fileNames, own, dir, readSource);
  for (let id = pending.pop(); id !== undefined; id = pending.pop()) {
    if (needed.has(id)) continue;
    needed.add(id);
    const target = paths[id]?.[0];
    const source = target === undefined ? undefined : packageOf(resolve(dirname(config), target));
    if (source === undefined || scanned.has(source)) continue;
    scanned.add(source);
    const name = JSON.parse(readFileSync(join(source, 'package.json'), 'utf8')).name;
    pending.push(...foreignImports(filesUnder(join(source, 'src')), name, source, readSource));
  }
  return needed;
}

/** One line for each module that a workspace needs and does not map. */
export function missingPaths(root) {
  const problems = [];
  for (const group of ['packages', 'examples']) {
    for (const name of readdirSync(join(root, group))) {
      const dir = join(root, group, name);
      const config = join(dir, 'tsconfig.json');
      if (!existsSync(config)) continue;
      const keys = pathKeys(config);
      for (const id of [...neededModules(dir, config)].sort()) {
        if (!keys.has(id)) problems.push(`${group}/${name}/tsconfig.json: no path for ${id}`);
      }
    }
  }
  return problems;
}

if (import.meta.main) {
  const problems = missingPaths(process.cwd());
  for (const problem of problems) console.error(`✗ ${problem}`);
  if (problems.length > 0) process.exitCode = 1;
  else console.log('✓ every @evalmany import of a workspace has a typecheck path');
}
