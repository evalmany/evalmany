// Runs the adapter contract suite (fixtures/contract) in each fixture workspace, with the runner
// and the runner version of the workspace, and compares the results with
// fixtures/contract/expected.mjs. Each workspace runs the suite in these ways: all tests; each name
// filter of expected.mjs (`-t`, whatever the runner calls it); the extra runs of its runner
// (Vitest: shuffled, concurrent and with runner retries, and in a vm context with `vmThreads`;
// Jest: with `jest.retryTimes` and without globals); the abort run, when the runner can abort a
// test; the run of the focused test (`it.only`); Jest's worker name-filter run; and two shards.
// Each line of JSON Lines that the runs write must match spec/schemas/events.schema.json.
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
//   workerFilter   { command(dir, args) }: run a name filter inside a real Jest worker
//   parallelFiles  { files, args, command?, statesOnly? }: two files in parallel worker processes
//   skipFilter     { args, command }: a node:test skip-pattern run
//   nativeConcurrency  { args, command }: the test form's runner-native concurrency contract
//   notice         explanation of a check unavailable on the current runtime, when applicable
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
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { inspect, isDeepStrictEqual } from 'node:util';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import {
  capabilities,
  duplicateFixtureTables,
  events,
  focused,
  legacyTimerTables,
  matcherTables,
  nameFilters,
  nativeConcurrencyTables,
  recordedByDefault,
  refusalTables,
  suiteErrors,
  tests,
} from '../fixtures/contract/expected.mjs';
import jest from '../fixtures/contract/jest/harness.mjs';
import nodeTest from '../fixtures/contract/node-test/harness.mjs';
import vitest from '../fixtures/contract/vitest/harness.mjs';

const root = join(import.meta.dirname, '..');
const fixturesRoot = resolve(root, process.env.TRIALKIT_CONTRACT_FIXTURES_ROOT ?? 'fixtures');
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
const eventTypes = new Set(schema.oneOf.map(({ $ref }) => $ref.slice('#/$defs/'.length)));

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
      .map((workspace) => ({ harness, workspace, dir: join(fixturesRoot, workspace) })),
  );
  const release = acquireWorkspaceLocks(jobs.map(({ dir }) => dir));
  try {
    console.log(`Contract suite: ${Object.keys(tests).length} shared tests`);
    for (const harness of harnesses.filter(({ name, workspaces }) =>
      workspaces.some((workspace) => selected(name, workspace)),
    )) {
      if (harness.notice) console.log(`${harness.name}: ${harness.notice}`);
      for (const { name, detail } of harness.extraRuns) {
        if (detail) console.log(`${harness.name} ${name}: ${detail}`);
      }
    }
    const completed = await runWorkspaces(jobs, WORKSPACE_CONCURRENCY, async (job) => {
      if (interruptedBy) {
        return {
          line: `${job.workspace.padEnd(11)} ${job.harness.name}`,
          problems: ['interrupted'],
        };
      }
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

/** Invocations remain active until their supervisor has stopped and reaped its workers. */
const activeRunners = new Set();
let interruptedBy = null;
let interruptExitCode = null;
let interruptStopQueued = false;

function stopRunner(binding) {
  const { child } = binding;
  if (process.platform !== 'darwin') {
    // EOF is also sent if the driver itself exits.
    child.stdin?.end();
    return;
  }
  // The macOS supervisor stays alive as group leader until its workers have exited, so its
  // process ID cannot be recycled while this group kill is needed.
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;
  }
}

function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== 'ESRCH';
  }
}

async function waitForRunnerTree(pid) {
  if (pid === undefined || process.platform !== 'darwin') return;
  while (processAlive(-pid)) {
    await new Promise((done) => {
      setTimeout(done, 25);
    });
  }
}

function bindRunner(child) {
  const { promise: quiet, resolve: markQuiet } = Promise.withResolvers();
  const binding = { child, quiet, markQuiet };
  child.stdin?.on('error', () => {});
  activeRunners.add(binding);
  return binding;
}

