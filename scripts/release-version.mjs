import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import semver from 'semver';
import { execFile } from './child-process.mjs';
import { publishedPackages } from './published-packages.mjs';

export function readPythonProjects(root = '.') {
  const script = fileURLToPath(new URL('python-projects.py', import.meta.url));
  const stdout = execFile('uv', ['run', '--no-sync', 'python', script, root], { encoding: 'utf8' });
  return JSON.parse(stdout);
}

export function nextBreaking(version) {
  const [major, minor] = version.split('.').map(Number);
  return major === 0 ? `0.${minor + 1}` : `${major + 1}`;
}

export function cleanHead(root) {
  const git = (...args) => execFile('git', args, { cwd: root, encoding: 'utf8' }).trim();
  if (git('status', '--porcelain', '--untracked-files=all'))
    throw new Error('Release needs a clean checkout; commit or move changes first');
  return git('rev-parse', '--verify', 'HEAD^{commit}');
}
function validate(version) {
  if (
    !version ||
    semver.valid(version) !== version ||
    !/^\d+\.\d+\.\d+(-alpha\.\d+)?$/.test(version)
  )
    throw new Error(`Invalid version ${version}; use X.Y.Z or X.Y.Z-alpha.N`);
}
function changes(root, projects, version, packages = publishedPackages(root)) {
  validate(version);
  const edits = new Map();
  function edit(path, pattern, value) {
    const before = readFileSync(path, 'utf8');
    if (!pattern.test(before)) throw new Error(`Missing version in ${path}`);
    const after = before.replace(pattern, value);
    if (before !== after) edits.set(path, { before, after });
  }
  const namespace = projects.find((p) => p.dir.endsWith('/cli')).name;
  const peers = new Set(packages.map(({ pkg }) => pkg.name));
  for (const { dir, pkg } of packages) {
    for (const [name, range] of Object.entries(pkg.peerDependencies ?? {})) {
      if (peers.has(name) && range !== 'workspace:^')
        throw new Error(`${dir}: use workspace:^ for ${name}`);
    }
    edit(join(dir, 'package.json'), /(?<="version": ")[^"]+/, version);
  }
  const py = version.replace('-alpha.', 'a');
  const names = new Set(projects.map((p) => p.name));
  for (const { dir, requirements } of projects) {
    const path = join(dir, 'pyproject.toml');
    const deps = new Map(
      requirements
        .filter((r) => names.has(r.name))
        .map((r) => [r.text, `${r.text.split(/[<>=!~]/)[0]}>=${py},<${nextBreaking(version)}`]),
    );
    edit(path, /^version = ".*"|"[^"\n]+"/gm, (match) => {
      if (match.startsWith('version = ')) return `version = "${py}"`;
      const dep = deps.get(match.slice(1, -1));
      return dep ? JSON.stringify(dep) : match;
    });
  }
  for (const role of ['core', 'cli']) {
    edit(
      join(root, 'packages', role, 'src/version.ts'),
      /(?<=^export const VERSION = ')[^']+/m,
      version,
    );
    edit(
      join(root, 'python', role, 'src', namespace, role, '_version.py'),
      /(?<=^VERSION = ")[^"]+/m,
      py,
    );
  }
  // The lock records only the version of a workspace project, so no resolver or network is needed,
  // and no other package can move.
  const locked = new Set();
  edit(
    join(root, 'uv.lock'),
    /^(name = "([^"]+)"\r?\nversion = ")[^"]+(?="\r?\nsource = \{ editable = )/gm,
    (_, start, name) => {
      locked.add(name);
      return start + py;
    },
  );
  const unlocked = [...names].filter((name) => !locked.has(name));
  if (unlocked.length) throw new Error(`Missing from uv.lock: ${unlocked.join(', ')}`);
  return edits;
}
/**
 * A package README is the page on npm or PyPI, and a published version keeps it. So it must not say
 * that the package is not released; the root README and the site say that.
 */
const UNRELEASED =
  /\b(?:until|before|after)\s+(?:(?:the\s+)?(?:first\s+)?release|publication)\b|#before-the-first-release\b|\bnot\s+(?:yet\s+)?(?:released|published)\b|\bpre-release:/i;

function checkReadmes(dirs) {
  const said = dirs.filter((dir) => {
    const readme = join(dir, 'README.md');
    return existsSync(readme) && UNRELEASED.test(readFileSync(readme, 'utf8'));
  });
  if (said.length)
    throw new Error(
      `A package README says that the package is not released: ${said.map((dir) => join(dir, 'README.md')).join(', ')}`,
    );
}

export function checkVersion(root, projects = readPythonProjects(root)) {
  const packages = publishedPackages(root);
  checkReadmes([...packages, ...projects].map(({ dir }) => dir));
  if (packages.some((p) => p.dir === join(root, 'packages/studio')))
    throw new Error('Studio must remain private');
  const version = packages[0].pkg.version;
  const py = version.replace('-alpha.', 'a');
  for (const project of projects)
    if (project.version !== py) throw new Error(`${project.dir}: expected version ${py}`);
  const wrong = changes(root, projects, version, packages);
  if (wrong.size)
    throw new Error(
      `Expected version ${version} and matching requirements in ${[...wrong.keys()].join(', ')}`,
    );
  return version;
}

/** The package gate collects failures; a release itself stops at checkVersion. */
export function versionReport(root, projects) {
  try {
    return { version: checkVersion(root, projects), problems: [] };
  } catch (error) {
    return { version: undefined, problems: [error.message] };
  }
}

export function setVersion(root, version, write = writeFileSync) {
  validate(version);
  cleanHead(root);
  const projects = readPythonProjects(root);
  checkVersion(root, projects);
  const edits = changes(root, projects, version);
  const written = [];
  try {
    for (const [file, { after }] of edits) {
      written.push(file);
      write(file, after);
    }
    if (checkVersion(root) !== version) throw new Error(`Could not set version ${version}`);
  } catch (error) {
    const errors = [error];
    for (const file of written) {
      try {
        writeFileSync(file, edits.get(file).before);
      } catch (failure) {
        errors.push(failure);
      }
    }
    if (errors.length > 1)
      throw new AggregateError(errors, 'Version rollback failed; inspect the listed files');
    throw error;
  }
}
if (import.meta.main) {
  const [command, version, ...extra] = process.argv.slice(2);
  if (command === 'set' && !extra.length) setVersion('.', version);
  else if (command === 'check' && !version) console.log(checkVersion('.'));
  else throw new Error('Use release:check or release:version X.Y.Z');
}
