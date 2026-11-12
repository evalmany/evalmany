// Runs the adapter contract suite (fixtures/contract) in each fixture workspace, with the runner
// and the runner version of the workspace, and compares the results with
// fixtures/contract/expected.mjs. Each workspace runs the suite in these ways: all tests; each name
// filter of expected.mjs (`-t`, whatever the runner calls it); the extra runs of its runner
// (Vitest: shuffled, concurrent and with runner retries, and in a vm context with `vmThreads`;
// Jest: with `jest.retryTimes` and without globals); the abort run, when the runner can abort a
// test; the run of the focused test (`it.only`), when the harness has one; and in two shards, which
// together must report what one run of all tests reports. Every line of JSON Lines that the runs
// write must match spec/schemas/events.schema.json.
// The fixtures load the built packages: run `pnpm build` first.
//
//   node scripts/contract.mjs [runner or workspace ...]    (default: every runner)
//
// A runner has a harness, fixtures/contract/<runner>/harness.mjs. Its default export has:
//   name           the runner's name, the key of `capabilities` in expected.mjs
//   workspaces     the fixture workspaces (directories in fixtures/)
//   packages       the packages that a workspace installs as copies: each must be the current build
//   version(dir)   the runner version in the workspace
//   command(dir, args)   the arguments for Node.js that run the suite once in the workspace, with
//                  the arguments of the run mode
//   nameFilter(pattern), shard(index, count)   the arguments of those run modes
//   extraRuns      [{ name, args, detail }]: runs that must report the same results as all tests
//   testOptions    the options that the adapter sets on each test, when the reporter reads them
//   abort          { command(dir) }, for a runner with the `abort` capability: the arguments for
//                  Node.js that run the abort run, with its test file alone (see `checkAbort`)
//   only           { command(dir) }, for a runner with the `only` capability: the arguments for
//                  Node.js that run the focused run, with its test file alone and the runner told
//                  to allow a focused test (`focused` in expected.mjs has the results)
// The runner's reporter writes the report to the file in TRIALKIT_CONTRACT_REPORT:
//   tests   [{ name, state, errors, note, annotations, options }], one for each test that ran
//             name          `<suite> > <test>`
//             state         'passed', 'failed' or 'skipped'
//             errors        [{ name, message, stack, causes, trialkit }]: what the test threw. causes
//                           has the `<name>: <message>` of each cause, the nearest first. trialkit
//                           is the string-keyed brand, which only an enumerable or a non-enumerable
//                           property of the error can show, and no error of an adapter has it
//             note          the reason of a skip
//             annotations   ['trials: <counts>', 'warning: <text>']: the trial counts of a case, and
//                           the warnings, each as the runner shows them (an annotation, a
//                           diagnostic, or a line on the console)
//             options       the options of the test, as `testOptions`
//   errors  { <suite or test file>: ['<name>: <message>'] }: the errors outside the tests
//   output  ['<line>']: the lines that the tests printed (the abort run reads them; a runner with
//             no abort run may leave them out)
// The workspace's test files write the events of each run, one JSON Lines file for each run, in the
// directory in TRIALKIT_CONTRACT_EVENTS. A suite with no `reporters` option writes its run to
// eval-results/ in the workspace instead, with the default reporter of the adapters: the driver
// reads that directory too, and deletes it before and after each invocation. Each file must have
// the name that jsonlFile gives to the file of a run.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { inspect, isDeepStrictEqual } from 'node:util';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import {
  capabilities,
  events,
  focused,
  legacyTimerTables,
  matcherTables,
  nameFilters,
  recordedByDefault,
  refusalTables,
  suiteErrors,
  tests,
} from '../fixtures/contract/expected.mjs';
import jest from '../fixtures/contract/jest/harness.mjs';
import nodeTest from '../fixtures/contract/node-test/harness.mjs';
import vitest from '../fixtures/contract/vitest/harness.mjs';

const root = join(import.meta.dirname, '..');
const harnesses = [vitest, nodeTest, jest];
/**
 * The adapter turns off the runner timeouts, so a hang would last until the CI job times out. A
 * loaded machine took more than 120 s for one invocation, so the limit is 600 s.
 */
const INVOCATION_TIMEOUT_MS = 600_000;
/** Where the default reporter of the adapters writes, in the working directory of the runner. */
const RESULTS_DIR = 'eval-results';
/** Workspaces have separate results directories; invocations within one workspace remain serial. */
const WORKSPACE_CONCURRENCY = 2;