/**
 * Takes every selected workspace lock before a runner starts, and releases them together.
 * SIGINT and SIGTERM refuse new runners, kill the active runners and the workers they spawned,
 * and release the locks only after that tree has exited. With nothing running, the locks are
 * released before the signal handler returns.
 */
export function acquireWorkspaceLocks(dirs) {
  const acquired = [];
  let released = false;
  const release = () => {
    if (released || activeRunners.size > 0) return;
    released = true;
    process.off('exit', onExit);
    process.off('SIGINT', onInterrupt);
    process.off('SIGTERM', onTerminate);
    for (const path of acquired.splice(0)) rmSync(path, { recursive: true, force: true });
  };
  const onExit = () => {
    release();
  };
  const onSignal = (signal) => {
    const code = signal === 'SIGTERM' ? 143 : 130;
    if (interruptExitCode === null) interruptExitCode = code;
    interruptedBy ??= signal;
    const pending = [...activeRunners];
    if (pending.length === 0) {
      release();
      process.exit(interruptExitCode);
    }
    if (interruptStopQueued) return;
    interruptStopQueued = true;
    for (const binding of pending) stopRunner(binding);
    void (async () => {
      await Promise.all(pending.map((binding) => binding.quiet));
      release();
      process.exit(interruptExitCode);
    })();
  };
  // process.emit('SIGINT') passes no name; a real signal's argument is the same name.
  const onInterrupt = () => onSignal('SIGINT');
  const onTerminate = () => onSignal('SIGTERM');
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
    for (const path of acquired.splice(0)) rmSync(path, { recursive: true, force: true });
    throw error;
  }
  process.on('exit', onExit);
  process.on('SIGINT', onInterrupt);
  process.on('SIGTERM', onTerminate);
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
    if (interruptedBy) break;
    results.push(await checkRun(dir, harness, run));
  }
  if (interruptedBy) {
    return {
      line: `${workspace.padEnd(11)} ${harness.name}`,
      problems: ['interrupted'],
    };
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

if (import.meta.main) {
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
      ...(can.sharedDuplicateFixture && duplicateFixtureTables.events),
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
    {
      name: 'native concurrency',
      invocations: [harness.nativeConcurrency.args],
      command: harness.nativeConcurrency.command,
      ...nativeConcurrencyTables(harness.name),
    },
    ...(can.abort ? [{ name: 'abort', check: (dir) => checkAbort(dir, harness) }] : []),
    ...(harness.workerFilter
      ? [{ name: 'worker -t', check: (dir) => checkWorkerFilter(dir, harness) }]
      : []),
    ...(harness.parallelFiles ? [parallelFilesRun(harness)] : []),
    ...(harness.skipFilter ? [skipFilterRun(harness)] : []),
    ...(can.only ? [focusedRun(harness, can)] : []),
    // Each eval is in one test file, so it runs in one shard, and each test in exactly one.
    { name: 'sharded', invocations: [harness.shard(1, 2), harness.shard(2, 2)], ...all },
  ];
}

/** Two independent files run in workers; the concurrency eval must still look ahead. */
function parallelFilesRun(harness) {
  const names = ['form lifecycle', 'concurrency'];
  const selected = Object.fromEntries(
    Object.entries(tests).filter(([name]) => names.some((suite) => name.startsWith(`${suite} > `))),
  );
  return {
    name: 'parallel files',
    invocations: [harness.parallelFiles.args],
    command: harness.parallelFiles.command,
    statesOnly: harness.parallelFiles.statesOnly,
    tests: harness.parallelFiles.statesOnly
      ? Object.fromEntries(Object.entries(selected).map(([name, { state }]) => [name, { state }]))
      : selected,
    suiteErrors: {},
    events: Object.fromEntries(names.map((name) => [name, events[name]])),
    resultProblems: ({ printed }) => {
      const prefix = 'trialkit-contract: parallel worker ';
      const proofs = printed.filter((line) => line.startsWith(prefix));
      const expectedFiles = harness.parallelFiles.files;
      try {
        const workers = proofs.map((line) => JSON.parse(line.slice(prefix.length)));
        if (workers.length !== expectedFiles.length)
          throw new Error('missing or duplicate file proof');
        for (const file of expectedFiles) {
          const own = workers.filter((worker) => worker.file === file);
          if (own.length !== 1) throw new Error(`expected one proof for ${file}`);
          const [{ pid, peer, peerPid }] = own;
          const other = workers.find((worker) => worker.file !== file);
          if (
            !Number.isSafeInteger(pid) ||
            pid <= 0 ||
            pid === peerPid ||
            peer !== other?.file ||
            peerPid !== other?.pid
          ) {
            throw new Error(`invalid distinct-process rendezvous for ${file}`);
          }
        }
        return [];
      } catch (error) {
        return [`parallel worker proof: ${error.message}; got ${json(proofs)}`];
      }
    },
  };
}

