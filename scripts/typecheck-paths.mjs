// Fails when a workspace's tsconfig.json does not map a `@trialkit/*` module that its code imports.
// `pnpm check` runs the typecheck before the build, so in CI there is no `dist` to fall back on, and
// such a module is "not found" there. Locally a `dist` from an earlier build hides the gap, so this
// check reads the imports and the paths instead of relying on the typecheck.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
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

/** The `paths` keys of a tsconfig.json, which may have comments. */
export function pathKeys(file) {
  const { config, error } = ts.parseConfigFileTextToJson(file, readFileSync(file, 'utf8'));
  if (error)
    throw new Error(`${file}: ${ts.flattenDiagnosticMessageText(error.messageText, '\n')}`);
  return new Set(Object.keys(config?.compilerOptions?.paths ?? {}));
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
