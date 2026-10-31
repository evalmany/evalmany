// The results that every runner version must report for the contract suite.
// scripts/contract.mjs compares each run with these tables.

const invalidEval = {
  state: 'failed',
  errors: [{ name: 'TypeError', message: 'eval "invalid" needs at least one scorer' }],
};

/**
 * Each test by full name (`<eval name> > <test name>`), as reporter.mjs records it. Keys that a test
 * does not have (no errors, no note, no annotations) are left out.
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
  // After the reason, the message has the subject's stack and its cause (reporter.mjs leaves out
  // the stack frames, and checks that one points at the subject).
  'outcomes > errors': {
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
  },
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
  'errors > broken': { state: 'skipped', note: 'error: Error: subject failed in trial 1' },
  'invalid > case': invalidEval,
  'invalid > set checks': invalidEval,
  // The reporter error fails the suite's afterAll hook, not a test, also not set checks.
  'reporter errors > first': { state: 'passed' },
  'reporter errors > set checks': { state: 'passed' },
  // It runs longer than the contract config's testTimeout (100 ms).
  'test timeout > slow': { state: 'passed' },
  // Its reporter takes longer to close than the contract config's hookTimeout (100 ms).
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
};

/** The errors outside the tests, by suite: only the hook of the suite with a failing reporter. */
export const suiteErrors = {
  'reporter errors': ['Error: reporter error: Error: disk full'],
};

/**
 * The trialkit events of each eval that started a run (the invalid eval does not). A case is
 * `<outcome> <passing trials>/<trials>`, so the flaky case shows its three trials. A check is its
 * outcome; a skipped check also has its reason. `labels` are the labels on RunStarted, when there
 * are any. Every run ends with RunCompleted.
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
};

/**
 * Runs with a name filter (`-t <pattern>`). Only the listed tests run; the others are skipped
 * without a note. Only the evals of those tests start a run, and no check passes over a subset.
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
      'invalid > set checks': invalidEval,
      'reporter errors > set checks': {
        state: 'skipped',
        note: '- all cases pass: skip — partial: 0 of 1 cases ran',
      },
    },
    suiteErrors,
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
