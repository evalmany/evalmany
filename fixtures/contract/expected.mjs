// The results that every runner must report for the contract suite (at every version of it).
// scripts/contract.mjs compares each run with these tables. The tables are for a runner that has
// every capability below; the driver adjusts them for a runner that lacks one.

// An error case, whose subject threw. The test fails with an infrastructure error. After the reason,
// the message has the subject's stack and its cause (the driver leaves out the stack frames, and
// checks that one points at the subject).
const subjectFailed = {
  state: 'failed',
  errors: [
    {
      name: 'InfrastructureError',
      message: 'Error: subject failed in trial 1',
      trialkit: 'infrastructure',
      details: 'Error: subject failed in trial 1\nCaused by: Error: connection refused',
      subjectFrame: true,
    },
  ],
};

/**
 * Each test by full name (`<eval name> > <test name>`), as the reporter of the runner records it
 * (scripts/contract.mjs describes the record). Keys that a test does not have (no errors, no note,
 * no annotations) are left out.
 */
export const tests = {
  'outcomes > passes': { state: 'passed' },
  'outcomes > fails': {
    state: 'failed',
    errors: [
      {
        name: 'Error',
        message: [
          '0 of 2 trials passed, needs 2; exact: expected right, got wrong',
          '  trial 1: exact: expected right, got wrong',
          '  trial 2: exact: expected right, got wrong',
        ].join('\n'),
      },
    ],
  },
  'outcomes > flaky': { state: 'passed' },
  'outcomes > errors': subjectFailed,
  'outcomes > known-bug': { state: 'skipped', note: 'xfail: bug 7' },
  'outcomes > fixed-bug': {
    state: 'passed',
    annotations: ['warning: marked xfail (bug 8) but passed; remove the mark'],
  },
  'outcomes > not-ready': { state: 'skipped', note: 'needs a live model' },
  'outcomes > no-account': { state: 'skipped', note: 'no test account' },
  'outcomes > set checks': {
    state: 'failed',
    errors: [
      {
        name: 'Error',
        message: [
          '1 of 2 set checks failed',
          '✗ core cases pass: fail — 2/3 cases passed (66.7%, 95% CI 20.8%–93.9%); needs ≥ 100.0%',
          '✓ stable cases pass: pass — 2/2 cases passed (100.0%, 95% CI 34.2%–100.0%); needs ≥ 100.0%',
        ].join('\n'),
      },
    ],
  },
  'passing checks > first': { state: 'passed' },
  'passing checks > second': { state: 'passed' },
  'passing checks > set checks': { state: 'passed' },
  'partial checks > ran': { state: 'passed' },
  'partial checks > no-account': { state: 'skipped', note: 'no test account' },
  'partial checks > not-ready': { state: 'skipped', note: 'not ready' },
  // One check skips and one passes: the test passes with a warning.
  'partial checks > set checks': {
    state: 'passed',
    annotations: ['warning: - all cases pass: skip — partial: 1 of 2 cases ran'],
  },
  'run options > kept': { state: 'passed' },
  'run options > dropped': { state: 'skipped', note: 'filtered out' },
  'run options > set checks': {
    state: 'failed',
    errors: [
      {
        name: 'Error',
        message: '1 of 1 set checks failed\n✗ all cases pass: fail — partial: 1 of 2 cases ran',
      },
    ],
  },
  'errors > broken': subjectFailed,
  // The reporter error fails the suite's closing hook, not a test, also not set checks.
  'reporter errors > first': { state: 'passed' },
  'reporter errors > set checks': { state: 'passed' },
  // It runs longer than the contract configs' test timeout (100 ms).
  'test timeout > slow': { state: 'passed' },
  // Its reporter takes longer to close than the contract configs' hook timeout (100 ms).
  'slow close > first': { state: 'passed' },
  'trial timeout > hangs': {
    state: 'failed',
    errors: [
      {
        name: 'InfrastructureError',
        message: 'TimeoutError: trial timed out after 50 ms',
        trialkit: 'infrastructure',
      },
    ],
  },
  // Declaring the suite of an eval with no case throws, and the test of this eval reports that.
  'empty dataset > declaring the suite throws': { state: 'passed' },
  // Declaring the suite of a definition that core refuses (no scorer) throws too.
  'invalid definition > declaring the suite throws': { state: 'passed' },
  // Every case skips, so no test fails. The suite fails when it closes: no case ran to a verdict.
  'all skipped > first': { state: 'skipped', note: 'no test account' },
  'all skipped > second': { state: 'skipped', note: 'no test account' },
  // The first case uses the token budget, so the second case skips. The suite fails when it closes.
  'token budget > first': { state: 'passed' },
  'token budget > second': { state: 'skipped', note: 'token budget of 10 reached' },
  // The dataset and the output hold objects of another realm.
  'foreign realm > object': { state: 'passed' },
};

