// Usage: node scripts/ci-scope.mjs BASE HEAD [--push]
import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';

export function laneFor(path) {
  if (/(^|\/)(AGENTS|CLAUDE)\.md$/.test(path)) return 'both';
  // JS and TS tests use uv to run the installed Python workspace (including pytest plugins).
  // Changes to its source, build inputs or locked environment can change those test results.
  if (path === 'uv.lock' || path === 'pyproject.toml') return 'both';
  if (/^python\/[^/]+\/src\//.test(path)) return 'both';
  if (/^python\/[^/]+\/(README\.md|(?:UNICODE-)?LICENSE|pyproject\.toml|[^/]+\.py)$/.test(path)) {
    return 'both';
  }
  // The action tests also lint the generated Python workflows directly.
  if (path.startsWith('python/cli/tests/init/workflows/')) return 'both';
  // The Python example suites read these workspaces; Python init pins the comment action.
  if (/^examples\/(metric-recipes|quickstart-pytest|redteam(-agent)?)\//.test(path)) return 'both';
  if (path === 'action/action.yml') return 'both';
  // The snapshots of the public API of both languages: `pnpm check:api` reads them on either lane.
  if (path.startsWith('api/')) return 'both';
  if (/^(python\/|scripts\/doc-code-python\/)/.test(path)) return 'python';
  if (/^(packages|examples|site|action|fixtures|scripts\/doc-code-app)\//.test(path)) {
    return 'typescript';
  }
  if (
    /^(package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|tsconfig[^/]*\.json|biome\.json)$/.test(
      path,
    )
  ) {
    return 'typescript';
  }
  // spec/, .github/, other scripts, root and docs Markdown, and every unrecognised path.
  return 'both';
}

const git = (cwd, ...args) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

const commit = (cwd, ref) =>
  git(cwd, 'rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`).trim();

const gitPaths = (cwd, ...args) =>
  git(cwd, ...args)
    .split('\0')
    .filter(Boolean);

// The status, not path existence, distinguishes a rename from a modification on Windows.
const diffStatus = (cwd, ...args) =>
  gitPaths(cwd, 'diff', '--name-status', '-z', '--no-renames', ...args, '--');

export function worktreeChanges(ref, cwd) {
  let base;
  let committed;
  try {
    base = commit(cwd, ref);
    committed = diffStatus(cwd, `${base}...HEAD`);
  } catch {
    throw new Error(
      `No Git range from ${JSON.stringify(ref)} to HEAD. Run git fetch or give a valid base.`,
    );
  }
  const statusByPath = new Map();
  for (const fields of [committed, diffStatus(cwd, '--cached'), diffStatus(cwd)]) {
    for (let index = 0; index < fields.length; index += 2) {
      const status = fields[index];
      const path = fields[index + 1];
      if (status !== 'M' || !statusByPath.has(path)) statusByPath.set(path, status);
    }
  }
  const untracked = gitPaths(
    cwd,
    '-c',
    'core.ignorecase=false',
    'ls-files',
    '-z',
    '--others',
    '--exclude-standard',
  );
  for (const path of untracked) statusByPath.set(path, 'A');
  const changes = [...statusByPath.keys()]
    .sort()
    .map((path) => ({ path, status: statusByPath.get(path) }));
  return { base, changes };
}

function changedPaths(base, head, push) {
  if (!(base && head)) return null;
  try {
    const range = `${commit(undefined, base)}${push ? '..' : '...'}${commit(undefined, head)}`;
    // Without rename detection the deleted source and added destination both count.
    return gitPaths(undefined, 'diff', '--name-only', '-z', '--no-renames', range, '--');
  } catch {
    return null;
  }
}

function main() {
  const [base, head, mode] = process.argv.slice(2);
  const paths = changedPaths(base, head, mode === '--push');
  const lanes = new Set(paths?.map(laneFor));
  const both = lanes.size === 0 || lanes.has('both');
  if (!paths) console.error('CI scope: no usable Git range; running both lanes.');
  else if (paths.length === 0) console.error('CI scope: empty Git diff; running both lanes.');

  let outputs = '';
  for (const lane of ['typescript', 'python']) {
    const selected = both || lanes.has(lane);
    if (!selected)
      console.error(`CI scope: skipping ${lane} lane steps; no changed path selects it.`);
    outputs += `${lane}=${selected}\n`;
  }
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, outputs);
  else process.stdout.write(outputs);
}

if (import.meta.main) main();
