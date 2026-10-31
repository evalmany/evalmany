// Runs the adapter contract suite (fixtures/contract) in each fixture workspace, with the Vitest
// version of the workspace, and compares the results with fixtures/contract/expected.mjs.
// Each workspace runs the suite in these ways: all tests; each name filter (-t) of expected.mjs;
// shuffled, concurrent and with runner retries, which the adapter turns off for its tests; and in
// two shards, which together must report what one run of all tests reports. Every line of JSON
// Lines that the runs write must match spec/schemas/events.schema.json.
// The fixtures load the built packages: run `pnpm build` first.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { events, nameFilters, suiteErrors, tests } from '../fixtures/contract/expected.mjs';

const root = join(import.meta.dirname, '..');
const reporter = join(root, 'fixtures/contract/reporter.mjs');
const workspaces = ['vitest-4.0', 'vitest-5.0', 'vitest-5'];
/** The adapter turns off the Vitest timeouts, so a hang would last until the CI job times out. */
const INVOCATION_TIMEOUT_MS = 120_000;
/** The adapter sets these options on each test. */
const runnerOptions = { concurrent: false, shuffle: false, retry: 0, repeats: 0 };
const seed = Math.floor(Math.random() * 1_000_000);
const shuffled = [
  '--sequence.shuffle',
  `--sequence.seed=${seed}`,
  '--sequence.concurrent',
  '--retry=2',
];

const ajv = new Ajv2020({ allErrors: true, strict: false });
addFormats(ajv);
const schema = JSON.parse(readFileSync(join(root, 'spec/schemas/events.schema.json'), 'utf8'));
const validateEvent = ajv.compile(schema);

/** Each run is one or more Vitest invocations; the union of their results must match. */
const runs = [
  { name: 'all', invocations: [[]], tests, suiteErrors, events },
  ...nameFilters.map(nameFilterRun),
  { name: 'shuffled', invocations: [shuffled], tests, suiteErrors, events },
  // Vitest shards by test file, so each eval runs in one shard, and each test in exactly one.
  { name: 'sharded', invocations: [['--shard=1/2'], ['--shard=2/2']], tests, suiteErrors, events },
];

console.log(`Contract suite: ${Object.keys(tests).length} tests; shuffled: ${shuffled.join(' ')}`);
let failed = false;
for (const workspace of workspaces) {
  const dir = join(root, 'fixtures', workspace);
  const vitest = JSON.parse(readFileSync(join(dir, 'node_modules/vitest/package.json'), 'utf8'));
  const stale = staleCopies(dir);
  const results = stale.length > 0 ? [] : runs.map((run) => ({ run, ...check(dir, run) }));
  const marks = results.map(({ run, problems, sizes }) => {
    const split = sizes.length > 1 ? ` ${sizes.join('+')}` : '';
    return `${problems.length ? '✗' : '✓'} ${run.name}${split}`;
  });
  console.log(`${workspace.padEnd(11)} vitest ${vitest.version.padEnd(7)} ${marks.join('  ')}`);
  const problems = [
    ...stale,
    ...results.flatMap((r) => r.problems.map((p) => `${r.run.name}: ${p}`)),
  ];
  for (const problem of problems) console.log(`  ✗ ${problem}`);
  failed ||= problems.length > 0;
}
process.exitCode = failed ? 1 : 0;

/** A run with `-t <pattern>`: the tests that the filter lists run, and the others are skipped. */
function nameFilterRun(filter) {
  const unknown = Object.keys(filter.tests).filter((name) => !(name in tests));
  if (unknown.length > 0) {
    throw new Error(`expected.mjs: -t "${filter.pattern}" lists unknown tests ${json(unknown)}`);
  }
  return {
    name: `-t "${filter.pattern}"`,
    invocations: [['-t', filter.pattern]],
    tests: Object.fromEntries(
      Object.keys(tests).map((name) => [name, filter.tests[name] ?? { state: 'skipped' }]),
    ),
    suiteErrors: filter.suiteErrors,
    events: filter.events,
  };
}

/**
 * Runs Vitest once per invocation of the run, and compares the union of the results with the
 * expected results. Returns the differences, and the number of tests of each invocation.
 */
function check(dir, run) {
  const results = run.invocations.map((args) => runVitest(dir, args));
  const failures = results.flatMap((result) => result.failure ?? []);
  if (failures.length > 0) return { problems: failures, sizes: [] };
  const records = results.flatMap((result) => result.records);
  const errors = mergeLists(results.map((result) => result.errors));
  const problems = [
    ...results.flatMap((result) => result.eventProblems),
    ...(isDeepStrictEqual(errors, run.suiteErrors)
      ? []
      : [`errors outside the tests: expected ${json(run.suiteErrors)}, got ${json(errors)}`]),
    ...compareTests(records, run.tests),
    ...compareEvents(mergeLists(results.map((result) => result.events)), run.events),
  ];
  return { problems, sizes: results.map((result) => result.records.length) };
}