const ajv = new Ajv2020({ allErrors: true, strict: false });
addFormats(ajv);
const schema = JSON.parse(readFileSync(join(root, 'spec/schemas/events.schema.json'), 'utf8'));
const validateEvent = ajv.compile(schema);

async function main(only) {
  const names = harnesses.flatMap(({ name, workspaces }) => [name, ...workspaces]);
  const unknown = only.filter((name) => !names.includes(name));
  if (unknown.length > 0) {
    throw new Error(
      `Unknown runner or workspace ${json(unknown)}; choose from ${names.join(', ')}`,
    );
  }
  const selected = (...candidates) => only.length === 0 || candidates.some((c) => only.includes(c));
  const jobs = harnesses.flatMap((harness) =>
    harness.workspaces
      .filter((workspace) => selected(harness.name, workspace))
      .map((workspace) => ({ harness, workspace, dir: join(root, 'fixtures', workspace) })),
  );
  const release = acquireWorkspaceLocks(jobs.map(({ dir }) => dir));
  try {
    console.log(`Contract suite: ${Object.keys(tests).length} tests`);
    for (const harness of harnesses.filter(({ name }) => selected(name))) {
      for (const { name, detail } of harness.extraRuns) {
        if (detail) console.log(`${harness.name} ${name}: ${detail}`);
      }
    }
    const completed = await runWorkspaces(jobs, WORKSPACE_CONCURRENCY, async (job) => {
      try {
        return await checkWorkspace(job);
      } catch (error) {
        return {
          line: `${job.workspace.padEnd(11)} ${job.harness.name}`,
          problems: [formatFailure(error)],
        };
      }
    });
    for (const { line, problems } of completed) {
      console.log(line);
      for (const problem of problems) console.log(`  ✗ ${problem}`);
    }
    process.exitCode = completed.some(({ problems }) => problems.length > 0) ? 1 : 0;
  } finally {
    release();
  }
}

/** Takes all selected workspace locks before starting any runner, or releases them on failure. */
export function acquireWorkspaceLocks(dirs) {
  const acquired = [];
  const release = () => {
    for (const path of acquired.splice(0)) rmSync(path, { recursive: true, force: true });
  };
  try {
    for (const dir of dirs) {
      const path = join(dir, '.contract-lock');
      try {
        mkdirSync(path);
      } catch (error) {
        if (error.code === 'EEXIST') {
          throw new Error(
            `another contract run uses ${relative(root, dir)}; if no run is active, remove ${path}`,
          );
        }
        throw error;
      }
      acquired.push(path);
    }
  } catch (error) {
    release();
    throw error;
  }
  return release;
}

/** Runs at most `limit` workspaces at once and returns their results in the original order. */
export async function runWorkspaces(items, limit, run) {
  let next = 0;
  const results = new Array(items.length);
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await run(items[index]);
    }
  });
  // Wait for every worker before releasing workspace locks, including after one worker throws.
  const settled = await Promise.allSettled(workers);
  const failed = settled.find((result) => result.status === 'rejected');
  if (failed) throw failed.reason;
  return results;
}

async function checkWorkspace({ harness, workspace, dir }) {
  const stale = staleCopies(dir, harness.packages);
  if (stale.length > 0) {
    return { line: `${workspace.padEnd(11)} ${harness.name}`, problems: stale };
  }
  const runner = `${harness.name} ${harness.version(dir)}`;
  const results = [];
  for (const run of runsOf(harness)) {
    results.push(await checkRun(dir, harness, run));
  }
  const marks = results.map(({ run, problems, sizes }) => {
    const split = sizes.length > 1 ? ` ${sizes.join('+')}` : '';
    return `${problems.length ? '✗' : '✓'} ${run.name}${split}`;
  });
  return {
    line: `${workspace.padEnd(11)} ${runner.padEnd(18)} ${marks.join('  ')}`,
    problems: results.flatMap((result) =>
      result.problems.map(
        (problem) =>
          `${result.run.name}${result.run.detail ? ` (${result.run.detail})` : ''}: ${problem}`,
      ),
    ),
  };
}

async function checkRun(dir, harness, run) {
  try {
    return { run, ...(await (run.check?.(dir) ?? check(dir, harness, run))) };
  } catch (cause) {
    throw new Error(`contract run "${run.name}" failed`, { cause });
  }
}

