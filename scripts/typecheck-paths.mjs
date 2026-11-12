// Fails when a workspace's tsconfig.json does not map a `@trialkit/*` module that its code imports.
// `pnpm check` runs the typecheck before the build, so in CI there is no `dist` to fall back on, and
// such a module is "not found" there. Locally a `dist` from an earlier build hides the gap, so this
// check reads the imports and the paths instead of relying on the typecheck. `workspaceAliases`
// gives the same paths to Vitest (`vitest.config.ts`), so that a test imports the source that `tsc`
// checks, not an older build.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
// TypeScript 7 has no JavaScript API; the 5.4 compiler (a devDependency) parses tsconfig files,
// which may have comments.
import ts from 'typescript-5.4';

const SOURCE = /\.(?:[cm]?ts|tsx)$/;
const IMPORT = /(?:from|import)\s*\(?\s*['"](@trialkit\/[^'"]+)['"]/g;
const SKIPPED = new Set(['node_modules', 'dist', '.astro', 'eval-results']);

/** The `@trialkit/*` modules that the TypeScript files under `dir` import. */
export function importsUnder(dir, found = new Set()) {
  if (!existsSync(dir)) return found;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIPPED.has(entry.name)) importsUnder(path, found);
    } else if (entry.isFile() && SOURCE.test(entry.name)) {
      for (const match of readFileSync(path, 'utf8').matchAll(IMPORT)) found.add(match[1]);
    }
  }
  return found;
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

/** One line for each module that a workspace imports and does not map. */
export function missingPaths(root) {
  const problems = [];
  for (const group of ['packages', 'examples']) {
    for (const name of readdirSync(join(root, group))) {
      const dir = join(root, group, name);
      const config = join(dir, 'tsconfig.json');
      if (!existsSync(config)) continue;
      const own = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).name;
      const keys = pathKeys(config);
      const used = new Set(
        [...importsUnder(dir)].filter((id) => id !== own && !id.startsWith(`${own}/`)),
      );
      for (const id of [...used].sort()) {
        if (!keys.has(id)) problems.push(`${group}/${name}/tsconfig.json: no path for ${id}`);
      }
    }
  }
  return problems;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const problems = missingPaths(process.cwd());
  for (const problem of problems) console.error(`✗ ${problem}`);
  if (problems.length > 0) process.exitCode = 1;
  else console.log('✓ every @trialkit import of a workspace has a typecheck path');
}
