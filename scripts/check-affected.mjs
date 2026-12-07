import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { pnpmCommand } from './child-process.mjs';
import { laneFor, worktreeChanges } from './ci-scope.mjs';

const pythonFile = /\.pyi?$/;
const docsInputs = [
  /\.(md|mdx)$/,
  /^(?:api|spec|site\/(?:public|scripts))\//,
  /^(?:docs\/comparison\.json|biome\.json|package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|pyproject\.toml|uv\.lock)$/,
  /^(?:packages|python)\/[^/]+\/(?:src\/|package\.json$|pyproject\.toml$)/,
  /^examples\/.*\.jsonl?$/,
  /^scripts\/(?:(?:check-docs|check-doc-code(?:-python)?|child-process|compilers|comparison|format-with-biome|local-paths|reports)\.mjs$|doc-code-)/,
];

function lintSteps(files) {
  const biome = files.filter((path) => !pythonFile.test(path));
  const ruff = files.filter((path) => pythonFile.test(path));
  const steps = [];
  if (biome.length > 0) {
    steps.push([
      'pnpm',
      'exec',
      'biome',
      'check',
      '--error-on-warnings',
      '--no-errors-on-unmatched',
      ...biome,
    ]);
  }
  if (ruff.length > 0) {
    steps.push(['uv', 'run', '--no-sync', 'ruff', 'check', ...ruff]);
    steps.push(['uv', 'run', '--no-sync', 'ruff', 'format', '--check', ...ruff]);
  }
  return steps;
}

function packageOf(path) {
  const match = /^(packages\/[^/]+)\/(?:src|test)\/|^(python\/[^/]+)\/(?:src|tests)\//.exec(path);
  return match?.[1] ?? match?.[2];
}

function narrowPackage(changes, root) {
  const dir = packageOf(changes[0].path);
  if (!(dir && changes.every(({ path, status }) => status === 'M' && packageOf(path) === dir))) {
    return undefined;
  }
  const manifest = dir.startsWith('python/') ? 'pyproject.toml' : 'package.json';
  return existsSync(join(root, dir, manifest)) ? dir : undefined;
}

function narrowSteps(dir, lane, base, root) {
  const steps = [];
  if (dir.startsWith('packages/')) steps.push(['pnpm', '--dir', dir, 'run', 'typecheck']);
  else {
    const folders = [`${dir}/src`, `${dir}/tests`].filter((path) => existsSync(join(root, path)));
    steps.push(['uv', 'run', '--no-sync', 'mypy', ...folders]);
    if (folders.includes(`${dir}/tests`)) {
      steps.push(['uv', 'run', '--no-sync', 'pytest', '-p', 'no:xdist', `${dir}/tests`]);
    }
  }
  if (lane !== 'python') {
    steps.push(['pnpm', 'exec', 'vitest', 'run', `--changed=${base}`, '--passWithNoTests']);
  }
  return steps;
}

function buildStep(changes, root) {
  const packages = new Set();
  for (const { path } of changes) {
    const dir = /^(packages\/[^/]+)\//.exec(path)?.[1];
    if (!dir) return ['pnpm', 'build'];
    packages.add(dir);
  }
  for (const dir of packages) {
    if (!existsSync(join(root, dir, 'package.json'))) return ['pnpm', 'build'];
  }
  const filters = [...packages].flatMap((dir) => ['--filter', `./${dir}`]);
  return ['pnpm', ...filters, '--workspace-concurrency=1', 'build'];
}

export function planAffected({ base, changes }, root = process.cwd()) {
  if (changes.length === 0) return [];
  const lanes = new Set(changes.map(({ path }) => laneFor(path)));
  const lane = lanes.size === 1 ? lanes.values().next().value : 'both';
  const suffix = lane === 'both' ? '' : `:${lane}`;
  const files = changes.filter(({ status }) => status !== 'D').map(({ path }) => `./${path}`);
  const steps = lintSteps(files);
  const checkArtifacts = changes.some(({ path }) => docsInputs.some((input) => input.test(path)));
  if (checkArtifacts) steps.push(buildStep(changes, root));
  const dir = narrowPackage(changes, root);
  if (dir) steps.push(...narrowSteps(dir, lane, base, root));
  else steps.push(['pnpm', `typecheck${suffix}`], ['pnpm', `test${suffix}`]);
  if (checkArtifacts) {
    steps.push(['pnpm', 'check:docs'], ['pnpm', 'parity'], ['pnpm', 'check:api']);
  }
  if (changes.some(({ path }) => path.startsWith('spec/'))) steps.push(['pnpm', 'test:contract']);
  return steps;
}

function showArgument(arg) {
  return /\s/.test(arg) ? JSON.stringify(arg) : arg;
}

function runStep([command, ...args]) {
  let bin = command === 'uv' ? 'uv' : process.execPath;
  if (command === 'pnpm') {
    const [executable, script] = pnpmCommand();
    bin = executable;
    if (script) args.unshift(script);
  }
  const result = spawnSync(bin, args, { stdio: 'inherit', windowsHide: true });
  if (result.error) throw result.error;
  return result.status ?? 1;
}

function main() {
  const [ref = 'origin/main', ...extra] = process.argv.slice(2);
  if (ref.startsWith('-') || extra.length > 0) throw new Error('Usage: pnpm check:affected [base]');
  const worktree = worktreeChanges(ref);
  const steps = planAffected(worktree);
  console.log('Affected pre-check. Run pnpm check:merge before merging.');
  if (worktree.changes.some(({ path }) => path.startsWith('site/'))) {
    console.log('Site tests are not part of pnpm test. Run pnpm --filter site test separately.');
  }
  if (steps.length === 0) console.log('No affected checks.');
  for (const step of steps) console.log(`  ${step.map(showArgument).join(' ')}`);
  for (const step of steps) {
    const status = runStep(step);
    if (status !== 0) return status;
  }
  return 0;
}

if (import.meta.main) {
  try {
    process.exitCode = main();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