function formatFailure(error) {
  return error instanceof Error ? inspect(error, { depth: 10 }) : String(error);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}

/** Each run is one or more invocations of the runner; the union of their results must match. */
function runsOf(harness) {
  const can = capabilities[harness.name];
  if (can.abort && harness.abort === undefined) {
    throw new Error(
      `${harness.name} has the abort capability, but its harness has no abort command`,
    );
  }
  const all = {
    tests: expectedTests(can),
    suiteErrors,
    events: {
      ...events,
      ...refusalTables(can.refusals).events,
      ...(can.matchers && matcherTables.events),
      ...(can.legacyTimers && legacyTimerTables.events),
    },
  };
  return [
    { name: 'all', invocations: [[]], ...all },
    ...nameFilters.map((filter) => nameFilterRun(harness, can, filter)),
    ...harness.extraRuns.map(({ name, args, detail }) => ({
      name,
      detail,
      invocations: [args],
      ...all,
    })),
    ...(can.abort ? [{ name: 'abort', check: (dir) => checkAbort(dir, harness) }] : []),
    ...(harness.workerFilter
      ? [{ name: 'worker -t', check: (dir) => checkWorkerFilter(dir, harness) }]
      : []),
    ...(can.only ? [focusedRun(harness, can)] : []),
    // Each eval is in one test file, so it runs in one shard, and each test in exactly one.
    { name: 'sharded', invocations: [harness.shard(1, 2), harness.shard(2, 2)], ...all },
  ];
}

/**
 * The shared table and the tests of the runner features that this runner has (`refusals`),
 * adjusted for a runner that lacks a capability.
 */
function expectedTests(can) {
  const own = {
    ...tests,
    ...refusalTables(can.refusals).tests,
    ...(can.matchers && matcherTables.tests),
    ...(can.legacyTimers && legacyTimerTables.tests),
  };
  return Object.fromEntries(
    Object.entries(own).map(([name, test]) => [name, forRunner(can, test)]),
  );
}

/** A runner that cannot skip a test that runs passes it: the note is on the console. */
function forRunner(can, test) {
  return !can.runtimeSkip && test.state === 'skipped' && test.note !== undefined
    ? { ...test, state: 'passed' }
    : test;
}

/**
 * The run of the focused test: the harness runs its test file alone. The runner runs the focused
 * test and leaves out the others, as a name filter does.
 */
function focusedRun(harness, can) {
  if (harness.only === undefined) {
    throw new Error(`${harness.name} has the only capability, but its harness has no only command`);
  }
  const listed = { 'form only > focused': focused.tests['form only > focused'] };
  return {
    name: 'only',
    invocations: [[]],
    command: harness.only.command,
    tests: can.filteredTests === 'omitted' ? listed : focused.tests,
    suiteErrors: focused.suiteErrors,
    events: focused.events,
  };
}

/** A run with a name filter: the tests that the filter lists run, and the others do not. */
function nameFilterRun(harness, can, filter) {
  const unknownTests = Object.keys(filter.tests).filter((name) => !(name in tests));
  if (unknownTests.length > 0) {
    throw new Error(`expected.mjs: "${filter.pattern}" lists unknown tests ${json(unknownTests)}`);
  }
  const listed = Object.fromEntries(
    Object.entries(filter.tests).map(([name, test]) => [name, forRunner(can, test)]),
  );
  return {
    name: `-t "${filter.pattern}"`,
    invocations: [harness.nameFilter(filter.pattern)],
    tests:
      can.filteredTests === 'omitted'
        ? listed
        : Object.fromEntries(
            Object.entries(expectedTests(can)).map(([name, test]) => [
              name,
              listed[name] ?? { state: 'skipped', runnerOptions: test.runnerOptions ?? true },
            ]),
          ),
    suiteErrors: filter.suiteErrors,
    events: filter.events,
  };
}

/**
 * Runs the runner once per invocation of the run, and compares the union of the results with the
 * expected results. Returns the differences, and the number of tests of each invocation.
 */
async function check(dir, harness, run) {
  const results = [];
  for (const args of run.invocations) {
    results.push(await runSuite(dir, harness, args, run.command));
  }
  const failures = results.flatMap((result) => result.failure ?? []);
  if (failures.length > 0) return { problems: failures, sizes: [] };
  const records = results.flatMap((result) => result.records);
  const errors = mergeLists(results.map((result) => result.errors));
  const can = capabilities[harness.name];
  const problems = [
    ...results.flatMap((result) => result.eventProblems),
    ...compareSuiteErrors(errors, run.suiteErrors, can),
    ...compareTests(records, run.tests, can.testOptions && harness.testOptions),
    ...compareEvents(mergeLists(results.map((result) => result.events)), run.events),
  ];
  return { problems, sizes: results.map((result) => result.records.length) };
}

