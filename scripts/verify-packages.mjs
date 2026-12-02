// Checks each built TypeScript package against the dependency policy (docs/design.md, section 5):
// its metadata (including the root Node.js floor), its `exports` and `typesVersions`, the modules
// that its `dist` imports, and the links of its README. It checks that each package, example and
// the site has a typecheck script. It runs publint and @arethetypeswrong/cli on each tarball,
// checks the Anthropic peer matrix and the packed CLI action pin, and checks each Python
// distribution against the same policy. All packages have one version. Last, it installs the
// tarballs into scratch projects and compiles and loads an app against them
// (scripts/install-test.mjs). Run after `pnpm build`. Each child process has a time limit
// (`child-process.mjs`); tests feed each rule a bad package.
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
} from 'node:fs';
import { builtinModules, createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { publint } from 'publint';
import { formatMessage } from 'publint/utils';
import semver from 'semver';
import typescript from 'typescript-5.4';
import { exec, execFile, formatChildFailure } from './child-process.mjs';
import { installTest } from './install-test.mjs';
import { moduleName, moduleReferences, moduleSourceReader } from './module-references.mjs';

const requireHere = createRequire(import.meta.url);

const REPOSITORY = 'https://github.com/lzehrung/trialkit';
const FORBIDDEN_SCRIPTS = ['preinstall', 'install', 'postinstall'];
const TRIALKIT_PACKAGE = /^(?:@trialkit\/|trialkit$)/;
const NODE_FLOOR = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  .engines.node;
// What a Python distribution may require besides the trialkit distributions: the technology that
// it integrates. The TypeScript packages list the same as peers.
const PYTHON_INTEGRATIONS = {
  trialkit: [],
  'pytest-trialkit': ['pytest'],
  'trialkit-cases': ['ruamel.yaml'],
  'trialkit-report-otel': ['opentelemetry-api'],
  'trialkit-replay': ['httpx', 'httpx2'],
};
// A peer can supply modules under other package names: Jest provides `@jest/globals` to the test
// files, and to the packages that they import.
const PROVIDED_BY_PEER = { jest: ['@jest/globals'] };
/** Required dual entries, with ESM and CommonJS types and code. */
const REQUIRED_SUBPATHS = {
  '@trialkit/judge': ['./generate', './anthropic', './typesafe'],
  '@trialkit/cases': ['./write', './traces'],
};
// The packages that run in every JavaScript runtime (AGENTS.md). Their declarations name no Node.js
// module, so an app that has no `@types/node` compiles them. A `node/` folder of `dist` may.
const neutralOverride = JSON.parse(
  readFileSync(new URL('../biome.json', import.meta.url), 'utf8'),
).overrides.find((override) => override.linter?.rules?.correctness?.noNodejsModules === 'error');
const neutralPattern = neutralOverride?.includes.find((pattern) =>
  /^packages\/\{[^}]+\}\/src\/\*\*$/.test(pattern),
);
if (neutralPattern === undefined)
  throw new Error('biome.json: missing runtime-neutral package list');
const RUNTIME_NEUTRAL = neutralPattern
  .match(/^packages\/\{([^}]+)\}/)[1]
  .split(',')
  .map((name) => `@trialkit/${name}`);

