// Checks each built TypeScript package against the dependency policy (docs/design.md, section 5),
// then runs publint and @arethetypeswrong/cli on it. Run after `pnpm build`.
import { execSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { publint } from 'publint';
import { formatMessage } from 'publint/utils';

const FORBIDDEN_SCRIPTS = ['preinstall', 'install', 'postinstall'];
const EXACT_VERSION = /^\d+\.\d+\.\d+(-[\w.]+)?$/;

/** Each rule returns the problems it finds in one package.json. */
const rules = [
  // Every package has zero runtime dependencies: model SDKs, runners and @trialkit/core are peers.
  (pkg) => Object.keys(pkg.dependencies ?? {}).map((name) => `dependency ${name}: make it a peer`),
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
];

let failed = false;
for (const dir of readdirSync('packages').map((name) => join('packages', name))) {
  const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
  console.log(`\n${pkg.name}`);

  const problems = rules.flatMap((rule) => rule(pkg));
  const { messages } = await publint({ pkgDir: dir, level: 'suggestion', strict: true });
  problems.push(...messages.map((m) => `publint: ${formatMessage(m, pkg)}`));
  for (const problem of problems) console.log(`  ✗ ${problem}`);

  try {
    // node16 profile: node10 resolution cannot see subpath exports, and TypeScript 7 removed it.
    execSync(`attw --pack "${dir}" --profile node16 --format ascii`, { stdio: 'pipe' });
  } catch (error) {
    problems.push('attw');
    console.log(`  ✗ attw:\n${error.stdout}`);
  }

  if (problems.length === 0) console.log('  ✓ policy, publint, attw');
  failed ||= problems.length > 0;
}
process.exitCode = failed ? 1 : 0;
