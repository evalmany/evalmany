// The results that every runner version must report for the contract suite.
// scripts/contract.mjs compares each run with these tables.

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
  'outcomes > errors': {
    state: 'failed',
    errors: [
      {
        name: 'InfrastructureError',
        message: 'Error: subject failed in trial 1',
        trialkit: 'infrastructure',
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
  'partial checks > skipped': { state: 'skipped', note: 'not ready' },
  'partial checks > set checks': {
    state: 'skipped',
    note: '- all cases pass: skip — partial: 1 of 2 cases ran',
  },
  'errors > broken': { state: 'skipped', note: 'error: Error: subject failed in trial 1' },
  'invalid > case': {
    state: 'failed',
    errors: [{ name: 'TypeError', message: 'eval "invalid" needs at least one scorer' }],
  },
  'invalid > set checks': {
    state: 'failed',
    errors: [{ name: 'TypeError', message: 'eval "invalid" needs at least one scorer' }],
  },
  // The reporter error fails the suite's afterAll hook, not a test, also not set checks.
  'reporter errors > first': { state: 'passed' },
  'reporter errors > set checks': { state: 'passed' },
  // It runs longer than the contract config's testTimeout (100 ms).
  'test timeout > slow': { state: 'passed' },
};

/** The errors outside the tests, by suite: only the hook of the suite with a failing reporter. */
export const suiteErrors = {
  'reporter errors': ['Error: reporter error: Error: disk full'],
};

/**
 * The trialkit events of each eval that started a run (the invalid eval does not). A case is
 * `<outcome> <passing trials>/<trials>`, so the flaky case shows its three trials. A check is its
 * outcome; a skipped check also has its reason. Every run ends with RunCompleted.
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
    cases: { ran: 'pass 1/1', skipped: 'skip 0/0' },
    checks: { 'all cases pass': 'skip: partial: 1 of 2 cases ran' },
  },
  errors: { cases: { broken: 'error 0/1' }, checks: {} },
  'reporter errors': { cases: { first: 'pass 1/1' }, checks: { 'all cases pass': 'pass' } },
  'test timeout': { cases: { slow: 'pass 1/1' }, checks: {} },
};

/**
 * A run with a name filter (`-t`) that selects one case. The other tests are skipped without a note,
 * the set checks test too. Only the eval of the case starts a run, no check passes or fails, and no
 * hook fails.
 */
export const filtered = {
  pattern: 'flaky',
  test: 'outcomes > flaky',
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
};