/** A skip pattern must keep node:test from looking ahead into an excluded case. */
function skipFilterRun(harness) {
  return {
    name: 'skip pattern',
    invocations: [harness.skipFilter.args],
    command: harness.skipFilter.command,
    tests: {
      'concurrency > overlap-first': tests['concurrency > overlap-first'],
      'concurrency > overlap-third': tests['concurrency > overlap-third'],
      'concurrency > set checks': {
        state: 'skipped',
        note: '- dataset order: skip — partial: 2 of 3 cases ran',
      },
    },
    suiteErrors: {},
    events: {
      concurrency: {
        peak: 1,
        cases: {
          'overlap-first': events.concurrency.cases['overlap-first'],
          'overlap-third': events.concurrency.cases['overlap-third'],
        },
        checks: { 'dataset order': 'skip: partial: 2 of 3 cases ran' },
      },
    },
  };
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
    ...(can.sharedDuplicateFixture && duplicateFixtureTables.tests),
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
    if (interruptedBy) break;
    results.push(await runSuite(dir, harness, args, run.command));
  }
  if (interruptedBy) return { problems: ['interrupted'], sizes: [] };
  const failures = results.flatMap((result) => result.failure ?? []);
  if (failures.length > 0) return { problems: failures, sizes: [] };
  const records = results.flatMap((result) =>
    run.statesOnly
      ? result.records.map(({ name, state }) => ({ name, state, errors: [], annotations: [] }))
      : result.records,
  );
  const errors = mergeLists(results.map((result) => result.errors));
  const can = capabilities[harness.name];
  const problems = [
    ...results.flatMap((result) => result.eventProblems),
    ...results.flatMap((result) => run.resultProblems?.(result) ?? []),
    ...compareSuiteErrors(errors, run.suiteErrors, can),
    ...compareTests(records, run.tests, can.testOptions && harness.testOptions),
    ...compareEvents(mergeLists(results.map((result) => result.events)), run.events),
    ...results.flatMap((result) => {
      const failed =
        result.records.some((record) => record.state === 'failed') ||
        Object.values(result.errors).some((messages) => messages.length > 0);
      const expected = failed ? 1 : 0;
      return result.exitCode === expected && result.signal === null
        ? []
        : [
            `runner exited with ${result.signal ?? `status ${result.exitCode}`}; expected status ${expected} without a signal\n${result.output}`,
          ];
    }),
  ];
  return { problems, sizes: results.map((result) => result.records.length) };
}

/**
 * Runs the runner once in the workspace: the reporter's tests, errors and printed lines, and the
 * trialkit runs. `command` builds the arguments of the run, as `harness.command` does.
 */
async function runSuite(dir, harness, args, command = harness.command, allowAbort = false) {
  if (interruptedBy) return { failure: 'contract run interrupted' };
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
    if (interruptedBy) return { failure: 'contract run interrupted' };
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
      ...collectEvents(eventsDir, results, allowAbort),
    };
  } finally {
    rmSync(out, { recursive: true, force: true });
    rmSync(results, { recursive: true, force: true });
  }
}