/** Files that the tarball of a package must hold, besides the ones that `exports` names. */
const PACKED_FILES = {
  '@trialkit/scorers': ['UNICODE-LICENSE'],
  '@trialkit/studio': [
    'dist/esm/child/child.js',
    'dist/esm/draft.js',
    'dist/esm/draft.d.ts',
    'dist/cjs/draft.js',
    'dist/cjs/draft.d.ts',
    'dist/cjs/package.json',
    'static/htmx.min.js',
    'static/htmx.LICENSE',
    'static/studio.css',
    'static/studio.js',
  ],
  '@trialkit/judge': [
    'dist/esm/anthropic.js',
    'dist/esm/anthropic.d.ts',
    'dist/cjs/anthropic.js',
    'dist/cjs/anthropic.d.ts',
    'dist/esm/typesafe.js',
    'dist/esm/typesafe.d.ts',
    'dist/cjs/typesafe.js',
    'dist/cjs/typesafe.d.ts',
    'dist/esm/generate.js',
    'dist/esm/generate.d.ts',
    'dist/esm/generation-templates.js',
    'dist/cjs/generate.js',
    'dist/cjs/generate.d.ts',
    'dist/cjs/generation-templates.js',
  ],
  '@trialkit/cases': [
    'dist/esm/write.js',
    'dist/esm/write.d.ts',
    'dist/cjs/write.js',
    'dist/cjs/write.d.ts',
    'dist/esm/traces.js',
    'dist/esm/traces.d.ts',
    'dist/cjs/traces.js',
    'dist/cjs/traces.d.ts',
  ],
};

/**
 * Each alternative of a peer range must have a floor, a ceiling and at least two stable releases.
 * Check the raw alternatives separately: SemVer can simplify an entire union to one of its sets.
 */
export function peerRangeProblems(pkg) {
  return Object.entries(pkg.peerDependencies ?? {}).flatMap(([name, range]) => {
    const raw = range === 'workspace:^' ? `^${pkg.version}` : String(range);
    for (const alternative of raw.split('||')) {
      const reason = supportProblem(alternative.trim());
      if (reason) return [`peer ${name}@${range} ${reason}`];
    }
    return [];
  });
}

function supportProblem(text) {
  const exact = 'is an exact pin (use a caret range or workspace:^)';
  const open = 'is open-ended; list each tested major';
  if (text === 'workspace:*') return exact;
  if (text === 'latest') return open;
  let range;
  try {
    range = new semver.Range(text);
  } catch {
    return 'is not a valid bounded version range';
  }
  const [bounds] = range.set;
  if (bounds.some(({ operator, value }) => operator === '' && value !== '')) return exact;
  const ceiling = bounds.some(({ operator }) => operator.startsWith('<'));
  if (!(ceiling && declaresFloor(range))) return open;
  const minimum = semver.minVersion(range);
  const firstStable = minimum && `${minimum.major}.${minimum.minor}.${minimum.patch}`;
  if (!(firstStable && range.test(firstStable))) return 'admits no stable release';
  return range.test(semver.inc(firstStable, 'patch')) ? undefined : exact;
}

function declaresFloor(range) {
  const lower = ({ operator }) => operator.startsWith('>');
  if (range.set[0].some(lower)) return true;
  // SemVer discards >=0.0.0 even when the author declared it. Lift zero majors to
  // reveal that comparator without guessing what the operators or hyphen endpoints mean.
  // Only the original range determines which releases are supported.
  const shifted = range.raw.replace(/(?<![\w.+-])v*0(?=[. +]|$)/g, '1');
  return shifted !== range.raw && new semver.Range(shifted).set[0].some(lower);
}

/**
 * Each rule returns the problems it finds in one package: from its package.json, its folder, and
 * the modules that its dist imports (`scanImports`).
 */
export const rules = [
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
  peerRangeProblems,
  (pkg) => FORBIDDEN_SCRIPTS.filter((s) => pkg.scripts?.[s]).map((s) => `has a "${s}" script`),
  (pkg) => {
    if (!pkg.engines?.node) return ['has no engines.node'];
    return pkg.engines.node === NODE_FLOOR
      ? []
      : [`engines.node is ${JSON.stringify(pkg.engines.node)}; expected ${NODE_FLOOR}`];
  },
  metadataProblems,
  studioProblems,
  requiredSubpathProblems,
  exportsProblems,
  typesVersionsProblems,
  readmeProblems,
  undeclaredImports,
  peerTypes,
  nodeTypes,
];

/**
 * Each rule returns the problems it finds in one Python distribution: its `[project]` table, the
 * names of all the Python distributions of the repository, and the version of the npm packages
 * (undefined when they do not agree).
 */
