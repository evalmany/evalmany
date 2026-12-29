import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { relative } from '@evalmany/core/internal/node';
import { errorMessage, isPlainObject } from '@evalmany/core/util';
import { UsageError } from '../args.js';
import { BRAND } from './branding.js';
import type { PackageManager, Runner, Syntax } from './options.js';
import { excludesRunner } from './runner-range.js';

export interface Project {
  dir: string;
  root: string;
  packageJson: Record<string, unknown>;
  packageText: string | undefined;
}

const utf8 = new TextDecoder('utf8', { fatal: true, ignoreBOM: true });

export function decodeInitText(path: string, bytes: Uint8Array): string {
  try {
    return utf8.decode(bytes);
  } catch (cause) {
    throw new Error(`${path}: not UTF-8 text`, { cause });
  }
}

export function readInitText(path: string): string | undefined {
  let bytes: Uint8Array;
  try {
    bytes = readFileSync(path);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new Error(`${path}: cannot be read (${errorMessage(cause)})`, { cause });
  }
  return decodeInitText(path, bytes);
}

/** Parses JSON text as npm does: a leading byte order mark is allowed. */
export function parseJson(text: string): unknown {
  return JSON.parse(text.replace(/^\uFEFF/, ''));
}

/** Parses the text of a JSON file; an error names the file by its path, as every read error does. */
export function parseJsonFile(file: string, text: string): unknown {
  try {
    return parseJson(text);
  } catch (cause) {
    throw new Error(`${file}: not valid JSON (${errorMessage(cause)})`, { cause });
  }
}

/** Reads and parses a JSON file that exists. */
export function readJsonFile(file: string): unknown {
  const text = readInitText(file);
  if (text === undefined) throw new Error(`${file}: not found`);
  return parseJsonFile(file, text);
}

/** The value when it is an object, else an empty one. */
export function object(value: unknown): Record<string, unknown> {
  return isPlainObject(value) ? value : {};
}

export function project(path: string): Project {
  const dir = resolve(path);
  let root = dir;
  while (!existsSync(join(root, '.git')) && dirname(root) !== root) root = dirname(root);
  if (!existsSync(join(root, '.git'))) root = dir;
  const packageText = readInitText(join(dir, 'package.json'));
  const parsed =
    packageText === undefined ? {} : parseJsonFile(join(dir, 'package.json'), packageText);
  if (!isPlainObject(parsed)) throw new Error('package.json must contain an object');
  return { dir, root, packageJson: parsed, packageText };
}

const LOCKS: readonly [string, PackageManager][] = [
  ['package-lock.json', 'npm'],
  ['npm-shrinkwrap.json', 'npm'],
  ['pnpm-lock.yaml', 'pnpm'],
  ['yarn.lock', 'yarn'],
  ['bun.lock', 'bun'],
  ['bun.lockb', 'bun'],
];

function declaredManager(p: Project): string | undefined {
  for (let folder = p.dir; ; folder = dirname(folder)) {
    const path = join(folder, 'package.json');
    let manifest = p.packageJson;
    if (folder !== p.dir) manifest = existsSync(path) ? object(readJsonFile(path)) : {};
    const field = manifest['packageManager'];
    if (typeof field === 'string') return field;
    if (folder === p.root || dirname(folder) === folder) return undefined;
  }
}

export function packageManager(
  p: Project,
  given: PackageManager | undefined,
  launcher: string | undefined,
): { value: PackageManager; source: string } {
  if (given) return { value: given, source: '--pm' };
  const field = declaredManager(p);
  if (typeof field === 'string') {
    const name = field.split('@')[0];
    if (name === 'npm' || name === 'pnpm' || name === 'yarn' || name === 'bun')
      return { value: name, source: 'packageManager' };
    throw new UsageError(`unsupported packageManager "${field}"; choose --pm`);
  }
  for (let folder = p.dir; ; folder = dirname(folder)) {
    const locks = LOCKS.filter(([file]) => existsSync(join(folder, file)));
    const managers = [...new Set(locks.map(([, pm]) => pm))];
    if (managers.length > 1) throw new UsageError(`multiple lockfiles in ${folder}; choose --pm`);
    const first = locks[0];
    if (first) return { value: first[1], source: first[0] };
    if (folder === p.root || dirname(folder) === folder) break;
  }
  const name = launcher?.split(/[ /]/)[0];
  if (name === 'npm' || name === 'pnpm' || name === 'yarn' || name === 'bun')
    return { value: name, source: 'launcher' };
  return { value: 'npm', source: 'default' };
}

export function runners(p: Project): Runner[] {
  const dependencies = {
    ...object(p.packageJson['dependencies']),
    ...object(p.packageJson['devDependencies']),
  };
  const result: Runner[] = [];
  for (const name of ['vitest', 'jest'] as const) {
    if (
      Object.hasOwn(dependencies, name) ||
      ['ts', 'mts', 'cts', 'js', 'mjs', 'cjs'].some((ext) =>
        existsSync(join(p.dir, `${name}.config.${ext}`)),
      )
    )
      result.push(name);
  }
  if (
    Object.values(object(p.packageJson['scripts'])).some(
      (script) => typeof script === 'string' && /\bnode\s+--test\b/.test(script),
    )
  )
    result.push('node-test');
  if (result.length > 0) return result;
  const installed = (['vitest', 'jest'] as const).filter((name) => installedManifest(p, name));
  if (installed.length > 0) return installed;
  return (['vitest', 'jest', 'node-test'] as const).filter((name) =>
    Object.hasOwn(dependencies, `@evalmany/${name}`),
  );
}