function startSupervisor(args, options) {
  const directory = mkdtempSync(join(tmpdir(), 'trialkit-contract-supervisor-'));
  const configPath = join(directory, 'config.json');
  const resultPath = join(directory, 'result.json');
  const mac = process.platform === 'darwin';
  let executable = process.execPath;
  if (!mac) {
    const localPython = join(
      root,
      '.venv',
      process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python',
    );
    if (existsSync(localPython)) executable = localPython;
    else executable = process.platform === 'win32' ? 'python' : 'python3';
  }
  const supervisor = join(
    import.meta.dirname,
    mac ? 'contract-supervisor-macos.mjs' : 'contract-supervisor.py',
  );
  const supervisorArgs = mac ? [supervisor, configPath] : ['-I', supervisor, configPath];
  let child;
  try {
    writeFileSync(
      configPath,
      JSON.stringify({ executable: process.execPath, args, result: resultPath }),
    );
    child = spawn(executable, supervisorArgs, {
      ...options,
      detached: mac,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
  } catch (error) {
    rmSync(directory, { recursive: true, force: true });
    throw error;
  }
  return { directory, resultPath, child };
}

function runnerResult(resultPath, stopped, supervisorExit, supervisorSignal) {
  if (!existsSync(resultPath)) {
    if (stopped) return { signal: 'SIGKILL' };
    const error = new Error(
      `contract supervisor exited without a result (${supervisorSignal ?? `status ${supervisorExit}`})`,
    );
    error.code = 'ESUPERVISOR';
    return { error };
  }
  try {
    const result = JSON.parse(readFileSync(resultPath, 'utf8'));
    if (result.error) {
      const error = new Error(result.error.message);
      error.code = result.error.code;
      return { error };
    }
    return result;
  } catch (cause) {
    return { error: new Error('contract supervisor wrote an invalid result', { cause }) };
  }
}

/** Runs one runner and stops its workers on interrupt or timeout. */
async function launch(args, options) {
  if (interruptedBy) {
    const error = new Error('contract run interrupted');
    error.code = 'EINTR';
    return {
      stdout: '',
      stderr: '',
      error,
      timedOut: false,
      exitCode: null,
      signal: interruptedBy,
    };
  }
  const { directory, resultPath, child } = startSupervisor(args, options);
  const binding = bindRunner(child);
  let stdout = '';
  let stderr = '';
  let error;
  let timedOut = false;
  child.stdout.setEncoding('utf8').on('data', (data) => {
    stdout += data;
  });
  child.stderr.setEncoding('utf8').on('data', (data) => {
    stderr += data;
  });
  const timer = setTimeout(() => {
    timedOut = true;
    stopRunner(binding);
  }, INVOCATION_TIMEOUT_MS);
  const closed = new Promise((done) => {
    child.on('error', (failure) => {
      error = failure;
    });
    child.once('close', (code, stoppedBy) => done([code, stoppedBy]));
  });
  try {
    const [supervisorExit, supervisorSignal] = await closed;
    await waitForRunnerTree(child.pid);
    const result = error
      ? { error }
      : runnerResult(resultPath, timedOut || interruptedBy, supervisorExit, supervisorSignal);
    return {
      stdout,
      stderr,
      error: result.error,
      timedOut,
      exitCode: result?.exitCode ?? null,
      signal: result?.signal ?? null,
    };
  } finally {
    clearTimeout(timer);
    try {
      rmSync(directory, { recursive: true, force: true });
    } finally {
      activeRunners.delete(binding);
      binding.markQuiet();
    }
  }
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
  const result = await runSuite(dir, harness, [], harness.abort.command, true);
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
  if (Object.keys(result.events).length !== 1 || runs.length !== 1) {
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
    const optionsProblem = compareTestOptions(name, options, testOptions, runnerOptions);
    if (optionsProblem !== undefined) problems.push(optionsProblem);
  }
  for (const name of Object.keys(expected)) {
    if (!seen.has(name)) problems.push(`missing test "${name}"`);
  }
  return problems;
}

function compareTestOptions(name, actual, defaults, override) {
  if (!defaults || override === false) return undefined;
  const wanted = override === true ? defaults : { ...defaults, ...override };
  if (!isDeepStrictEqual(actual, wanted)) {
    return `"${name}": runner options ${json(actual)}, expected ${json(wanted)}`;
  }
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
function collectEvents(eventsDir, results, allowAbort) {
  const reported = readEvents(eventsDir, allowAbort);
  const recorded = readEvents(results, allowAbort);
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
 * Read one complete, schema-valid run per JSONL file, named after the run. Report invalid
 * files without admitting them to the comparison.
 */
function readEvents(dir, allowAbort = false) {
  const runsByEval = new Map();
  const problems = [];
  for (const file of existsSync(dir) ? readdirSync(dir) : []) {
    const lines = readFileSync(join(dir, file), 'utf8').split('\n');
    const before = problems.length;
    const runEvents = lines.flatMap((line, i) => parseEvent(line, `${file}:${i + 1}`, problems));
    if (problems.length !== before) continue;
    const summary = projectRun(runEvents, file, allowAbort);
    if (typeof summary === 'string') {
      problems.push(`${file}: ${summary}`);
      continue;
    }
    const { evalName } = runEvents[0];
    if (!runsByEval.has(evalName)) runsByEval.set(evalName, []);
    runsByEval.get(evalName).push(summary);
  }
  return { events: Object.fromEntries(runsByEval), eventProblems: problems };
}

/** The event on one line of JSON Lines (none for a blank line). Records the line's problems. */
function parseEvent(line, where, problems) {
  if (line.trim() === '') return [];
  let event;
  try {
    event = JSON.parse(line);
  } catch (error) {
    problems.push(`${where}: not JSON: ${error.message}`);
    return [];
  }
  if (validateEvent(event)) return [event];
  const type = typeof event?.type === 'string' ? event.type : undefined;
  problems.push(`${where}${type === undefined ? '' : ` ${type}`}: ${schemaErrors(event, type)}`);
  return [];
}

/**
 * Why the event does not match the schema. The schema is a `oneOf` over the event types, so its
 * errors list every type; the errors of the event's own type say more.
 */
function schemaErrors(event, type) {
  const validateType = eventTypes.has(type)
    ? ajv.getSchema(`${schema.$id}#/$defs/${type}`)
    : undefined;
  if (validateType === undefined || validateType(event))
    return ajv.errorsText(validateEvent.errors);
  return ajv.errorsText(validateType.errors);
}

/** Reconcile the trial evidence with the case and run summaries before comparing reports. */
function projectRun(runEvents, file, allowAbort) {
  const start = runEvents[0];
  if (start === undefined) return 'empty';
  if (start.type !== 'RunStarted') return 'the first event is not RunStarted';
  const { evalName, runId } = start;
  const name = `${evalName.replace(/[^\p{L}\p{N}_.-]+/gu, '-')}.${runId}.jsonl`;
  if (file !== name) return `the file of the run must be named ${name}`;
  const end = runEvents.at(-1);
  if (end.type !== 'RunCompleted') return 'the last event is not RunCompleted';
  if (end.runId !== runId) return 'RunCompleted has a different run ID';
  const evidence = collectEvidence(runEvents, runId);
  if (typeof evidence === 'string') return evidence;
  const ignored = allowAbort && evalName === 'abort' ? 'hangs' : undefined;
  const missingCase = unfinishedCase(evidence, ignored);
  if (missingCase !== undefined)
    return `completed trials for ${json(missingCase)} have no CaseCompleted`;
  return projectEvidence(evidence, start, end.summary);
}

function projectEvidence(evidence, { labels, config, configHash, policy }, summary) {
  const { cases, checks, caseTotals, checkTotals, peak } = evidence;
  if (!equalBuckets(summary.cases, caseTotals)) return 'summary.cases does not match CaseCompleted';
  if (!equalBuckets(summary.checks, checkTotals))
    return 'summary.checks does not match CheckCompleted';
  return {
    ...(Object.keys(labels).length > 0 && { labels }),
    ...(config !== undefined && { config, configHash }),
    policy,
    ...(summary.stoppedBy !== undefined && { stoppedBy: summary.stoppedBy }),
    cases: Object.fromEntries(cases),
    checks: Object.fromEntries(checks),
    ...(peak !== undefined && { peak }),
  };
}

function collectEvidence(runEvents, runId) {
  const evidence = {
    started: new Map(),
    cases: new Map(),
    checks: new Map(),
    caseTotals: {},
    checkTotals: {},
    peak: undefined,
  };
  for (let i = 1; i < runEvents.length - 1; i++) {
    const event = runEvents[i];
    if (event.runId !== runId) return `${event.type} has a different run ID`;
    const problem = addEvidence(evidence, event);
    if (problem !== undefined) return problem;
  }
  return evidence;
}

function addEvidence(evidence, event) {
  const { started, cases, checks, checkTotals } = evidence;
  const { type, caseId, outcome } = event;
  switch (type) {
    case 'RunStarted':
    case 'RunCompleted':
      return `unexpected ${type} inside a run`;
    case 'CaseStarted':
      if (started.has(caseId) || cases.has(caseId))
        return `unexpected CaseStarted for ${json(caseId)}`;
      started.set(caseId, { trials: new Map(), pass: 0, fail: 0, error: 0 });
      break;
    case 'TrialStarted':
    case 'TrialCompleted': {
      const peak = event.metrics?.contractPeak;
      if (type === 'TrialCompleted' && peak !== undefined)
        evidence.peak = Math.max(evidence.peak ?? 0, peak);
      return recordTrial(event, started.get(caseId), cases.has(caseId));
    }
    case 'CaseCompleted':
      return recordCase(evidence, event);
    case 'CheckCompleted':
      if (checks.has(event.name)) return `duplicate CheckCompleted for ${json(event.name)}`;
      checks.set(event.name, outcome === 'skip' ? `skip: ${event.reason}` : outcome);
      checkTotals[outcome] = (checkTotals[outcome] ?? 0) + 1;
      break;
  }
}

function recordTrial({ type, caseId, trial, outcome }, evidence, ended) {
  if (ended) return `${type} after CaseCompleted for ${json(caseId)}`;
  const state = evidence?.trials.get(trial);
  if (type === 'TrialStarted') {
    if (!evidence || state !== undefined)
      return `unexpected TrialStarted for ${json(caseId)} trial ${trial}`;
    evidence.trials.set(trial, false);
  } else {
    if (state === undefined)
      return `TrialCompleted without TrialStarted for ${json(caseId)} trial ${trial}`;
    if (state) return `duplicate TrialCompleted for ${json(caseId)} trial ${trial}`;
    evidence.trials.set(trial, true);
    evidence[outcome]++;
  }
}

function recordCase({ started, cases, caseTotals }, { caseId, outcome, passes, failures, errors }) {
  if (cases.has(caseId)) return `duplicate CaseCompleted for ${json(caseId)}`;
  const evidence = started.get(caseId);
  if (!evidence && outcome !== 'skip')
    return `CaseCompleted without CaseStarted for ${json(caseId)}`;
  if (
    passes !== (evidence?.pass ?? 0) ||
    failures !== (evidence?.fail ?? 0) ||
    errors !== (evidence?.error ?? 0)
  ) {
    return `CaseCompleted trial counts do not match completed trials for ${json(caseId)}`;
  }
  cases.set(caseId, { outcome, passes, failures, errors });
  caseTotals[outcome] = (caseTotals[outcome] ?? 0) + 1;
}

function unfinishedCase({ started, cases }, interrupted) {
  for (const [id, { pass, fail, error }] of started) {
    if (pass + fail + error > 0 && id !== interrupted && !cases.has(id)) return id;
  }
}

/** A missing outcome bucket counts as zero. */
function equalBuckets(reported, counted) {
  return Object.keys({ ...reported, ...counted }).every(
    (outcome) => (reported[outcome] ?? 0) === (counted[outcome] ?? 0),
  );
}

/**
 * Each eval that ran a test has exactly one run, which completed. The policy of a run is compared
 * only for an eval whose table lists one.
 */
function compareEvents(actual, expected) {
  const want = Object.fromEntries(
    Object.entries(expected).map(([evalName, run]) => [evalName, [run]]),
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
  launch,
  matches,
  parseEvent,
  readEvents,
  staleCopies,
};