// The closing hook of the suite with a failing reporter fails. Its tests pass.
const reporterErrors = { 'reporter errors': ['Error: reporter error: Error: disk full'] };

/**
 * The errors outside the tests, by suite: the closing hook of the suite with a failing reporter,
 * that of the suite that the token budget stopped, and that of the suite in which every case
 * skipped. A runner that reports them for the test file, not the suite (`suiteErrors: 'file'`
 * below), is compared on the messages only.
 */
export const suiteErrors = {
  ...reporterErrors,
  'token budget': ['Error: run stopped early by tokenBudget: not every case ran to a verdict'],
  'all skipped': ['Error: no case ran to a verdict'],
};

/**
 * The trialkit events of each eval that started a run. A case is `<outcome> <passing
 * trials>/<trials>`, so the flaky case shows its three trials. A check is its outcome; a skipped
 * check also has its reason. `labels` are the labels on RunStarted, when there are any. Every run
 * ends with RunCompleted.
 */
export const events = {
  outcomes: {
    cases: {
      passes: 'pass 2/2',
      fails: 'fail 0/2',
      flaky: 'pass 2/3',
      errors: 'error 0/1',
      'known-bug': 'xfail 0/2',
      'fixed-bug': 'xpass 2/2',
      'not-ready': 'skip 0/0',
      'no-account': 'skip 0/0',
    },
    checks: { 'core cases pass': 'fail', 'stable cases pass': 'pass' },
  },
  'passing checks': {
    cases: { first: 'pass 1/1', second: 'pass 1/1' },
    checks: { 'all cases pass': 'pass' },
  },
  'partial checks': {
    cases: { ran: 'pass 1/1', 'no-account': 'skip 0/0', 'not-ready': 'skip 0/0' },
    checks: { 'all cases pass': 'skip: partial: 1 of 2 cases ran', 'ran cases pass': 'pass' },
  },
  'run options': {
    labels: { source: 'contract' },
    cases: { kept: 'pass 1/1', dropped: 'skip 0/0' },
    checks: { 'all cases pass': 'fail' },
  },
  errors: { cases: { broken: 'error 0/1' }, checks: {} },
  'reporter errors': { cases: { first: 'pass 1/1' }, checks: { 'all cases pass': 'pass' } },
  'test timeout': { cases: { slow: 'pass 1/1' }, checks: {} },
  'slow close': { cases: { first: 'pass 1/1' }, checks: {} },
  'trial timeout': { cases: { hangs: 'error 0/1' }, checks: {} },
  'empty dataset': { cases: { 'declaring the suite throws': 'pass 1/1' }, checks: {} },
  'invalid definition': { cases: { 'declaring the suite throws': 'pass 1/1' }, checks: {} },
  'all skipped': { cases: { first: 'skip 0/0', second: 'skip 0/0' }, checks: {} },
  'token budget': { cases: { first: 'pass 1/1', second: 'skip 0/0' }, checks: {} },
  'foreign realm': { cases: { object: 'pass 1/1' }, checks: {} },
};

/**
 * Runs with a name filter (the pattern is a regular expression on the test name and its suite).
 * Only the listed tests run. The others are skipped without a note, or the runner leaves them out
 * (`filteredTests` below). Only the evals of those tests start a run, and no check passes over a
 * subset.
 */