/** Adapter peer floors. These must match the adapter package manifests. */
export const FLOORS: Record<'vitest' | 'jest', readonly (readonly [number, number, number])[]> = {
  vitest: [
    [4, 1, 12],
    [5, 0, 3],
  ],
  jest: [
    [29, 0, 0],
    [30, 0, 0],
  ],
};

/** The project folder, then each parent up to the project root. */
export function* projectFolders(p: Project): Generator<string> {
  for (let folder = p.dir; ; folder = dirname(folder)) {
    yield folder;
    if (folder === p.root || dirname(folder) === folder) return;
  }
}

/** The `package.json` of the nearest installed package of that name, if any. */
export function installedManifest(p: Project, name: string): string | undefined {
  for (const folder of projectFolders(p)) {
    const file = join(folder, 'node_modules', name, 'package.json');
    if (existsSync(file)) return file;
  }
  return undefined;
}

export function installedRunner(p: Project, runner: Runner): string | undefined {
  if (runner === 'node-test') return undefined;
  const declared =
    object(p.packageJson['devDependencies'])[runner] ??
    object(p.packageJson['dependencies'])[runner];
  const floors = FLOORS[runner];
  const support = floors.map((parts) => `^${parts.join('.')}`).join(' or ');
  if (typeof declared === 'string' && excludesRunner(declared, floors))
    throw new Error(
      `${runner} ${declared} is outside the adapter's supported peer range; declare ${support}`,
    );
  const file = installedManifest(p, runner);
  if (!file) return undefined;
  const version = object(readJsonFile(file))['version'];
  if (typeof version !== 'string') throw new Error(`${runner} has no installed version`);
  const match = /^(\d+)\.(\d+)\.(\d+)(?:\+[\w.-]+)?$/.exec(version);
  const numbers = match ? match.slice(1).map(Number) : [];
  const floor = floors.find(([major]) => major === numbers[0]);
  if (
    !floor ||
    (numbers[1] ?? -1) < floor[1] ||
    (numbers[1] === floor[1] && (numbers[2] ?? -1) < floor[2])
  ) {
    throw new Error(
      `${runner} ${version} is outside the adapter's supported peer range; install ${support}`,
    );
  }
  return version;
}

function firstTest(dir: string): string | undefined {
  if (!existsSync(dir)) return undefined;
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => {
    if (a.name < b.name) return -1;
    if (a.name > b.name) return 1;
    return 0;
  });
  for (const entry of entries) {
    if (
      entry.name.startsWith('.') ||
      entry.name === 'node_modules' ||
      entry.name === 'eval-results'
    )
      continue;
    const path = join(dir, entry.name);
    if (entry.isFile() && /\.test\.(?:ts|mts|cts|js|mjs|cjs)$/.test(entry.name)) return path;
    if (entry.isDirectory()) {
      const found = firstTest(path);
      if (found) return found;
    }
  }
  return undefined;
}

function jestHasConfiguration(p: Project): boolean {
  if (p.packageJson['jest']) return true;
  return ['ts', 'mts', 'cts', 'js', 'mjs', 'cjs', 'json'].some((extension) =>
    existsSync(join(p.dir, `jest.config.${extension}`)),
  );
}

function selectedSyntax(p: Project, runner: Runner, found: Syntax, source: string) {
  let value = found;
  let note = '';
  if (runner === 'vitest') {
    value = ['ts', 'mts', 'cts'].includes(found) ? 'ts' : 'mjs';
    if (value !== found) note = '; Vitest uses ESM';
  } else if (
    runner === 'jest' &&
    ['ts', 'mts', 'cts'].includes(found) &&
    !jestHasConfiguration(p)
  ) {
    const esm = found === 'mts' || (found === 'ts' && p.packageJson['type'] === 'module');
    value = esm ? 'mjs' : 'cjs';
    note = '; Jest needs a TypeScript transformer';
  }
  return { value, source: `${source}${note}` };
}

export function syntax(p: Project, runner: Runner): { value: Syntax; source: string } {
  const test = firstTest(p.dir);
  if (test)
    return selectedSyntax(p, runner, extname(test).slice(1) as Syntax, relative(p.dir, test));
  if (existsSync(join(p.dir, 'tsconfig.json')))
    return selectedSyntax(p, runner, 'ts', 'tsconfig.json');
  return { value: runner === 'jest' ? 'cjs' : 'mjs', source: 'default' };
}

export function workflowPath(p: Project): string {
  const path = relative(p.root, p.dir).replaceAll('\\', '/');
  const slug = basename(p.dir)
    .replace(/[^A-Za-z0-9_-]/g, '-')
    .slice(0, 48);
  const hash = createHash('sha256').update(path, 'utf8').digest('hex');
  return join(
    p.root,
    '.github',
    'workflows',
    path === '' ? `${BRAND}.yml` : `${BRAND}-${slug}-${hash}.yml`,
  );
}
