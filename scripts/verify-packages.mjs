// Checks each built TypeScript package against the dependency policy (docs/design.md, section 5),
// then runs publint and @arethetypeswrong/cli on it. Run after `pnpm build`. It also checks each
// Python distribution (python/*/pyproject.toml and its README) against the same policy.
import { execFileSync, execSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { publint } from 'publint';
import { formatMessage } from 'publint/utils';

const FORBIDDEN_SCRIPTS = ['preinstall', 'install', 'postinstall'];
const EXACT_VERSION = /^\d+\.\d+\.\d+(-[\w.]+)?$/;
// What a Python distribution may require besides the trialkit distributions: the technology that
// it integrates. The TypeScript packages list the same as peers.
const PYTHON_INTEGRATIONS = { 'trialkit-pytest': ['pytest'] };

/** Each rule returns the problems it finds in one package. */
const rules = [
  // Every package has zero runtime dependencies: model SDKs, runners and @trialkit/core are peers.
  // Optional and bundled dependencies add packages too.
  (pkg) => Object.keys(pkg.dependencies ?? {}).map((name) => `dependency ${name}: make it a peer`),
  (pkg) =>
    Object.keys(pkg.optionalDependencies ?? {}).map(
      (name) => `optional dependency ${name}: make it a peer`,
    ),
  (pkg) =>
    ['bundleDependencies', 'bundledDependencies']
      .filter((key) => pkg[key] === true || pkg[key]?.length > 0)
      .map((key) => `has ${key}: bundle nothing`),
  (pkg) =>
    Object.entries(pkg.peerDependencies ?? {}).flatMap(([name, range]) => {
      if (EXACT_VERSION.test(range) || range === 'workspace:*') {
        return [`peer ${name}@${range} is an exact pin (use a caret range or workspace:^)`];
      }
      if (range === '*' || (range.includes('>') && !range.includes('<'))) {
        return [`peer ${name}@${range} is open-ended; list each tested major`];
      }
      return [];
    }),
  (pkg) => FORBIDDEN_SCRIPTS.filter((s) => pkg.scripts?.[s]).map((s) => `has a "${s}" script`),
  (pkg) => (pkg.engines?.node ? [] : ['has no engines.node']),
  // An adapter's declarations reference trialkit types only, never the types of its peer.
  (pkg, dir) => {
    const peers = Object.keys(pkg.peerDependencies ?? {}).filter(
      (n) => !n.startsWith('@trialkit/'),
    );
    return readdirSync(join(dir, 'dist'), { recursive: true })
      .filter((file) => /\.d\.[cm]?ts$/.test(file))
      .flatMap((file) => {
        const text = readFileSync(join(dir, 'dist', file), 'utf8');
        return peers
          .filter((peer) => importsModule(text, peer))
          .map((peer) => `${file} imports ${peer}`);
      });
  },
];

/**
 * Each rule returns the problems it finds in one Python distribution: its `[project]` table, and
 * the names of all the Python distributions of the repository.
 */
const pythonRules = [
  // A requirement is a trialkit distribution or the technology that the package integrates, and it
  // has a lower and an upper bound. An extra is a requirement too.
  (project, names) =>
    requirementsOf(project).flatMap((text) => {
      const { name, clauses } = parseRequirement(text);
      const allowed = [...names, ...(PYTHON_INTEGRATIONS[project.name] ?? [])];
      const problems = allowed.includes(name)
        ? []
        : [`requirement ${text}: not a trialkit distribution or an integration of ${project.name}`];
      const exact = clauses.some(
        (clause) => clause.startsWith('===') || (clause.startsWith('==') && !clause.endsWith('*')),
      );
      const lower = clauses.some((c) => /^(>=|>|~=)/.test(c) || /^==.*\*$/.test(c));
      const upper = clauses.some((c) => /^(<=|<|~=)/.test(c) || /^==.*\*$/.test(c));
      if (exact) problems.push(`requirement ${text} is an exact pin (use a range: >=1,<2)`);
      else if (!lower || !upper) problems.push(`requirement ${text} is not bounded on both sides`);
      return problems;
    }),
  // The README is the page on PyPI, which cannot follow a relative link.
  (project) => {
    if (typeof project.readme !== 'string') return [];
    const path = join(project.dir, project.readme);
    if (!existsSync(path)) return [`${project.readme}: missing`];
    return relativeLinks(readFileSync(path, 'utf8')).map(
      (target) => `${project.readme}: link ${target} is relative; write the https:// address`,
    );
  },
];

let failed = false;
for (const dir of readdirSync('packages').map((name) => join('packages', name))) {
  const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
  console.log(`\n${pkg.name}`);

  const problems = rules.flatMap((rule) => rule(pkg, dir));
  const { messages } = await publint({ pkgDir: dir, level: 'suggestion', strict: true });
  problems.push(...messages.map((m) => `publint: ${formatMessage(m, pkg)}`));
  problems.push(...attw(pkg, dir));
  for (const problem of problems) console.log(`  ✗ ${problem}`);

  if (problems.length === 0) console.log('  ✓ policy, publint, attw');
  failed ||= problems.length > 0;
}

const pythonProjects = readPythonProjects();
const pythonNames = pythonProjects.map((project) => normalizeName(project.name));
for (const project of pythonProjects) {
  console.log(`\n${project.name}`);

  const problems = pythonRules.flatMap((rule) => rule(project, pythonNames));
  for (const problem of problems) console.log(`  ✗ ${problem}`);

  if (problems.length === 0) console.log('  ✓ requirements, README links');
  failed ||= problems.length > 0;
}
process.exitCode = failed ? 1 : 0;

/** True when declaration text imports the module or one of its subpaths. */
function importsModule(text, name) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(from |import\\(|types=)['"]${escaped}(/[^'"]*)?['"]`).test(text);
}

/** Runs @arethetypeswrong/cli on the tarball that pnpm would publish. */
function attw(pkg, dir) {
  // node16 profile: node10 resolution cannot see subpath exports, and TypeScript 7 removed it.
  // A package without a `require` condition is ESM only, so attw skips the CommonJS resolution.
  const profile = JSON.stringify(pkg.exports).includes('"require"') ? 'node16' : 'esm-only';
  const out = mkdtempSync(join(tmpdir(), 'trialkit-pack-'));
  try {
    // pnpm pack replaces the workspace: ranges, as pnpm publish does. (On Windows, npm pack also
    // fails on the hard links that the fixture workspaces make to dist.)
    execSync(`pnpm pack --pack-destination "${out}"`, { cwd: dir, stdio: 'pipe' });
    const tarball = join(out, readdirSync(out)[0]);
    execSync(`attw "${tarball}" --profile ${profile} --format ascii`, { stdio: 'pipe' });
    return [];
  } catch (error) {
    return [`attw:\n${error.stdout}${error.stderr}`];
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}

/**
 * The `[project]` table of each python/*\/pyproject.toml, with its folder as `dir`. Node.js has no
 * TOML parser, so this asks Python 3.11 (`tomllib`). `uv run` is how `pnpm lint` calls Python too.
 */
function readPythonProjects() {
  const program = `
import json, pathlib, tomllib

projects = []
for path in sorted(pathlib.Path("python").glob("*/pyproject.toml")):
    project = tomllib.loads(path.read_text("utf-8"))["project"]
    projects.append({"dir": path.parent.as_posix(), **project})
print(json.dumps(projects))
`;
  const stdout = execFileSync('uv', ['run', '--frozen', 'python', '-'], {
    encoding: 'utf8',
    input: program,
  });
  return JSON.parse(stdout);
}

/** The name as PEP 503 writes it: lower case, and one hyphen for each run of `-`, `_` and `.`. */
function normalizeName(name) {
  return name.toLowerCase().replace(/[-_.]+/g, '-');
}

/** The requirements of a distribution that its users install: its dependencies and its extras. */
function requirementsOf(project) {
  return [
    ...(project.dependencies ?? []),
    ...Object.values(project['optional-dependencies'] ?? {}).flat(),
  ];
}

/** The name and the version clauses (`['>=8', '<10']`) of a PEP 508 requirement. */
function parseRequirement(text) {
  const [requirement] = text.split(';');
  const match = /^\s*([A-Za-z0-9][A-Za-z0-9._-]*)\s*(?:\[[^\]]*\])?\s*(.*?)\s*$/.exec(requirement);
  if (!match) return { name: text, clauses: [] };
  const clauses = match[2]
    .replace(/^\(|\)$/g, '')
    .split(',')
    .map((clause) => clause.trim())
    .filter(Boolean);
  return { name: normalizeName(match[1]), clauses };
}

/**
 * The targets of the links of a Markdown text that PyPI cannot follow: the relative ones. An
 * address on the web, a mail address and a place in the page are fine.
 */
function relativeLinks(markdown) {
  // Code is not a link: `handlers[kind](event)` has the characters of one.
  const text = markdown.replace(/```[\s\S]*?```/g, '').replace(/`[^`\n]*`/g, '');
  const targets = [
    ...[...text.matchAll(/\]\(\s*<?([^)\s>]+)/g)].map((match) => match[1]),
    ...[...text.matchAll(/^\[[^\]]+\]:\s*(\S+)/gm)].map((match) => match[1]),
  ];
  return targets.filter((target) => !/^(https?:\/\/|mailto:|#)/.test(target));
}