export const nameFilters = [
  {
    pattern: 'flaky',
    tests: { 'outcomes > flaky': tests['outcomes > flaky'] },
    suiteErrors: {},
    events: {
      outcomes: {
        cases: { flaky: 'pass 2/3' },
        checks: {
          'core cases pass': 'skip: partial: 1 of 3 cases ran',
          'stable cases pass': 'skip: partial: 1 of 2 cases ran',
        },
      },
    },
  },
  // Each set checks test starts the run of its eval, and no case runs: every check is partial.
  {
    pattern: 'set checks',
    tests: {
      'outcomes > set checks': {
        state: 'skipped',
        note: '- core cases pass: skip — partial: 0 of 3 cases ran; - stable cases pass: skip — partial: 0 of 2 cases ran',
      },
      'passing checks > set checks': {
        state: 'skipped',
        note: '- all cases pass: skip — partial: 0 of 2 cases ran',
      },
      'partial checks > set checks': {
        state: 'skipped',
        note: '- all cases pass: skip — partial: 0 of 2 cases ran; - ran cases pass: skip — partial: 0 of 1 cases ran',
      },
      'run options > set checks': {
        state: 'failed',
        errors: [
          {
            name: 'Error',
            message: '1 of 1 set checks failed\n✗ all cases pass: fail — partial: 0 of 2 cases ran',
          },
        ],
      },
      'reporter errors > set checks': {
        state: 'skipped',
        note: '- all cases pass: skip — partial: 0 of 1 cases ran',
      },
    },
    // The token budget suite has no `set checks` test, so no test of it runs, and its hook passes.
    // No case ran in any suite, so none of them fails for the lack of a verdict: the person who
    // chose only `set checks` knows that no case ran.
    suiteErrors: reporterErrors,
    events: {
      outcomes: {
        cases: {},
        checks: {
          'core cases pass': 'skip: partial: 0 of 3 cases ran',
          'stable cases pass': 'skip: partial: 0 of 2 cases ran',
        },
      },
      'passing checks': {
        cases: {},
        checks: { 'all cases pass': 'skip: partial: 0 of 2 cases ran' },
      },
      'partial checks': {
        cases: {},
        checks: {
          'all cases pass': 'skip: partial: 0 of 2 cases ran',
          'ran cases pass': 'skip: partial: 0 of 1 cases ran',
        },
      },
      'run options': {
        labels: { source: 'contract' },
        cases: {},
        checks: { 'all cases pass': 'fail' },
      },
      'reporter errors': {
        cases: {},
        checks: { 'all cases pass': 'skip: partial: 0 of 1 cases ran' },
      },
    },
  },
];

/**
 * Where the runners genuinely differ, by the name of the runner. Everything that is not here is
 * the same for every runner.
 *
 * - `runtimeSkip`: a running test can skip itself. Jest cannot, so a test that the tables show as
 *   skipped with a note passes, and its note is a line on the console.
 * - `filteredTests`: what a name filter does to the tests that it drops: `skipped` reports them as
 *   skipped, `omitted` leaves them out of the results (node:test).
 * - `suiteErrors`: where the runner reports an error of the closing hook: for the `suite` or for
 *   the test file (Jest).
 * - `testOptions`: the harness can read the options that the adapter sets on each test (Vitest).
 * - `abort`: the runner gives each test an abort signal, which aborts when the runner cancels the
 *   test (Vitest: `ctx.signal`; node:test: `t.signal`), and the harness can make the runner cancel
 *   it. Then the adapter passes the signal to the case, and the contract suite has an abort run.
 *   Jest has no such signal: its adapter cannot stop a case when Jest ends the test.
 */
export const capabilities = {
  vitest: {
    runtimeSkip: true,
    filteredTests: 'skipped',
    suiteErrors: 'suite',
    testOptions: true,
    abort: true,
  },
  'node-test': {
    runtimeSkip: true,
    filteredTests: 'omitted',
    suiteErrors: 'suite',
    testOptions: false,
    abort: true,
  },
  jest: {
    runtimeSkip: false,
    filteredTests: 'skipped',
    suiteErrors: 'file',
    testOptions: false,
    abort: false,
  },
};