/** Runs Vitest once in the workspace: the reporter's tests and errors, and the trialkit runs. */
function runVitest(dir, args) {
  const out = mkdtempSync(join(tmpdir(), 'trialkit-contract-'));
  try {
    const report = join(out, 'report.json');
    const eventsDir = join(out, 'events');
    const vitest = spawnSync(
      process.execPath,
      [join(dir, 'node_modules/vitest/vitest.mjs'), 'run', `--reporter=${reporter}`, ...args],
      {
        cwd: dir,
        encoding: 'utf8',
        timeout: INVOCATION_TIMEOUT_MS,
        env: {
          ...process.env,
          TRIALKIT_CONTRACT_REPORT: report,
          TRIALKIT_CONTRACT_EVENTS: eventsDir,
        },
      },
    );
    const output = `${vitest.stdout}${vitest.stderr}`;
    if (vitest.error?.code === 'ETIMEDOUT') {
      const seconds = INVOCATION_TIMEOUT_MS / 1000;
      return { failure: `vitest run ${args.join(' ')} did not finish in ${seconds} s\n${output}` };
    }
    if (vitest.error) return { failure: `Vitest did not start: ${vitest.error.message}` };
    if (!existsSync(report)) return { failure: `Vitest wrote no report\n${output}` };
    const { tests: records, errors } = JSON.parse(readFileSync(report, 'utf8'));
    return { records, errors, ...readEvents(eventsDir) };
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}

/** Joins objects whose values are lists: the lists of each key are concatenated. */
function mergeLists(objects) {
  const merged = {};
  for (const object of objects) {
    for (const [key, list] of Object.entries(object)) {
      merged[key] = [...(merged[key] ?? []), ...list];
    }
  }
  return merged;
}

function compareTests(records, expected) {
  const problems = [];
  const seen = new Set();
  for (const { name, options, ...record } of records) {
    const actual = withoutEmptyKeys(record);
    if (seen.has(name)) problems.push(`test "${name}" ran more than once`);
    seen.add(name);
    if (!(name in expected)) problems.push(`unexpected test "${name}"`);
    else if (!isDeepStrictEqual(actual, expected[name])) {
      problems.push(`"${name}": expected ${json(expected[name])}, got ${json(actual)}`);
    }
    if (!isDeepStrictEqual(options, runnerOptions)) {
      problems.push(`"${name}": runner options ${json(options)}, expected ${json(runnerOptions)}`);
    }
  }
  for (const name of Object.keys(expected)) {
    if (!seen.has(name)) problems.push(`missing test "${name}"`);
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

/**
 * The trialkit runs in the events directory (one JSON Lines file per run), by eval name, and the
 * problems with the files: a line that is not JSON or does not match the schema, or a file that
 * does not start with RunStarted.
 */
function readEvents(dir) {
  const runsByEval = {};
  const problems = [];
  for (const file of existsSync(dir) ? readdirSync(dir) : []) {
    const lines = readFileSync(join(dir, file), 'utf8').split('\n');
    const runEvents = lines.flatMap((line, i) => parseEvent(line, `${file}:${i + 1}`, problems));
    if (runEvents[0]?.type !== 'RunStarted') {
      problems.push(`${file}: ${runEvents.length ? 'the first event is not RunStarted' : 'empty'}`);
      continue;
    }
    const { evalName } = runEvents[0];
    runsByEval[evalName] = [...(runsByEval[evalName] ?? []), summarizeRun(runEvents)];
  }
  return { events: runsByEval, eventProblems: problems };
}

/** The event on one line of JSON Lines (none for a blank line). Records the line's problems. */
function parseEvent(line, where, problems) {
  if (line.trim() === '') return [];
  try {
    const event = JSON.parse(line);
    if (!validateEvent(event)) problems.push(`${where} ${event.type}: ${schemaErrors(event)}`);
    return [event];
  } catch (error) {
    problems.push(`${where}: not JSON: ${error.message}`);
    return [];
  }
}

/**
 * Why the event does not match the schema. The schema is a `oneOf` over the event types, so its
 * errors list every type; the errors of the event's own type say more.
 */
function schemaErrors(event) {
  const validateType = ajv.getSchema(`${schema.$id}#/$defs/${event.type}`);
  if (validateType === undefined || validateType(event))
    return ajv.errorsText(validateEvent.errors);
  return ajv.errorsText(validateType.errors);
}

/** The labels, the outcome and trial counts of each case, and the outcome of each check of a run. */
function summarizeRun(runEvents) {
  const { labels = {} } = runEvents[0];
  const run = {
    ...(Object.keys(labels).length > 0 && { labels }),
    cases: {},
    checks: {},
    completed: runEvents.at(-1).type === 'RunCompleted',
  };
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