/**
 * Runs the runner once in the workspace: the reporter's tests, errors and printed lines, and the
 * trialkit runs. `command` builds the arguments of the run, as `harness.command` does.
 */
async function runSuite(dir, harness, args, command = harness.command) {
  const out = mkdtempSync(join(tmpdir(), 'trialkit-contract-'));
  const results = join(dir, RESULTS_DIR);
  rmSync(results, { recursive: true, force: true });
  try {
    const report = join(out, 'report.json');
    const eventsDir = join(out, 'events');
    const run = await launch(command(dir, args), {
      cwd: dir,
      env: {
        ...process.env,
        TRIALKIT_CONTRACT_REPORT: report,
        TRIALKIT_CONTRACT_EVENTS: eventsDir,
      },
    });
    const output = `${run.stdout}${run.stderr}`;
    if (run.timedOut) {
      const seconds = INVOCATION_TIMEOUT_MS / 1000;
      return {
        failure: `${harness.name} ${args.join(' ')} did not finish in ${seconds} s\n${output}`,
      };
    }
    if (run.error) return { failure: `${harness.name} did not start: ${run.error.message}` };
    if (!existsSync(report)) return { failure: `${harness.name} wrote no report\n${output}` };
    const {
      tests: records,
      errors,
      output: printed = [],
    } = JSON.parse(readFileSync(report, 'utf8'));
    return {
      records,
      errors,
      printed,
      exitCode: run.exitCode,
      signal: run.signal,
      output,
      ...collectEvents(eventsDir, results),
    };
  } finally {
    rmSync(out, { recursive: true, force: true });
    rmSync(results, { recursive: true, force: true });
  }
}

/** Runs one child with a bounded lifetime and captures its output for failures. */
async function launch(args, options) {
  const child = spawn(process.execPath, args, options);
  let stdout = '';
  let stderr = '';
  let error;
  let timedOut = false;
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (data) => {
    stdout += data;
  });
  child.stderr.on('data', (data) => {
    stderr += data;
  });
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill('SIGKILL');
  }, INVOCATION_TIMEOUT_MS);
  const [exitCode, signal] = await new Promise((done) => {
    child.on('error', (failure) => {
      error = failure;
    });
    child.on('close', (code, stoppedBy) => done([code, stoppedBy]));
  });
  clearTimeout(timer);
  return { stdout, stderr, error, timedOut, exitCode, signal };
}

/** The worker reporter may lose error details, but its test states and exit status still matter. */
async function checkWorkerFilter(dir, harness, run = runSuite) {
  const filter = nameFilters.find(({ pattern }) => pattern === 'overlap-first$');
  if (filter === undefined) throw new Error('expected.mjs has no overlap-first name filter');
  const result = await run(
    dir,
    harness,
    harness.nameFilter(filter.pattern),
    harness.workerFilter.command,
  );
  if (result.failure) return { problems: [result.failure], sizes: [] };
  const can = capabilities[harness.name];
  const expected = nameFilterRun(harness, can, filter).tests;
  const states = Object.fromEntries(
    Object.entries(expected).map(([name, { state }]) => [name, { state }]),
  );
  const records = result.records.map(({ name, state }) => ({
    name,
    state,
    errors: [],
    annotations: [],
  }));
  const problems = [
    ...result.eventProblems,
    ...compareEvents(result.events, filter.events),
    ...compareSuiteErrors(result.errors, filter.suiteErrors, can),
    ...compareTests(records, states),
  ];
  if (result.exitCode !== 0 || result.signal !== null) {
    problems.push(
      `worker exited with ${result.signal ?? `status ${result.exitCode}`}\n${result.output ?? ''}`,
    );
  }
  return { problems, sizes: [] };
}

/**
 * The abort run: the runner aborts the test of a case whose task waits (the `abort` suite in
 * definitions.ts), and the adapter must stop the case with it. The runners differ in what they
 * make of the aborted test and of its case, so the run checks what they share:
 *
 * - the signal of the task aborted with the test, not at the trial timeout (20 s), which would
 *   also abort it. The task prints one line to say which;
 * - the run still ended, with a record that matches the event schema.
 */
