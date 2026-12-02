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
import { isDeepStrictEqual } from 'node:util';
import { publint } from 'publint';
import { formatMessage } from 'publint/utils';
import { exec, execFile } from './child-process.mjs';
import { installTest } from './install-test.mjs';

const requireHere = createRequire(import.meta.url);

const REPOSITORY = 'https://github.com/lzehrung/trialkit';
const FORBIDDEN_SCRIPTS = ['preinstall', 'install', 'postinstall'];
const EXACT_VERSION = /^\d+\.\d+\.\d+(-[\w.]+)?$/;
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

// The scanner of TypeScript 5.4 (a devDependency, with the compiler that the install test uses
// for the lowest supported TypeScript) finds the imports of a file, and ignores comments.
let typescript;
try {
  typescript = requireHere('typescript-5.4');
} catch (error) {
  throw new Error('typescript-5.4 is not installed: run pnpm install', { cause: error });
}

/**
 * The problems of the peer ranges of one package. A range is a list of alternatives separated by
 * `||`. Each alternative must be bounded and must not pin one version: each tested major has a
 * caret range of its own (`^4.1.12 || ^5.0.3`). A test of the whole text let `^1.0.0 || *` and
 * `>=1 <3 || >=4` pass.
 */
export function peerRangeProblems(pkg) {
  return Object.entries(pkg.peerDependencies ?? {}).flatMap(([name, range]) => {
    const alternatives = String(range)
      .split('||')
      .map((alternative) => alternative.trim());
    if (alternatives.some(isExactPin)) {
      return [`peer ${name}@${range} is an exact pin (use a caret range or workspace:^)`];
    }
    if (alternatives.some(isOpenEnded)) {
      return [`peer ${name}@${range} is open-ended; list each tested major`];
    }
    return [];
  });
}

/** One version with no operator (`1.2.3`, `=1.2.3`), or `workspace:*`, which packs as one version. */
function isExactPin(alternative) {
  return EXACT_VERSION.test(alternative.replace(/^[=v]/, '')) || alternative === 'workspace:*';
}

