// Regenerates every derived file and formats the tree (`pnpm refresh`), or lists the stale ones
// without changing anything (`pnpm refresh --check`, the first step of `pnpm check`).
// Each step runs through the runner of `check.mjs`. CONTRIBUTING.md has the "Derived files" table.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { printTimes, runLane, secondsSince } from './check.mjs';
import { pnpmCommand } from './child-process.mjs';

/**
 * The derived files, in the order that one `pnpm refresh` converges: the templates write judge
 * sources, so the judge builds again after them; everything that reads `dist` comes after, and the
 * formatter comes last. `check` is the step that lists stale files; `built` marks a check that reads
 * `dist`. A row without `check` has no check mode: `pnpm build` and the outcomes histories are
 * pinned by tests.
 */
const derived = [
  { lane: 'dist', label: 'dist', write: 'build' },
  {
    lane: 'templates',
    label: 'judge templates, wheel data, the httpx2 adapter, redteam tables and catalog',
    write: 'generate:templates',
    check: 'generate:templates --check',
    built: true,
  },
  { lane: 'judge', label: 'judge dist', write: 'build:judge' },
  { lane: 'api', label: 'api/ snapshots', write: 'api:update', check: 'check:api', built: true },
  {
    lane: 'init',
    label: 'init goldens',
    write: 'generate:init',
    check: 'generate:init --check',
    built: true,
  },
  {
    lane: 'init-py',
    label: 'Python init goldens',
    write: 'generate:init-python',
    check: 'generate:init-python --check',
  },
  {
    lane: 'cli',
    label: 'CLI fixture outputs',
    write: 'generate:cli-fixtures',
    check: 'generate:cli-fixtures --check',
    built: true,
  },
  { lane: 'outcomes', label: 'PR outcome histories', write: 'generate:outcomes' },
  {
    lane: 'compare',
    label: 'README comparison block',
    write: 'docs:comparison',
    check: 'docs:comparison --check',
  },
  {
    lane: 'reports',
    label: 'report blocks',
    write: 'docs:reports',
    check: 'docs:reports --check',
    built: true,
  },
  {
    lane: 'format',
    label: 'formatting',
    write: 'format',
    check: 'format:check',
    note: 'it fixes formatting only; fix a lint finding by hand',
  },
];

// The repository of this script. `REFRESH_ROOT` is for the tests of this script only.
const root = process.env.REFRESH_ROOT ?? join(import.meta.dirname, '..');

const isBuilt = () =>
  ['cli', 'judge'].every((name) => existsSync(join(root, 'packages', name, 'dist', 'esm')));

/**
 * Write mode is one lane that stops at the first failure. Check mode is one lane per check, so a
 * failure does not hide another; a check that reads `dist` is skipped when nothing is built (the
 * checks after `build` in `pnpm check` cover it).
 */
export function planRefresh({ check = false, built = isBuilt() } = {}) {
  if (!check) {
    return {
      phases: [[{ lane: 'refresh', steps: derived.map(({ write }) => write) }]],
      skipped: [],
    };
  }
  const rows = derived.filter((row) => row.check);
  const skipped = built ? [] : rows.filter((row) => row.built).map((row) => row.check);
  return {
    phases: [
      rows
        .filter((row) => !skipped.includes(row.check))
        .map((row) => ({ lane: row.lane, steps: [row.check] })),
    ],
    skipped,
  };
}

/** What to say after a failed check: each stale kind with the command that fixes it. */
export function staleReport(failedSteps) {
  const rows = derived.filter((row) => failedSteps.includes(row.check));
  return [
    ...rows.map(
      (row) => `Stale: ${row.label}. Fix: pnpm ${row.write}${row.note ? ` (${row.note})` : ''}`,
    ),
    'Fix everything with `pnpm refresh`; it builds first, so a stale dist is fixed too.',
  ].join('\n');
}

async function main(args) {
  if (args.length > 1 || (args.length === 1 && args[0] !== '--check')) {
    throw new Error('Usage: pnpm refresh or pnpm refresh --check');
  }
  const check = args[0] === '--check';
  const pnpm = pnpmCommand();
  const { phases, skipped } = planRefresh({ check });
  if (check) console.log('Checks compare the files and the dist that exist; only refresh builds.');
  for (const step of skipped) console.log(`Skip ${step}: dist is not built.`);
  const start = performance.now();
  const results = (
    await Promise.all(phases.flatMap((phase) => phase.map((lane) => runLane(lane, pnpm))))
  ).flat();
  printTimes(results, secondsSince(start));
  const failed = results.filter(({ ok }) => !ok).map(({ step }) => step);
  if (failed.length > 0) console.error(`\n${check ? staleReport(failed) : 'Refresh failed.'}`);
  else if (!check) console.log('Derived files are current. `git status` shows what changed.');
  return failed.length > 0 ? 1 : 0;
}

if (import.meta.main) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
