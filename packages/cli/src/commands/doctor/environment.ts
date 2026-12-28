import { existsSync, readdirSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  installedManifest,
  type Project,
  projectFolders,
  readJsonFile,
  runners,
} from '../init/detect.js';
import { type Check, passed, problem } from './check.js';
import { isPrerelease, satisfies } from './range.js';

interface Manifest {
  name: string;
  version: string;
  engines?: { node?: string };
  peerDependencies?: Record<string, string>;
  peerDependenciesMeta?: Record<string, { optional?: boolean }>;
}

/** A manifest and the `package.json` file that it came from. */
type InstalledPackage = Manifest & { file: string };

const readManifest = (file: string) => readJsonFile(file) as Manifest;

/** The manifest of this CLI: the nearest `package.json` above this module that names `evalmany`. */
function ownManifest(): Manifest {
  for (let dir = dirname(fileURLToPath(import.meta.url)); ; dir = dirname(dir)) {
    const file = join(dir, 'package.json');
    const manifest = existsSync(file) ? readManifest(file) : undefined;
    if (manifest?.name === 'evalmany') return manifest;
    if (dirname(dir) === dir) throw new Error('cannot find the package.json of evalmany');
  }
}

/** Node.js against the `engines.node` floor of this CLI. */
export function checkRuntime(version: string = process.versions.node): Check {
  const floor = ownManifest().engines?.node;
  if (floor === undefined) throw new Error('the package.json of evalmany has no engines.node');
  if (isPrerelease(version))
    return problem(
      'warn',
      'runtime',
      `Node.js ${version} is a prerelease; ${floor} not checked`,
      `use a release of Node.js that meets ${floor}`,
    );
  if (satisfies(version, floor)) return passed('runtime', `Node.js ${version} (needs ${floor})`);
  return problem(
    'fail',
    'runtime',
    `Node.js ${version} does not meet ${floor}`,
    `install a Node.js version that meets ${floor}`,
  );
}

/** Every `evalmany` and `@evalmany/*` package that the project folders hold, nearest first. */
function installedPackages(p: Project): InstalledPackage[] {
  const names = new Set<string>();
  for (const folder of projectFolders(p)) {
    const modules = join(folder, 'node_modules');
    if (existsSync(join(modules, 'evalmany'))) names.add('evalmany');
    if (existsSync(join(modules, '@evalmany')))
      for (const entry of readdirSync(join(modules, '@evalmany'))) names.add(`@evalmany/${entry}`);
  }
  return [...names].sort().flatMap((name) => {
    const file = installedManifest(p, name);
    return file === undefined ? [] : [{ ...readManifest(file), file }];
  });
}

/**
 * The `package.json` of a peer, found as Node finds it from the real folder of the package, and
 * whether that folder is one that ES modules search: a `node_modules` above the package. A CommonJS
 * search path such as `NODE_PATH` is not.
 */
function peerManifest(from: string, peer: string): { file: string; local: boolean } | undefined {
  const real = realpathSync(from);
  for (const folder of createRequire(real).resolve.paths(peer) ?? []) {
    const file = join(folder, peer, 'package.json');
    if (existsSync(file))
      return {
        file,
        local: basename(folder) === 'node_modules' && real.startsWith(`${dirname(folder)}${sep}`),
      };
  }
  return undefined;
}

/** What one peer of an installed package says: a problem, an unchecked prerelease, or nothing. */
function peerFinding(
  { name, file, peerDependenciesMeta = {} }: InstalledPackage,
  peer: string,
  range: string,
): { problem?: string; unchecked?: string } {
  const found = peerManifest(file, peer);
  if (found === undefined)
    return peerDependenciesMeta[peer]?.optional
      ? {}
      : { problem: `${name} needs ${peer}@${range}, which is not installed` };
  if (!found.local)
    return {
      unchecked: `${peer} is found only outside the node_modules folders above ${name}, which ES modules do not search; range not checked`,
    };
  const { version } = readManifest(found.file);
  // A prerelease of another package sorts below its release, so its range cannot be judged.
  const own = peer === 'evalmany' || peer.startsWith('@evalmany/');
  if (isPrerelease(version) && !own)
    return { unchecked: `${peer} ${version} is a prerelease; range not checked` };
  return satisfies(version, range, own)
    ? {}
    : { problem: `${name} needs ${peer}@${range}, found ${version}` };
}

/** The problems and the unchecked peers of all installed packages. */
function peerProblems(installed: readonly InstalledPackage[]) {
  const findings = installed.flatMap((item) =>
    Object.entries(item.peerDependencies ?? {}).map(([peer, range]) =>
      peerFinding(item, peer, range),
    ),
  );
  return {
    problems: findings.flatMap((finding) => finding.problem ?? []),
    unchecked: findings.flatMap((finding) => finding.unchecked ?? []),
  };
}

/** The installed evalmany packages share one version, and their peers are installed in range. */
export function checkPackages(p: Project): Check {
  const installed = installedPackages(p);
  if (installed.length === 0)
    return problem(
      'fail',
      'packages',
      'no evalmany package is installed in this project',
      'run evalmany init --install',
    );
  const versions = new Set(installed.map(({ version }) => version));
  const { problems, unchecked } = peerProblems(installed);
  if (versions.size > 1)
    problems.unshift(
      `versions differ: ${installed.map(({ name, version }) => `${name} ${version}`).join(', ')}`,
    );
  if (problems.length > 0)
    return problem(
      'fail',
      'packages',
      problems.join('; '),
      'install one version of each evalmany package, and the peers in the ranges above',
    );
  if (unchecked.length > 0)
    return problem(
      'warn',
      'packages',
      [...new Set(unchecked)].join('; '),
      'install a release of each peer, or check its range by hand',
    );
  return passed('packages', `${installed.length} installed, all ${[...versions][0]}`);
}

/** The adapter of each runner that `init` detects from `package.json` and the runner config. */
export function checkAdapter(p: Project): Check {
  const found = runners(p);
  if (found.length === 0)
    return problem(
      'warn',
      'adapter',
      'no test runner detected (Vitest, Jest or node:test)',
      'run evalmany init --runner <name>',
    );
  const adapters = found.map((runner) => `@evalmany/${runner}`);
  const missing = adapters.filter((name) => installedManifest(p, name) === undefined);
  if (missing.length === 0) return passed('adapter', `${adapters.join(', ')} installed`);
  return problem(
    'fail',
    'adapter',
    `${missing.join(', ')} is not installed`,
    `install ${missing.join(' ')} as a dev dependency`,
  );
}