/** `*`, no range at all, or a lower bound without an upper bound (`>=4`). */
function isOpenEnded(alternative) {
  const any = ['', '*', 'x', 'X', 'latest'].includes(alternative);
  return any || (alternative.includes('>') && !alternative.includes('<'));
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
  (project, names) =>
    requirementsOf(project).flatMap((text) => {
      const { name, clauses } = parseRequirement(text);
      // PEP 503: `ruamel.yaml` and `ruamel-yaml` name one distribution.
      const normal = (value) => value.toLowerCase().replace(/[-_.]+/g, '-');
      const allowed = [...names, ...(PYTHON_INTEGRATIONS[project.name] ?? [])].map(normal);
      const problems = allowed.includes(normal(name))
        ? []
        : [`requirement ${text}: not a trialkit distribution or an integration of ${project.name}`];
      const exact = clauses.some(
        (clause) => clause.startsWith('===') || (clause.startsWith('==') && !clause.endsWith('*')),
      );
      const lower = clauses.some((c) => /^(>=|>|~=)/.test(c) || /^==.*\*$/.test(c));
      const upper = clauses.some((c) => /^(<=|<|~=)/.test(c) || /^==.*\*$/.test(c));
      if (exact) problems.push(`requirement ${text} is an exact pin (use a range: >=1,<2)`);
      else if (!(lower && upper)) problems.push(`requirement ${text} is not bounded on both sides`);
      return problems;
    }),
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
    for (const text of requirementsOf(project)) {
      const { name, clauses } = parseRequirement(text);
      if (names.includes(name) && !isDeepStrictEqual([...clauses].sort(), [...wanted].sort())) {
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
  const scratch = realpathSync.native(mkdtempSync(join(tmpdir(), 'trialkit-verify-')));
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
  const needsPeer = new Set();
  for (const { dir, pkg } of packages) {
    const imports = scanImports(dir);
    // An entry that imports a peer needs it installed to load. (The test of its types does not.)
    for (const specifier of entriesImportingPeer(dir, pkg)) needsPeer.add(specifier);
    const problems = rules.flatMap((rule) => rule(pkg, dir, imports));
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

  // Case generation must load in a project that has no model SDK and no YAML parser.
  report(
    'case generation entries',
    'load without a peer',
    ['@trialkit/judge/generate', '@trialkit/cases/write']
      .filter((specifier) => needsPeer.has(specifier))
      .map((specifier) => `${specifier} imports a peer, so a project without it cannot load it`),
  );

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
      ? installTest(scratchDir, tarballs, needsPeer)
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
export function actionPinProblems(tarball, repository) {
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

/** Every module that the code of a package imports is a peer, Node.js or the package itself. */
function undeclaredImports(pkg, _dir, imports) {
  const declared = new Set([pkg.name, ...Object.keys(pkg.peerDependencies ?? {})]);
  for (const peer of Object.keys(pkg.peerDependencies ?? {})) {
    for (const name of PROVIDED_BY_PEER[peer] ?? []) declared.add(name);
  }
  const files = new Map();
  for (const { name, file } of imports) {
    if (declared.has(name)) continue;
    files.set(name, [...(files.get(name) ?? []), file]);
  }
  return [...files].map(
    ([name, where]) =>
      `dist imports ${name}, which is not a peer (in ${where.slice(0, 2).join(', ')})`,
  );
}

/** An adapter's declarations reference trialkit types only, never the types of its peer. */
function peerTypes(pkg, _dir, imports) {
  const peers = Object.keys(pkg.peerDependencies ?? {}).filter(
    (name) => !TRIALKIT_PACKAGE.test(name),
  );
  const found = imports.filter(({ declaration, name }) => declaration && peers.includes(name));
  return [...new Set(found.map(({ file, name }) => `${file} imports ${name}`))];
}

/**
 * The declarations of a runtime-neutral package need no type of Node.js, except in a `node/` folder:
 * an app without `@types/node` could not compile them. A type of Node.js is a built-in module, a
 * reference to `@types/node`, or a name of the `NodeJS` namespace, such as `NodeJS.Timeout`.
 */
function nodeTypes(pkg, dir) {
  if (!RUNTIME_NEUTRAL.includes(pkg.name)) return [];
  const problems = new Set();
  for (const { file, text, declaration } of distFiles(dir)) {
    if (!declaration || file.split('/').includes('node')) continue;
    const modules = specifiersOf(text).filter(
      (specifier) => isBuiltin(specifier) || moduleName(specifier) === '@types/node',
    );
    for (const name of [...modules, ...nodeNamespaceNames(file, text)]) {
      problems.add(`${file} refers to Node.js (${name}): give that member a type of its own`);
    }
  }
  return [...problems];
}

/**
 * The names under `NodeJS` (`NodeJS.Timeout`) that a declaration file uses as a type or as a base
 * type. The compiler parses the file, so text in a comment or a string literal names nothing.
 */
function nodeNamespaceNames(file, text) {
  const kind = typescript.ScriptKind.TS;
  const source = typescript.createSourceFile(
    file,
    text,
    typescript.ScriptTarget.Latest,
    false,
    kind,
  );
  const found = [];
  const visit = (node) => {
    if (firstName(node) === 'NodeJS') found.push(text.slice(node.getStart(source), node.end));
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

/** The JavaScript and declaration files of `dist`: `{ file, text, declaration }`, `file` with `/`. */
function distFiles(dir) {
  return readdirSync(join(dir, 'dist'), { recursive: true })
    .filter((file) => /\.(?:[cm]?js|d\.[cm]?ts)$/.test(file))
    .map((file) => ({
      file: file.replaceAll('\\', '/'),
      text: readFileSync(join(dir, 'dist', file), 'utf8'),
      declaration: /\.d\.[cm]?ts$/.test(file),
    }));
}

/**
 * The module specifiers of one file. The scanner of TypeScript finds each `import`,
 * `export ... from`, `import()`, `require()` and `/// <reference types>` (as `@types/...`), and
 * skips comments.
 */
function specifiersOf(text) {
  const { importedFiles, typeReferenceDirectives } = typescript.preProcessFile(text, true, true);
  return [
    ...importedFiles.map((i) => i.fileName),
    ...typeReferenceDirectives.map((i) => `@types/${i.fileName}`),
  ];
}

/** The module specifiers of the files of `dist`: JavaScript and declarations. */
function distSpecifiers(dir) {
  return distFiles(dir).flatMap(({ file, text, declaration }) =>
    specifiersOf(text).map((specifier) => ({ specifier, file, declaration })),
  );
}

/**
 * The modules that the files of `dist` import: JavaScript and declarations. Relative paths and
 * the built-in modules of Node.js are left out.
 */
export function scanImports(dir) {
  return distSpecifiers(dir)
    .filter(({ specifier }) => isExternal(specifier))
    .map(({ specifier, file, declaration }) => ({
      name: moduleName(specifier),
      file,
      declaration,
    }));
}

/** The package that a module specifier names: `@scope/name` or `name`, without a subpath. */
function moduleName(specifier) {
  const [first, second] = specifier.split('/');
  return first.startsWith('@') ? `${first}/${second}` : first;
}

/** A module that a package has to declare: not a relative path, not built into Node.js. */
function isExternal(specifier) {
  return !(/^[./]/.test(specifier) || isBuiltin(specifier));
}

/** A module built into Node.js: `node:fs`, `fs/promises`, `perf_hooks`. */
function isBuiltin(specifier) {
  return specifier.startsWith('node:') || builtinModules.includes(moduleName(specifier));
}

/**
 * The specifiers of the entries that Node.js cannot load without a peer, for example
 * `@trialkit/judge/ai-sdk`. A package can have entries that need no peer.
 */
export function entriesImportingPeer(dir, pkg) {
  return Object.entries(pkg.exports)
    .filter(([subpath]) => subpath !== './package.json')
    .filter(([, conditions]) =>
      [conditions.default, conditions.import?.default, conditions.require?.default]
        .filter((file) => typeof file === 'string')
        .some((file) => importsPeer(dir, file.replace(/^\.\/dist\//, ''), new Set())),
    )
    .map(([subpath]) => pkg.name + subpath.slice(1));
}

/**
 * True when the file of `dist`, or a file that it imports, imports a module that is not a
 * trialkit package: the peer supplies it. `seen` keeps the walk out of an import cycle. A file that
 * is missing imports nothing here: publint reports it.
 */
function importsPeer(dir, file, seen) {
  const path = join(dir, 'dist', file);
  if (seen.has(file) || !existsSync(path)) return false;
  seen.add(file);
  const { importedFiles } = typescript.preProcessFile(readFileSync(path, 'utf8'), true, true);
  return importedFiles.some(({ fileName }) =>
    fileName.startsWith('.')
      ? importsPeer(dir, posix.join(posix.dirname(file), fileName), seen)
      : isExternal(fileName) && !TRIALKIT_PACKAGE.test(moduleName(fileName)),
  );
}

/**
 * Makes the tarball of a package with `pnpm pack`, which replaces the `workspace:` ranges as
 * `pnpm publish` does. (On Windows, `npm pack` also fails on the hard links that the fixture
 * workspaces make to dist.)
 */
function pack(dir, pkg, destination) {
  mkdirSync(destination, { recursive: true });
  try {
    exec(`pnpm pack --pack-destination "${destination}"`, { cwd: dir, stdio: 'pipe' });
  } catch (error) {
    return { problem: `pnpm pack:\n${error.stdout}${error.stderr}` };
  }
  const file = `${pkg.name.replace('@', '').replace('/', '-')}-${pkg.version}.tgz`;
  return { tarball: join(destination, file) };
}

/** Runs @arethetypeswrong/cli on the tarball that pnpm would publish. */
function attw(pkg, tarball) {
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
      problems.push(`attw (${profile}):\n${error.stdout}${error.stderr}`);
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
  const stdout = execFile('uv', ['run', '--frozen', 'python', '-'], {
    encoding: 'utf8',
    input: program,
  });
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