export const pythonRules = [
  // A requirement is a trialkit distribution or the technology that the package integrates, and it
  // has a lower and an upper bound. An extra is a requirement too.
  (project, names) => {
    const allowed = [...names, ...(PYTHON_INTEGRATIONS[project.name] ?? [])].map(normalizeName);
    return project.requirements.flatMap(({ text, name, problem }) => {
      const problems = [];
      if (name !== undefined && !allowed.includes(name))
        problems.push(
          `requirement ${text}: not a trialkit distribution or an integration of ${project.name}`,
        );
      if (problem) problems.push(`requirement ${text} ${problem}`);
      return problems;
    });
  },
  // The distributions release with the npm packages, under one version. A requirement on another
  // trialkit distribution accepts that version up to the next minor (the next major from 1.0): the
  // range that the npm peers on @trialkit/core have.
  (project, names, version) => {
    if (version === undefined) return [];
    const problems = [];
    if (project.version !== version) {
      problems.push(`version ${project.version} differs from the npm packages' ${version}`);
    }
    const wanted = [`>=${version}`, `<${nextBreaking(version)}`];
    const sorted = [...wanted].sort();
    for (const { text, name, clauses } of project.requirements) {
      if (names.includes(name) && !isDeepStrictEqual(clauses, sorted)) {
        problems.push(`requirement ${text}: write ${name}${wanted.join(',')}`);
      }
    }
    return problems;
  },
  // The page of the distribution on PyPI links to the code and to the issues.
  (project) => {
    const urls = project.urls ?? {};
    const problems = [];
    if (urls.Repository !== REPOSITORY) problems.push(`urls.Repository is not ${REPOSITORY}`);
    if (urls.Issues !== `${REPOSITORY}/issues`)
      problems.push(`urls.Issues is not ${REPOSITORY}/issues`);
    if (!urls.Homepage) problems.push('has no urls.Homepage');
    if (!project.keywords?.includes('trialkit'))
      problems.push('keywords do not include "trialkit"');
    return problems;
  },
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

/** Each package, example and the site must participate in `pnpm -r typecheck`. */
export function typecheckWorkspaceProblems(root) {
  const dirs = ['site'];
  for (const group of ['packages', 'examples']) {
    for (const entry of readdirSync(join(root, group), { withFileTypes: true })) {
      if (entry.isDirectory()) dirs.push(join(group, entry.name));
    }
  }
  return dirs.flatMap((dir) => {
    const manifest = join(root, dir, 'package.json');
    if (!existsSync(manifest)) return [];
    const pkg = JSON.parse(readFileSync(manifest, 'utf8'));
    return typeof pkg.scripts?.typecheck === 'string' && pkg.scripts.typecheck.trim() !== ''
      ? []
      : [`${dir}: missing typecheck script`];
  });
}

let failed = false;

if (import.meta.main) await main();

async function main() {
  failed = false;
  await withVerificationScratch(verify);
  process.exitCode = failed ? 1 : 0;
}

/** Keep canonical scratch paths and report a folder that remains after removal retries. */
export async function withVerificationScratch(run) {
  const base = process.env.VERIFY_SCRATCH_ROOT || tmpdir();
  const scratch = realpathSync.native(mkdtempSync(join(base, 'trialkit-verify-')));
  try {
    return await run(scratch);
  } finally {
    removeVerificationScratch(scratch);
  }
}

function removeVerificationScratch(scratch) {
  try {
    rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch (error) {
    throw new Error(`could not remove verification scratch folder ${scratch}`, { cause: error });
  }
}

async function verify(scratchDir) {
  report('workspaces', 'typecheck scripts', typecheckWorkspaceProblems(process.cwd()));
  const packages = readdirSync('packages', { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()
    .map((name) => join('packages', name))
    .map((dir) => ({ dir, pkg: JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) }));
  const tarballs = [];
  const entryPeers = new Map();
  for (const { dir, pkg } of packages) {
    const scanned = scanImports(dir);
    for (const [specifier, peers] of entryPeerReferences(scanned, pkg)) {
      entryPeers.set(specifier, peers);
    }
    const problems = rules.flatMap((rule) => rule(pkg, dir, scanned));
    const { messages } = await publint({ pkgDir: dir, level: 'suggestion', strict: true });
    problems.push(...messages.map((m) => `publint: ${formatMessage(m, pkg)}`));
    const packed = pack(dir, pkg, join(scratchDir, 'tarballs'));
    if (packed.problem) problems.push(packed.problem);
    else {
      tarballs.push(packed.tarball);
      problems.push(...attw(pkg, packed.tarball));
      problems.push(...packedFilesProblems(pkg, packed.tarball));
      if (pkg.name === 'trialkit')
        problems.push(...actionPinProblems(packed.tarball, process.cwd()));
    }
    report(pkg.name, 'policy, metadata, exports, imports, README, publint, attw', problems);
  }

  // All packages release together, so they have one version.
  const versions = [...new Set(packages.map(({ pkg }) => pkg.version))];
  report(
    'all packages',
    `one version, ${versions[0]}`,
    versions.length === 1
      ? []
      : [`${versions.length} versions (${versions.join(', ')}): the packages release together`],
  );

  const installed =
    tarballs.length === packages.length
      ? installTest(scratchDir, tarballs, entryPeers)
      : { problems: ['not every package packed, so nothing was installed'], report: [] };
  report(
    'install test (packed app types and strict npm/pnpm runner consumers)',
    'tarballs install and work',
    installed.problems,
    installed.report,
  );

  const pythonProjects = readPythonProjects();
  const pythonNames = pythonProjects.map((project) => normalizeName(project.name));
  for (const project of pythonProjects) {
    const problems = pythonRules.flatMap((rule) =>
      rule(project, pythonNames, versions.length === 1 ? versions[0] : undefined),
    );
    report(project.name, 'requirements, version, metadata, README links', problems);
  }
}

/** Prints the result of one check: its lines, then a ✗ for each problem, or one ✓. */
function report(title, ok, problems, lines = []) {
  console.log(`\n${title}`);
  for (const line of lines) console.log(`  ${line}`);
  for (const problem of problems) console.log(`  ✗ ${problem}`);
  if (problems.length === 0) console.log(`  ✓ ${ok}`);
  failed ||= problems.length > 0;
}

/**
 * The fields that the page of the package on npm shows, and that provenance, trusted publishing
 * and license scanners read. The scorer package also distributes the Unicode casing data.
 */
function metadataProblems(pkg, dir) {
  const directory = `packages/${basename(dir)}`;
  const wanted = {
    repository: { type: 'git', url: `git+${REPOSITORY}.git`, directory },
    homepage: `${REPOSITORY}/tree/main/${directory}#readme`,
    bugs: { url: `${REPOSITORY}/issues` },
    license: pkg.name === '@trialkit/scorers' ? 'MIT AND Unicode-3.0' : 'MIT',
  };
  const problems = Object.entries(wanted)
    .filter(([key, value]) => !isDeepStrictEqual(pkg[key], value))
    .map(
      ([key, value]) => `${key} is ${JSON.stringify(pkg[key])}, expected ${JSON.stringify(value)}`,
    );
  // A scoped package publishes as restricted unless it says otherwise.
  if (pkg.publishConfig?.access !== 'public') problems.push('publishConfig.access is not "public"');
  if (!pkg.keywords?.includes('trialkit')) problems.push('keywords do not include "trialkit"');
  return problems;
}

/** Studio's bin and static page assets are part of its published package. */
function studioProblems(pkg) {
  if (pkg.name !== '@trialkit/studio') return [];
  const problems = [];
  const peers = Object.keys(pkg.peerDependencies ?? {}).sort();
  if (!isDeepStrictEqual(peers, ['@trialkit/core', 'trialkit'])) {
    problems.push('Studio must have @trialkit/core and trialkit as its only peers');
  }
  if (!isDeepStrictEqual(pkg.bin, { 'trialkit-studio': './dist/esm/bin.js' })) {
    problems.push('Studio must expose trialkit-studio as ./dist/esm/bin.js');
  }
  const draft = {
    import: { types: './dist/esm/draft.d.ts', default: './dist/esm/draft.js' },
    require: { types: './dist/cjs/draft.d.ts', default: './dist/cjs/draft.js' },
  };
  if (!isDeepStrictEqual(pkg.exports?.['./draft'], draft)) {
    problems.push('Studio must expose ./draft with ESM and CommonJS types and code');
  }
  if (!pkg.files?.includes('static')) problems.push('Studio files must include static');
  return problems;
}

function requiredSubpathProblems(pkg) {
  return (REQUIRED_SUBPATHS[pkg.name] ?? []).flatMap((subpath) => {
    const name = subpath.slice(2);
    const entry = {
      import: { types: `./dist/esm/${name}.d.ts`, default: `./dist/esm/${name}.js` },
      require: { types: `./dist/cjs/${name}.d.ts`, default: `./dist/cjs/${name}.js` },
    };
    return isDeepStrictEqual(pkg.exports?.[subpath], entry)
      ? []
      : [`${pkg.name} must expose ${subpath} with ESM and CommonJS types and code`];
  });
}

/** Inspect the archive itself, not the workspace's static or dist directories. */
export function packedFilesProblems(pkg, tarball) {
  const wanted = PACKED_FILES[pkg.name];
  if (wanted === undefined) return [];
  let files;
  try {
    // A Windows drive prefix looks like a remote host to GNU tar; use a filename in its directory.
    files = new Set(
      execFile('tar', ['-tzf', basename(tarball)], {
        cwd: dirname(tarball),
        encoding: 'utf8',
        stdio: 'pipe',
      }).split(/\r?\n/),
    );
  } catch (error) {
    return [`could not list the tarball of ${pkg.name}: ${error.message}`];
  }
  return wanted
    .filter((file) => !files.has(`package/${file}`))
    .map((file) => `packed ${pkg.name} is missing ${file}`);
}

/** The packed CLI must pin a commit that actually contains the action. */
export function actionPinProblems(tarball, repository, env) {
  let source;
  try {
    source = execFile(
      'tar',
      ['-xOzf', basename(tarball), 'package/dist/esm/commands/init/action-commit.js'],
      {
        cwd: dirname(tarball),
        encoding: 'utf8',
        stdio: 'pipe',
      },
    );
  } catch (error) {
    return [`packed trialkit action pin cannot be read: ${error.message}`];
  }
  const match = /export const ACTION_COMMIT = ['"]([a-f0-9]{40})['"];/.exec(source);
  if (!match) return ['packed trialkit action pin is not a 40-hex commit'];
  try {
    execFile('git', ['cat-file', '-e', `${match[1]}:action/action.yml`], {
      cwd: repository,
      env,
      stdio: 'pipe',
    });
  } catch {
    return [`packed trialkit action pin ${match[1]} does not contain action/action.yml`];
  }
  return [];
}

/**
 * Each entry of `exports` is dual (`import` and `require`, each with `types` and `default`) or
 * ESM only (`types` and `default`). An entry with `import` alone is invisible to TypeScript in a
 * CommonJS project. `types` is the file that `moduleResolution: node10` reads for the root: that
 * resolution ignores `exports`.
 */
function exportsProblems(pkg, dir) {
  const problems = [];
  for (const [subpath, file] of typesFiles(pkg)) {
    if (file === undefined) {
      problems.push(
        `exports ${subpath}: write import and require, each with types and default, or types and default alone`,
      );
    } else if (!existsSync(join(dir, file)))
      problems.push(`exports ${subpath}: ${file} is missing`);
  }
  const root = typesFiles(pkg).get('.');
  if (root !== undefined && pkg.types !== root) {
    problems.push(`types is ${JSON.stringify(pkg.types)}, expected ${JSON.stringify(root)}`);
  }
  return problems;
}

/**
 * `moduleResolution: node10` ignores `exports`, so it cannot see a subpath such as
 * `@trialkit/core/node`. `typesVersions` points it to the types of each subpath.
 */
function typesVersionsProblems(pkg) {
  const problems = [];
  const mapped = pkg.typesVersions?.['*'] ?? {};
  if (Object.keys(pkg.typesVersions ?? {}).some((range) => range !== '*')) {
    problems.push('typesVersions: use the range "*" only');
  }
  const subpaths = [...typesFiles(pkg)].filter(([subpath, file]) => subpath !== '.' && file);
  for (const [subpath, file] of subpaths) {
    const key = subpath.slice(2);
    if (!isDeepStrictEqual(mapped[key], [file])) {
      problems.push(
        `typesVersions["*"]["${key}"] is ${JSON.stringify(mapped[key])}, expected ["${file}"]`,
      );
    }
  }
  for (const key of Object.keys(mapped)) {
    if (!subpaths.some(([subpath]) => subpath === `./${key}`)) {
      problems.push(`typesVersions["*"]["${key}"] has no entry in exports`);
    }
  }
  return problems;
}

/** The file with the types of each entry of `exports`, or undefined for an entry of a bad shape. */
function typesFiles(pkg) {
  const files = new Map();
  for (const [subpath, conditions] of Object.entries(pkg.exports ?? {})) {
    if (subpath !== './package.json') files.set(subpath, typesFileOf(conditions));
  }
  return files;
}

/** The types of a dual entry come from `require`: node10 is a CommonJS resolution. */
function typesFileOf(conditions) {
  if (typeof conditions !== 'object' || conditions === null) return undefined;
  const typed = (value) => typeof value?.types === 'string' && typeof value?.default === 'string';
  if (typed(conditions.import) && typed(conditions.require)) return conditions.require.types;
  const esmOnly = !('import' in conditions || 'require' in conditions);
  return typed(conditions) && esmOnly ? conditions.types : undefined;
}

/** The README is the page on npm, which cannot follow a relative link. */
function readmeProblems(_pkg, dir) {
  const path = join(dir, 'README.md');
  if (!existsSync(path)) return ['README.md: missing'];
  return relativeLinks(readFileSync(path, 'utf8')).map(
    (target) => `README.md: link ${target} is relative; write the https:// address`,
  );
}

function peerNames(pkg) {
  const direct = Object.keys(pkg.peerDependencies ?? {});
  return new Set(direct.flatMap((name) => [name, ...(PROVIDED_BY_PEER[name] ?? [])]));
}

/** Every module that the code of a package imports is a peer, Node.js or the package itself. */
function undeclaredImports(pkg, _dir, { external }) {
  const declared = peerNames(pkg).add(pkg.name);
  const files = new Map();
  for (const { name, file } of external) {
    if (declared.has(name)) continue;
    files.set(name, [...(files.get(name) ?? []), file]);
  }
  return [...files].map(
    ([name, where]) =>
      `dist imports ${name}, which is not a peer (in ${where.slice(0, 2).join(', ')})`,
  );
}

/** An adapter's declarations reference trialkit types only, never the types of its peer. */
function peerTypes(pkg, _dir, { external }) {
  const peers = Object.keys(pkg.peerDependencies ?? {}).filter(
    (name) => !TRIALKIT_PACKAGE.test(name),
  );
  const found = external.filter(({ declaration, name }) => declaration && peers.includes(name));
  return [...new Set(found.map(({ file, name }) => `${file} imports ${name}`))];
}

/**
 * The declarations of a runtime-neutral package need no type of Node.js, except in a `node/` folder:
 * an app without `@types/node` could not compile them. A type of Node.js is a built-in module, a
 * reference to `@types/node`, or a name of the `NodeJS` namespace, such as `NodeJS.Timeout`.
 */
function nodeTypes(pkg, _dir, { files }) {
  if (!RUNTIME_NEUTRAL.includes(pkg.name)) return [];
  const problems = new Set();
  for (const [file, { source, imports, types, declaration }] of files) {
    if (!declaration || file.split('/').includes('node')) continue;
    const modules = [...imports, ...types].filter(
      (specifier) => isBuiltin(specifier) || moduleName(specifier) === '@types/node',
    );
    for (const name of [...modules, ...nodeNamespaceNames(source)]) {
      problems.add(`${file} refers to Node.js (${name}): give that member a type of its own`);
    }
  }
  return [...problems];
}

/**
 * The names under `NodeJS` (`NodeJS.Timeout`) that a declaration file uses as a type or as a base
 * type. The compiler parses the file, so text in a comment or a string literal names nothing.
 */
function nodeNamespaceNames(source) {
  const found = [];
  const visit = (node) => {
    if (firstName(node) === 'NodeJS') found.push(node.getText(source));
    else typescript.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

/** The first name of `A.B.C` as a type (`QualifiedName`) or as a base type (`PropertyAccessExpression`). */
function firstName(node) {
  let name = node;
  while (typescript.isQualifiedName(name) || typescript.isPropertyAccessExpression(name)) {
    name = typescript.isQualifiedName(name) ? name.left : name.expression;
  }
  return name !== node && typescript.isIdentifier(name) ? name.text : undefined;
}

/** Index the built files once for policy checks and entry traversal. */
export function scanImports(dir, read = readFileSync) {
  const dist = join(dir, 'dist');
  const files = new Map();
  const external = [];
  const readSource = moduleSourceReader();
  for (const path of readdirSync(dist, { recursive: true })) {
    if (!/\.(?:[cm]?js|d\.[cm]?ts)$/.test(path)) continue;
    const file = path.replaceAll('\\', '/');
    const declaration = /\.d\.[cm]?ts$/.test(file);
    const full = join(dist, path);
    const source = readSource(full, read(full, 'utf8'));
    const references = moduleReferences(source);
    files.set(file, { ...references, declaration, source: declaration ? source : undefined });
    for (const specifier of [...references.imports, ...references.types]) {
      if (isExternal(specifier)) external.push({ name: moduleName(specifier), file, declaration });
    }
  }
  return { files, external };
}

/** A module that a package has to declare: not a relative path, not built into Node.js. */
function isExternal(specifier) {
  return !(/^[./]/.test(specifier) || isBuiltin(specifier));
}

/** A module built into Node.js: `node:fs`, `fs/promises`, `perf_hooks`. */
function isBuiltin(specifier) {
  return specifier.startsWith('node:') || builtinModules.includes(moduleName(specifier));
}

/** The declared external peer names each entry can reference. A reference does not imply a load. */
export function entryPeerReferences({ files }, pkg) {
  const entries = new Map();
  const declared = peerNames(pkg);
  for (const [subpath, conditions] of Object.entries(pkg.exports)) {
    if (subpath === './package.json') continue;
    const peers = new Set();
    const seen = new Set();
    for (const file of [
      conditions.default,
      conditions.import?.default,
      conditions.require?.default,
    ]) {
      if (typeof file === 'string' && file.startsWith('./dist/')) {
        collectPeers(files, posix.normalize(file.slice(7)), seen, declared, peers);
      }
    }
    if (peers.size > 0) entries.set(pkg.name + subpath.slice(1), peers);
  }
  return entries;
}

/** Walk only the files in this package. A missing build target is reported by publint. */
function collectPeers(files, file, seen, declared, peers) {
  const entry = files.get(file);
  if (seen.has(file) || !entry || entry.declaration) return;
  seen.add(file);
  for (const specifier of entry.imports) {
    if (specifier.startsWith('.')) {
      collectPeers(files, posix.join(posix.dirname(file), specifier), seen, declared, peers);
    } else if (isExternal(specifier)) {
      const name = moduleName(specifier);
      if (declared.has(name) && !TRIALKIT_PACKAGE.test(name)) peers.add(name);
    }
  }
}

/**
 * Makes the tarball of a package with `pnpm pack`, which replaces the `workspace:` ranges as
 * `pnpm publish` does. (On Windows, `npm pack` also fails on the hard links that the fixture
 * workspaces make to dist.)
 */
export function pack(dir, pkg, destination) {
  mkdirSync(destination, { recursive: true });
  try {
    exec(`pnpm pack --pack-destination "${destination}"`, { cwd: dir, stdio: 'pipe' });
  } catch (error) {
    return { problem: `pnpm pack:\n${formatChildFailure(error)}` };
  }
  const file = `${pkg.name.replace('@', '').replace('/', '-')}-${pkg.version}.tgz`;
  return { tarball: join(destination, file) };
}

/** Runs @arethetypeswrong/cli on the tarball that pnpm would publish. */
export function attw(pkg, tarball) {
  // node10 cannot see subpath exports; typesVersions and the install test cover it.
  const entries = Object.entries(pkg.exports).filter(([subpath]) => subpath !== './package.json');
  const dual = entries.filter(([, conditions]) => conditions?.require !== undefined);
  const esmOnly = entries.filter(([, conditions]) => conditions?.require === undefined);
  const profiles = [];
  if (dual.length > 0 && esmOnly.length > 0) {
    profiles.push(['esm-only']);
    profiles.push([
      'node16',
      '--entrypoints',
      ...dual.map(([subpath]) => subpath.replace(/^\.\//, '')),
    ]);
  } else {
    profiles.push([dual.length > 0 ? 'node16' : 'esm-only']);
  }
  const problems = [];
  for (const [profile, ...extra] of profiles) {
    try {
      execFile(
        process.execPath,
        [attwCommand(), tarball, '--profile', profile, '--format', 'ascii', ...extra],
        { stdio: 'pipe' },
      );
    } catch (error) {
      problems.push(`attw (${profile}):\n${formatChildFailure(error)}`);
    }
  }
  return problems;
}

/** The script of @arethetypeswrong/cli, so that `node scripts/verify-packages.mjs` needs no pnpm. */
function attwCommand() {
  const manifest = requireHere.resolve('@arethetypeswrong/cli/package.json');
  const { bin } = JSON.parse(readFileSync(manifest, 'utf8'));
  return join(dirname(manifest), bin.attw);
}

/** Read project metadata and normalized PEP 508 requirements through the synced uv environment. */
export function readPythonProjects(root = '.') {
  const script = fileURLToPath(new URL('python-projects.py', import.meta.url));
  const stdout = execFile('uv', ['run', '--frozen', 'python', script, root], { encoding: 'utf8' });
  return JSON.parse(stdout);
}

/** The name as PEP 503 writes it: lower case, and one hyphen for each run of `-`, `_` and `.`. */
function normalizeName(name) {
  return name.toLowerCase().replace(/[-_.]+/g, '-');
}

/** The first version that a release of this one may break: the next minor, or from 1.0 the next major. */
function nextBreaking(version) {
  const [major, minor] = version.split('.').map(Number);
  return major === 0 ? `0.${minor + 1}` : `${major + 1}`;
}

/**
 * The targets of the links of a Markdown text that npm and PyPI cannot follow: the relative ones.
 * An address on the web, a mail address and a place in the page are fine.
 */
export function relativeLinks(markdown) {
  // Code is not a link: `handlers[kind](event)` has the characters of one.
  const text = markdown.replace(/```[\s\S]*?```/g, '').replace(/`[^`\n]*`/g, '');
  const targets = [
    ...[...text.matchAll(/\]\(\s*<?([^)\s>]+)/g)].map((match) => match[1]),
    ...[...text.matchAll(/^\[[^\]]+\]:\s*(\S+)/gm)].map((match) => match[1]),
  ];
  return targets.filter((target) => !/^(https?:\/\/|mailto:|#)/.test(target));
}
