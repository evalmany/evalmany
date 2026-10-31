// Checks each built TypeScript package against the dependency policy (docs/design.md, section 5),
// then runs publint and @arethetypeswrong/cli on it. Run after `pnpm build`.
import { execSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { publint } from 'publint';
import { formatMessage } from 'publint/utils';

const FORBIDDEN_SCRIPTS = ['preinstall', 'install', 'postinstall'];
const EXACT_VERSION = /^\d+\.\d+\.\d+(-[\w.]+)?$/;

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