async function checkAbort(dir, harness) {
  const result = await runSuite(dir, harness, [], harness.abort.command);
  if (result.failure) return { problems: [result.failure], sizes: [] };
  const problems = [...result.eventProblems];
  // The line that the task prints, in definitions.ts.
  const aborted = result.printed.filter((line) => line.startsWith('aborted: '));
  if (aborted.length !== 1) {
    problems.push(
      `the task printed ${aborted.length} lines about its abort, expected 1: ${json(result.printed)}`,
    );
  } else if (aborted[0].includes('trial timed out')) {
    problems.push('the signal of the task aborted at the trial timeout, not with the test');
  }
  const runs = result.events.abort ?? [];
  if (Object.keys(result.events).length !== 1 || runs.length !== 1 || !runs[0].completed) {
    problems.push(`events: expected one completed run of "abort", got ${json(result.events)}`);
  }
  return { problems, sizes: [] };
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

/**
 * The errors outside the tests. A runner that reports them for the test file, not for the suite,
 * does not say which suite failed: then only the messages are compared.
 */
function compareSuiteErrors(actual, expected, can) {
  const comparable = (errors) =>
    can.suiteErrors === 'file' ? Object.values(errors).flat().sort() : errors;
  return isDeepStrictEqual(comparable(actual), comparable(expected))
    ? []
    : [`errors outside the tests: expected ${json(expected)}, got ${json(actual)}`];
}

function compareTests(records, expected, testOptions) {
  const problems = [];
  const seen = new Set();
  for (const { name, options, errors, ...record } of records) {
    const { runnerOptions = true, ...expectedRecord } = expected[name] ?? {};
    const actual = withoutEmptyKeys({ ...record, errors: errors.map(errorRecord) });
    if (seen.has(name)) problems.push(`test "${name}" ran more than once`);
    seen.add(name);
    if (!(name in expected)) problems.push(`unexpected test "${name}"`);
    else if (!matches(actual, expectedRecord)) {
      problems.push(`"${name}": expected ${json(expectedRecord)}, got ${json(actual)}`);
    }
    if (runnerOptions && testOptions && !isDeepStrictEqual(options, testOptions)) {
      problems.push(`"${name}": runner options ${json(options)}, expected ${json(testOptions)}`);
    }
  }
  for (const name of Object.keys(expected)) {
    if (!seen.has(name)) problems.push(`missing test "${name}"`);
  }
  return problems;
}

/**
 * Equal, except that a regular expression in `expected` matches the string at its place. A message
 * that a runner's `expect` writes (for example, the diff of `toBe`) is not the same in every runner.
 */
function matches(actual, expected) {
  if (expected instanceof RegExp) return typeof actual === 'string' && expected.test(actual);
  if (Array.isArray(expected)) {
    return (
      Array.isArray(actual) &&
      actual.length === expected.length &&
      expected.every((item, index) => matches(actual[index], item))
    );
  }
  if (typeof expected === 'object' && expected !== null) {
    const keys = Object.keys(expected);
    return (
      typeof actual === 'object' &&
      actual !== null &&
      Object.keys(actual).length === keys.length &&
      keys.every((key) => Object.hasOwn(actual, key) && matches(actual[key], expected[key]))
    );
  }
  return isDeepStrictEqual(actual, expected);
}

/**
 * What a test threw, as the table has it: the name, the message (the whole message, also the lines
 * after the first), the causes, and `at`: the file of the first stack frame that is not in
 * `node_modules` or in Node.js. `at` is where the runner points a person at, so a failure must
 * point at the code of the eval, not at trialkit. It is absent when the stack has no such frame (the
 * error did not come from the task, for example a timeout). `trialkit` is the brand: an adapter's
 * error has none that a runner can read, so no record has it.
 */
function errorRecord({ name, message, stack, causes = [], trialkit }) {
  const at = firstUserFile(stack);
  return {
    name,
    message,
    ...(causes.length > 0 && { causes }),
    ...(at !== undefined && { at }),
    ...(trialkit !== undefined && { trialkit }),
  };
}

/** The name of the file of the first stack frame that is not in `node_modules` or in Node.js. */
function firstUserFile(stack = '') {
  for (const line of stack.split('\n')) {
    if (!/^\s+at /.test(line)) continue;
    // `at name (path:line:column)` or `at path:line:column`. A Windows path can have spaces.
    const path = /\(?([^()]*?):\d+:\d+\)?\s*$/.exec(line.replace(/^\s+at\s+/, ''))?.[1];
    if (path === undefined || path.includes('node_modules') || path.startsWith('node:')) continue;
    return path.replace(/\?.*$/, '').split(/[\\/]/).at(-1);
  }
  return undefined;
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
 * The trialkit runs of an invocation, by eval name: those of the contract reporters, in the events
 * directory, and those of the suites with no `reporters` option, which the adapter writes to
 * eval-results/ in the workspace. Only the evals of `recordedByDefault` may write there.
 */
function collectEvents(eventsDir, results) {
  const reported = readEvents(eventsDir);
  const recorded = readEvents(results);
  const strays = Object.keys(recorded.events).filter((name) => !recordedByDefault.includes(name));
  return {
    events: mergeLists([reported.events, recorded.events]),
    eventProblems: [
      ...reported.eventProblems,
      ...recorded.eventProblems,
      ...strays.map(
        (name) => `"${name}" wrote to ${RESULTS_DIR}/, which only a suite with no reporters does`,
      ),
    ],
  };
}

/**
 * The trialkit runs in a directory of jsonlFile (one JSON Lines file per run), by eval name, and
 * the problems with the files: a line that is not JSON or does not match the schema, a file that
 * does not start with RunStarted, or a file that does not have the name of its run.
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
    const { evalName, runId } = runEvents[0];
    // `<eval name>.<run id>.jsonl`, with each run of characters other than letters, digits, `_`,
    // `.` and `-` in the eval name as one `-`.
    const name = `${evalName.replace(/[^\p{L}\p{N}_.-]+/gu, '-')}.${runId}.jsonl`;
    if (file !== name) problems.push(`${file}: the file of the run must be named ${name}`);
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

/**
 * The labels, the config and the policy, the outcome and trial counts of each case, and the outcome
 * of each check of a run.
 */
function summarizeRun(runEvents) {
  const { labels = {}, config, configHash, policy } = runEvents[0];
  const { summary } = runEvents.at(-1);
  const run = {
    ...(Object.keys(labels).length > 0 && { labels }),
    ...(config !== undefined && { config, configHash }),
    policy,
    ...(summary?.stoppedBy !== undefined && { stoppedBy: summary.stoppedBy }),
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
    if (event.type === 'TrialCompleted' && event.metrics?.contractPeak !== undefined) {
      run.peak = Math.max(run.peak ?? 0, event.metrics.contractPeak);
    }
  }
  return run;
}

/**
 * Each eval that ran a test has exactly one run, which completed. The policy of a run is compared
 * only for an eval whose table lists one.
 */
function compareEvents(actual, expected) {
  const want = Object.fromEntries(
    Object.entries(expected).map(([evalName, run]) => [evalName, [{ ...run, completed: true }]]),
  );
  const got = Object.fromEntries(
    Object.entries(actual).map(([evalName, runs]) => [
      evalName,
      expected[evalName]?.policy === undefined ? runs.map(({ policy: _, ...run }) => run) : runs,
    ]),
  );
  return Object.keys({ ...want, ...got }).flatMap((evalName) =>
    isDeepStrictEqual(got[evalName], want[evalName])
      ? []
      : [`events of "${evalName}": expected ${json(want[evalName])}, got ${json(got[evalName])}`],
  );
}

/** The fixtures install copies of the packages, and `pnpm build` refreshes them. */
function staleCopies(dir, packages) {
  return packages.flatMap((name) => {
    const copy = files(join(dir, 'node_modules/@trialkit', name, 'dist'));
    if (copy === undefined) return [`node_modules/@trialkit/${name} is missing: run pnpm install`];
    const built = files(join(root, 'packages', name, 'dist'));
    return isDeepStrictEqual(built, copy)
      ? []
      : [`node_modules/@trialkit/${name} is not the build in packages/${name}: run pnpm build`];
  });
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

/** The JSON of a value, with a regular expression as its text. */
function json(value) {
  return JSON.stringify(value, (_key, item) => (item instanceof RegExp ? String(item) : item));
}

export {
  checkRun,
  checkWorkerFilter,
  compareEvents,
  compareSuiteErrors,
  compareTests,
  errorRecord,
  expectedTests,
  firstUserFile,
  formatFailure,
  matches,
  parseEvent,
  staleCopies,
};
