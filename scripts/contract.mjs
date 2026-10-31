// Runs the adapter contract suite (fixtures/contract) in each fixture workspace, with the Vitest
// version of the workspace, and compares the results with fixtures/contract/expected.mjs.
// Each workspace runs the suite three times: all tests; a name filter (-t) that selects one case;
// and shuffled, concurrent and with runner retries, which the adapter turns off for its tests.
// The fixtures load the built packages: run `pnpm build` first.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { events, filtered, tests } from '../fixtures/contract/expected.mjs';

const root = join(import.meta.dirname, '..');
const reporter = join(root, 'fixtures/contract/reporter.mjs');
const workspaces = ['vitest-4.0', 'vitest-5.0', 'vitest-5'];
/** The adapter sets these options on each test. */
const runnerOptions = { concurrent: false, shuffle: false, retry: 0, repeats: 0 };
const seed = Math.floor(Math.random() * 1_000_000);
const shuffled = [
  '--sequence.shuffle',
  `--sequence.seed=${seed}`,
  '--sequence.concurrent',
  '--retry=2',
];

const runs = [
  { name: 'all', args: [], tests, events },
  {
    name: `-t ${filtered.pattern}`,
    args: ['-t', filtered.pattern],
    tests: Object.fromEntries(
      Object.entries(tests).map(([name, test]) => [
        name,
        name === filtered.test ? test : { state: 'skipped' },
      ]),
    ),
    events: filtered.events,
  },
  { name: 'shuffled', args: shuffled, tests, events },
];

console.log(`Contract suite: ${Object.keys(tests).length} tests; shuffled: ${shuffled.join(' ')}`);
let failed = false;
for (const workspace of workspaces) {
  const dir = join(root, 'fixtures', workspace);
  const vitest = JSON.parse(readFileSync(join(dir, 'node_modules/vitest/package.json'), 'utf8'));
  const stale = staleCopies(dir);
  const results = stale.length > 0 ? [] : runs.map((run) => ({ run, problems: check(dir, run) }));
  const marks = results.map(({ run, problems }) => `${problems.length ? '✗' : '✓'} ${run.name}`);
  console.log(`${workspace.padEnd(11)} vitest ${vitest.version.padEnd(7)} ${marks.join('  ')}`);
  const problems = [
    ...stale,
    ...results.flatMap((r) => r.problems.map((p) => `${r.run.name}: ${p}`)),
  ];
  for (const problem of problems) console.log(`  ✗ ${problem}`);
  failed ||= problems.length > 0;
}
process.exitCode = failed ? 1 : 0;

/** Runs Vitest once in the workspace and returns the differences from the expected results. */
function check(dir, run) {
  const out = mkdtempSync(join(tmpdir(), 'trialkit-contract-'));
  try {
    const report = join(out, 'report.json');
    const eventsDir = join(out, 'events');
    const vitest = spawnSync(
      process.execPath,
      [join(dir, 'node_modules/vitest/vitest.mjs'), 'run', `--reporter=${reporter}`, ...run.args],
      {
        cwd: dir,
        encoding: 'utf8',
        env: {
          ...process.env,
          TRIALKIT_CONTRACT_REPORT: report,
          TRIALKIT_CONTRACT_EVENTS: eventsDir,
        },
      },
    );
    if (!existsSync(report)) return [`Vitest wrote no report\n${vitest.stdout}${vitest.stderr}`];
    const { tests: records, errors } = JSON.parse(readFileSync(report, 'utf8'));
    return [
      ...errors.map((error) => `error outside a test: ${error}`),
      ...compareTests(records, run.tests),
      ...compareEvents(readEvents(eventsDir), run.events),
    ];
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}

function compareTests(records, expected) {
  const problems = [];
  for (const { name, options, ...record } of records) {
    const actual = withoutEmptyKeys(record);
    if (!(name in expected)) problems.push(`unexpected test "${name}"`);
    else if (!isDeepStrictEqual(actual, expected[name])) {
      problems.push(`"${name}": expected ${json(expected[name])}, got ${json(actual)}`);
    }
    if (!isDeepStrictEqual(options, runnerOptions)) {
      problems.push(`"${name}": runner options ${json(options)}, expected ${json(runnerOptions)}`);
    }
  }
  const names = new Set(records.map((record) => record.name));
  for (const name of Object.keys(expected)) {
    if (!names.has(name)) problems.push(`missing test "${name}"`);
  }
  return problems;
}

/** The expected table leaves out the keys that a test does not have. */
function withoutEmptyKeys({ state, errors, note, annotations }) {
  return {
    state,
    ...(errors.length > 0 && { errors }),
    ...(note !== undefined && { note }),
    ...(annotations.length > 0 && { annotations }),
  };
}

/** The trialkit runs in the events directory (one JSON Lines file per run), by eval name. */
function readEvents(dir) {
  const runsByEval = {};
  for (const file of existsSync(dir) ? readdirSync(dir) : []) {
    const lines = readFileSync(join(dir, file), 'utf8').trim().split('\n');
    const runEvents = lines.map((line) => JSON.parse(line));
    const { evalName } = runEvents[0];
    runsByEval[evalName] = [...(runsByEval[evalName] ?? []), summarizeRun(runEvents)];
  }
  return runsByEval;
}

/** The outcome and trial counts of each case and the outcome of each check in one run. */
function summarizeRun(runEvents) {
  const run = { cases: {}, checks: {}, completed: runEvents.at(-1).type === 'RunCompleted' };
  for (const event of runEvents) {
    if (event.type === 'CaseCompleted') {
      const trials = event.passes + event.failures + event.errors;
      run.cases[event.caseId] = `${event.outcome} ${event.passes}/${trials}`;
    }
    if (event.type === 'CheckCompleted') {
      run.checks[event.name] = event.outcome === 'skip' ? `skip: ${event.reason}` : event.outcome;
    }
  }
  return run;
}

/** Each eval that ran a test has exactly one run, which completed. */
function compareEvents(actual, expected) {
  const want = Object.fromEntries(
    Object.entries(expected).map(([evalName, run]) => [evalName, [{ ...run, completed: true }]]),
  );
  return Object.keys({ ...want, ...actual }).flatMap((evalName) =>
    isDeepStrictEqual(actual[evalName], want[evalName])
      ? []
      : [
          `events of "${evalName}": expected ${json(want[evalName])}, got ${json(actual[evalName])}`,
        ],
  );
}

/** The fixtures install copies of the packages, and `pnpm build` refreshes them. */
function staleCopies(dir) {
  return ['core', 'vitest'].flatMap((name) =>
    isDeepStrictEqual(
      files(join(root, 'packages', name, 'dist')),
      files(join(dir, 'node_modules/@trialkit', name, 'dist')),
    )
      ? []
      : [`node_modules/@trialkit/${name} is not the build in packages/${name}: run pnpm build`],
  );
}

/** The content of each file in the directory, by relative path. */
function files(dir) {
  if (!existsSync(dir)) return undefined;
  return Object.fromEntries(
    readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name))
      .map((path) => [relative(dir, path), readFileSync(path, 'utf8')]),
  );
}

function json(value) {
  return JSON.stringify(value);
}
