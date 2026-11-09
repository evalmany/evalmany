// The results that every runner must report for the contract suite (at every version of it).
// scripts/contract.mjs compares each run with these tables. The tables are for a runner that has
// every capability below; the driver adjusts them for a runner that lacks one.

/**
 * The annotations of a case test: the trial counts, which each runner shows its own way and its
 * reporter maps to `trials: <counts>` (an annotation in Vitest, a diagnostic in node:test, a line
 * on the console in Jest), then the warnings.
 */
const counts = (text, ...warnings) => [`trials: ${text}`, ...warnings];

// An error case, whose task threw. The test fails with a short infrastructure error: one line, the
// reason once, then the task's stack, whose first frame in user code is the task (`at`), and the
// error that the task's error names as its cause. No runner can read a brand from it (`trialkit`).
const taskFailed = (needs) => ({
  state: 'failed',
  annotations: counts('0/0 trials passed, 1 error'),
  errors: [
    {
      name: 'InfrastructureError',
      message: `0/0 trials passed, 1 error, needs ${needs}; Error: task failed in trial 1`,
      causes: ['Error: connection refused'],
      at: 'definitions.ts',
    },
  ],
});

// An error case that core ended, not the task: the reason is a timeout, or a `TypeError` of `run`,
// `score` or a refused runner feature. `at` is the file of the first frame of the stack in user
// code: the declaring call for an error with no frame of its own (a timeout, a refused runner
// feature), and the body for a call of `run` or `score` that core refused or that the body did not
// await. A mistake in the use of trialkit (`misuse`) keeps the class of its error, `TypeError`; the
// others are `InfrastructureError`.
const coreError = (annotations, message, at, name = 'InfrastructureError') => ({
  state: 'failed',
  annotations,
  errors: [
    {
      name,
      message,
      ...(at !== undefined && { at }),
    },
  ],
});

// The line of `close()` about set checks that cases which skipped while they ran made partial.
const partialLine = (count, names) =>
  `Error: set checks are partial: ${count} cases skipped while they ran: ${names}. A set check over part of the cases is not a pass. Make the cases run, or mark them \`skip\` in the dataset.`;

// A body that fails an assertion of the runner's own `expect`. The message is the runner's (the diff
// of `toBe`), so the table has its shape only: the counts and the verdict, the message of the last
// failing trial, and a line for each other failing trial. The name is the runner's too. The stack
// is that of the assertion error, so the first frame in user code is the assertion in the body. The
// case ran `ran` trials and passed `passes` of them, and its trials failed from trial `first` on.
const assertionFailedAt = (passes, ran, needs, first) => ({
  state: 'failed',
  annotations: counts(`${passes}/${ran} trials passed`),
  errors: [
    {
      name: /^(Assertion)?Error$/,
      message: new RegExp(
        `^${passes}/${ran} trials passed, needs ${needs}; .+${Array.from(
          { length: ran - first },
          (_, i) => `\\n {2}trial ${first + i}: [^\\n]+`,
        ).join('')}$`,
        's',
      ),
      at: 'definitions.ts',
    },
  ],
});

// Two trials, both failed.
const assertionFailed = assertionFailedAt(0, 2, 2, 1);

// The test of the set checks, which fails when a check does. The stack is that of the call that
// declared the suite, which has no frame in user code of its own.
const checksFailed = (message) => ({
  state: 'failed',
  errors: [{ name: 'Error', message, at: 'definitions.ts' }],
});

const CORE_CHECKS = [
  '1 of 2 set checks failed',
  '✗ core cases pass: fail — 2/3 cases passed (66.7%, 95% CI 20.8%–93.9%); needs ≥ 100.0%',
  '✓ stable cases pass: pass — 2/2 cases passed (100.0%, 95% CI 34.2%–100.0%); needs ≥ 100.0%',
].join('\n');

/**
 * Each test by full name (`<eval name> > <test name>`), as the reporter of the runner records it
 * (scripts/contract.mjs describes the record). Keys that a test does not have (no errors, no note,
 * no annotations) are left out.
 */
export const tests = {
  'concurrency > overlap-first': { state: 'passed', annotations: counts('2/2 trials passed') },
  'concurrency > overlap-second': { state: 'passed', annotations: counts('2/2 trials passed') },
  'concurrency > overlap-third': { state: 'passed', annotations: counts('2/2 trials passed') },
  'concurrency > set checks': { state: 'passed' },
  'run guard > guard-hangs': coreError(
    counts('0/0 trials passed, 1 error'),
    '0/0 trials passed, 1 error, needs 1; TimeoutError: run timed out after 50 ms',
    'definitions.ts',
  ),
  'run guard > guard-not-started': {
    state: 'skipped',
    note: 'run timed out after 50 ms',
    annotations: counts('0/0 trials passed'),
  },
  'error guard > guard-errors': taskFailed(1),
  'error guard > guard-not-started': {
    state: 'skipped',
    note: 'error limit of 1 reached',
    annotations: counts('0/0 trials passed'),
  },
  'outcomes > passes': { state: 'passed', annotations: counts('2/2 trials passed') },
  'outcomes > fails': {
    state: 'failed',
    annotations: counts('0/2 trials passed'),
    errors: [
      {
        name: 'Error',
        message: [
          '0/2 trials passed, needs 2; exact: expected right, got wrong',
          '  trial 1: exact: expected right, got wrong',
          '  trial 2: exact: expected right, got wrong',
        ].join('\n'),
        at: 'definitions.ts',
      },
    ],
  },
  'outcomes > flaky': { state: 'passed', annotations: counts('2/3 trials passed') },
  'outcomes > errors': taskFailed(2),
  // The task throws an error that is not about infrastructure: a failure with no score, and the
  // error of the task is the reason of the case. The error of the test has the stack of the throw.
  'outcomes > invariant': {
    state: 'failed',
    annotations: counts('0/2 trials passed'),
    errors: [
      {
        name: 'Error',
        message: [
          '0/2 trials passed, needs 2; Error: invariant broken',
          '  trial 1: Error: invariant broken',
          '  trial 2: Error: invariant broken',
        ].join('\n'),
        at: 'definitions.ts',
      },
    ],
  },
  'outcomes > known-bug': {
    state: 'skipped',
    note: 'xfail: bug 7',
    annotations: counts('0/2 trials passed'),
  },
  'outcomes > fixed-bug': {
    state: 'passed',
    annotations: counts(
      '2/2 trials passed',
      'warning: marked xfail (bug 8) but passed; remove the mark',
    ),
  },
  'outcomes > not-ready': {
    state: 'skipped',
    note: 'needs a live model',
    annotations: counts('0/0 trials passed'),
  },
  'outcomes > no-account': {
    state: 'skipped',
    note: 'no test account',
    annotations: counts('0/0 trials passed'),
  },
  'outcomes > set checks': checksFailed(CORE_CHECKS),
  'passing checks > first': { state: 'passed', annotations: counts('1/1 trials passed') },
  'passing checks > second': { state: 'passed', annotations: counts('1/1 trials passed') },
  'passing checks > set checks': { state: 'passed' },
  'partial checks > ran': { state: 'passed', annotations: counts('1/1 trials passed') },
  'partial checks > no-account': {
    state: 'skipped',
    note: 'no test account',
    annotations: counts('0/0 trials passed'),
  },
  'partial checks > not-ready': {
    state: 'skipped',
    note: 'not ready',
    annotations: counts('0/0 trials passed'),
  },
  // One check skips and one passes: the test passes with a warning.
  'partial checks > set checks': {
    state: 'passed',
    annotations: ['warning: - all cases pass: skip — partial: 1 of 2 cases ran'],
  },
  'run options > kept': { state: 'passed', annotations: counts('1/1 trials passed') },
  'run options > dropped': {
    state: 'skipped',
    note: 'filtered out',
    annotations: counts('0/0 trials passed'),
  },
  'run options > set checks': checksFailed(
    '1 of 1 set checks failed\n✗ all cases pass: fail — partial: 1 of 2 cases ran',
  ),
  'errors > broken': taskFailed(1),
  // The reporter error fails the suite's closing hook, not a test, also not set checks.
  'reporter errors > first': { state: 'passed', annotations: counts('1/1 trials passed') },
  'reporter errors > set checks': { state: 'passed' },
  // It runs longer than the contract configs' test timeout (100 ms).
  'test timeout > slow': { state: 'passed', annotations: counts('1/1 trials passed') },
  // Its reporter takes longer to close than the contract configs' hook timeout (100 ms).
  'slow close > first': { state: 'passed', annotations: counts('1/1 trials passed') },
  // The timeout error has no stack frame of its own, so its stack is that of the declaring call.
  'trial timeout > hangs': coreError(
    counts('0/0 trials passed, 1 error'),
    '0/0 trials passed, 1 error, needs 1; TimeoutError: trial timed out after 50 ms',
    'definitions.ts',
  ),
  // Declaring the suite of an eval with no case throws, and the test of this eval reports that.
  'empty dataset > declaring the suite throws': {
    state: 'passed',
    annotations: counts('1/1 trials passed'),
  },
  // Declaring the suite of a definition that core refuses (no scorer) throws too.
  'invalid definition > declaring the suite throws': {
    state: 'passed',
    annotations: counts('1/1 trials passed'),
  },
  // A mark is a reason, a non-empty string: declaring a suite for a case with `skip: false` throws.
  'false skip mark > declaring the suite throws': {
    state: 'passed',
    annotations: counts('1/1 trials passed'),
  },
  // Every case skips, so no test fails. The suite fails when it closes: no case ran to a verdict.
  'all skipped > first': {
    state: 'skipped',
    note: 'no test account',
    annotations: counts('0/0 trials passed'),
  },
  'all skipped > second': {
    state: 'skipped',
    note: 'no test account',
    annotations: counts('0/0 trials passed'),
  },
  // The first case uses the token budget, so the second case skips. The suite fails when it closes.
  'token budget > first': { state: 'passed', annotations: counts('1/1 trials passed') },
  'token budget > second': {
    state: 'skipped',
    note: 'token budget of 10 reached',
    annotations: counts('0/0 trials passed'),
  },
  // The dataset and the output hold objects of another realm.
  'foreign realm > object': { state: 'passed', annotations: counts('1/1 trials passed') },
  // A suite with no `reporters` option, and one with `reporters: []`.
  'default reporter > first': { state: 'passed', annotations: counts('1/1 trials passed') },
  'no reporters > first': { state: 'passed', annotations: counts('1/1 trials passed') },

  // The test form (`describeEval`): the cases of `outcomes`, with the assertion of the body in
  // place of a failed score. The set checks are those of `outcomes`.
  'form outcomes > passes': { state: 'passed', annotations: counts('2/2 trials passed') },
  'form outcomes > fails': {
    ...assertionFailed,
    annotations: counts(
      '0/2 trials passed',
      /^logs: trial 1: #1 \+[\d.e-]+ ms contract evidence\ntrial 2: #1 \+[\d.e-]+ ms contract evidence$/,
    ),
  },
  'form outcomes > flaky': { state: 'passed', annotations: counts('2/3 trials passed') },
  'form outcomes > errors': taskFailed(2),
  'form outcomes > known-bug': {
    state: 'skipped',
    note: 'xfail: bug 7',
    annotations: counts('0/2 trials passed'),
  },
  'form outcomes > fixed-bug': {
    state: 'passed',
    annotations: counts(
      '2/2 trials passed',
      'warning: marked xfail (bug 8) but passed; remove the mark',
    ),
  },
  'form outcomes > not-ready': {
    state: 'skipped',
    note: 'needs a live model',
    annotations: counts('0/0 trials passed'),
  },
  'form outcomes > no-account': {
    state: 'skipped',
    note: 'no test account',
    annotations: counts('0/0 trials passed'),
  },
  // `it.skip`: the runner does not run the test. The case has no result, and no check covers it.
  'form outcomes > not started': { state: 'skipped' },
  // Its error is the custom matcher's: the message is the same in every runner, the name is not.
  'form outcomes > custom matcher': {
    state: 'failed',
    annotations: counts('0/2 trials passed'),
    errors: [
      {
        name: /^(Assertion)?Error$/,
        message:
          '0/2 trials passed, needs 2; expected right, got wrong\n  trial 1: expected right, got wrong',
        at: 'definitions.ts',
      },
    ],
  },
  // The task throws an error that is not about infrastructure, so `run` rejects, and the body does
  // not catch it: a failure, with the message of the error as its reason. The error of the test is
  // the task's own, with the counts and the verdict on its message.
  'form outcomes > invariant': {
    state: 'failed',
    annotations: counts('0/2 trials passed'),
    errors: [
      {
        name: 'Error',
        message: '0/2 trials passed, needs 2; invariant broken\n  trial 1: invariant broken',
        at: 'definitions.ts',
      },
    ],
  },
  'form outcomes > set checks': checksFailed(CORE_CHECKS),
  // A table of rows, and `score` in place of an assertion: a score that does not pass throws an
  // error with the scorer's name and its reason, so the first frame in user code is the `score` call.
  'form rows > row right': { state: 'passed', annotations: counts('1/1 trials passed') },
  'form rows > row wrong': {
    state: 'failed',
    annotations: counts('0/1 trials passed'),
    errors: [
      {
        name: 'Error',
        message: '0/1 trials passed, needs 1; exact: expected right, got wrong',
        at: 'definitions.ts',
      },
    ],
  },
  'form rows > set checks': checksFailed(
    '1 of 1 set checks failed\n✗ all cases pass: fail — 1/2 cases passed (50.0%, 95% CI 9.5%–90.5%); needs ≥ 100.0%',
  ),
  'form checks > ran': { state: 'passed', annotations: counts('1/1 trials passed') },
  'form checks > no-account': {
    state: 'skipped',
    note: 'no test account',
    annotations: counts('0/0 trials passed'),
  },
  'form checks > not-ready': {
    state: 'skipped',
    note: 'not ready',
    annotations: counts('0/0 trials passed'),
  },
  'form checks > set checks': {
    state: 'passed',
    annotations: ['warning: - all cases pass: skip — partial: 1 of 2 cases ran'],
  },
  // Two blocks of one file, each with its own trial policy (`formPolicies` in definitions.ts). 16
  // passes in 20 trials stop at the 16th pass, or at the 5th failure, which makes 16 impossible. A
  // majority of 3 trials stops at the 2nd.
  'form policy strict > all right': { state: 'passed', annotations: counts('16/16 trials passed') },
  'form policy strict > all wrong': assertionFailedAt(0, 5, 16, 1),
  'form policy strict > fifteen right': assertionFailedAt(15, 20, 16, 16),
  'form policy majority > all right': { state: 'passed', annotations: counts('2/2 trials passed') },
  'form policy majority > all wrong': assertionFailed,
  'form policy majority > fifteen right': {
    state: 'passed',
    annotations: counts('2/2 trials passed'),
  },
  // What only the test form has. `run` refuses another input at its call in the body. A call of
  // `run` or `score` that the body does not await points at the call.
  'form errors > another input': coreError(
    counts('1/1 trials passed, 1 error'),
    '1/1 trials passed, 1 error, needs 2; TypeError: a case has one input: trial 2 called run with another input than trial 1',
    'definitions.ts',
    'TypeError',
  ),
  'form errors > unawaited score': coreError(
    counts('0/0 trials passed, 1 error'),
    '0/0 trials passed, 1 error, needs 2; TypeError: score() was not awaited',
    'definitions.ts',
    'TypeError',
  ),
  'form errors > unawaited run': coreError(
    counts('0/0 trials passed, 1 error'),
    '0/0 trials passed, 1 error, needs 2; TypeError: run() was not awaited',
    'definitions.ts',
    'TypeError',
  ),
  // A trial that calls `ctx.skip` after the counted trials decided the verdict keeps the verdict:
  // a majority of 3 decides at the 2nd trial, and early stop is off, so the 3rd trial runs and
  // skips. The skip does not turn a failure into a skipped test. A skip while the verdict is open
  // ends the case in `skip`, with the trial that passed.
  'form skip after verdict > passes then skips': {
    state: 'passed',
    annotations: counts('2/2 trials passed'),
  },
  'form skip after verdict > fails then skips': assertionFailed,
  'form skip after verdict > skips while open': {
    state: 'skipped',
    note: 'quota exceeded',
    annotations: counts('1/1 trials passed'),
  },
  // `it(name, { xfail: '' })` throws when the block is declared, as core refuses an empty mark.
  'form marks > declaring the test throws': {
    state: 'passed',
    annotations: counts('1/1 trials passed'),
  },
  'form duplicate > duplicate suite throws': {
    state: 'passed',
    annotations: counts('1/1 trials passed'),
  },
  'form default reporter > first': { state: 'passed', annotations: counts('1/1 trials passed') },
};

/**
 * The runner features that do not combine with trials (design section 10). A test that uses one
 * ends in `error`, and the message says why. Only a runner that has the feature declares the test
 * (`refusals` in `capabilities`), so `refusalTables` gives the tests and the events of one runner.
 * The message of a refused feature comes from core, after the body returned, with no frame of its
 * own: the stack is that of the call that declared the suite. Fake timers have a suite of their
 * own, with two trials: the first trial installs them, and the second one does not run.
 */
const refusals = {
  'expect.soft': {
    test: 'soft assertion',
    reason:
      'expect.soft does not work in an eval test: a soft failure does not end the trial, and the runner fails the test whatever the verdict; use expect',
  },
  'expect.assertions': {
    test: 'expected assertions',
    reason:
      'expect.assertions and expect.hasAssertions do not work in an eval test: the runner counts the assertions of all the trials of the test',
  },
  snapshot: {
    test: 'snapshot',
    reason:
      'snapshots do not work in an eval test: each trial asserts on a new output, and the first one that the runner writes becomes the truth; assert on the parts of the output that must hold',
  },
};
const FAKE_TIMERS =
  'fake timers do not work in an eval test: they stop the time limit of each trial (trialTimeoutMs), the only limit of the test; use real timers in the file of the eval (vi.useRealTimers(), jest.useRealTimers())';

/** Opt-in scoring matchers exist in Vitest and Jest, not node:test. */
export const matcherTables = {
  tests: {
    // An ordinary test exercises refusal outside a trial; the adapter does not set its options.
    'matcher outside trial': { state: 'passed', runnerOptions: false },
    'matcher timeout isolation > late continuation': {
      state: 'passed',
      annotations: counts('1/1 trials passed, 1 error'),
    },
    'form matchers > negated score': {
      state: 'failed',
      annotations: counts('0/0 trials passed, 1 error'),
      errors: [
        {
          name: 'TypeError',
          message:
            '0/0 trials passed, 1 error, needs 1; TypeError: expect(...).not.toPass() does not work in an eval test; toPass records a score that must pass',
          at: 'definitions.ts',
        },
      ],
    },
    'form matchers > passing score': { state: 'passed', annotations: counts('1/1 trials passed') },
    'form matchers > expected value': { state: 'passed', annotations: counts('1/1 trials passed') },
    'form matchers > failing score': {
      state: 'failed',
      annotations: counts('0/1 trials passed'),
      errors: [
        {
          name: 'Error',
          message: '0/1 trials passed, needs 1; exact: expected right, got wrong',
          at: 'definitions.ts',
        },
      ],
    },
    'form matchers > infrastructure': {
      state: 'failed',
      annotations: counts('0/0 trials passed, 1 error'),
      errors: [
        {
          name: 'InfrastructureError',
          message: /^0\/0 trials passed, 1 error, needs 1; .*model unavailable/,
          at: 'definitions.ts',
        },
      ],
    },
  },
  events: {
    'form matchers': {
      cases: {
        'passing score': 'pass 1/1',
        'failing score': 'fail 0/1',
        'expected value': 'pass 1/1',
        infrastructure: 'error 0/1',
        'negated score': 'error 0/1',
      },
      checks: {},
    },
    'matcher timeout isolation': {
      cases: { 'late continuation': 'pass 1/2' },
      checks: {},
    },
  },
};

/** The tests and the events of `form refusals` and `form fake timers`, for the runner's features. */
export function refusalTables(features) {
  const chosen = features.flatMap((feature) => refusals[feature] ?? []);
  const fakeTimers = features.includes('fake timers');
  return {
    tests: {
      ...Object.fromEntries(
        chosen.map(({ test, reason }) => [
          `form refusals > ${test}`,
          coreError(
            counts('0/0 trials passed, 1 error'),
            `0/0 trials passed, 1 error, needs 1; TypeError: ${reason}`,
            'definitions.ts',
            'TypeError',
          ),
        ]),
      ),
      ...(fakeTimers && {
        'form fake timers > fake timers': coreError(
          counts('1/1 trials passed, 1 error'),
          `1/1 trials passed, 1 error, needs 2; TypeError: ${FAKE_TIMERS}`,
          'definitions.ts',
          'TypeError',
        ),
      }),
    },
    events: {
      ...(chosen.length > 0 && {
        'form refusals': {
          cases: Object.fromEntries(chosen.map(({ test }) => [test, 'error 0/1'])),
          checks: {},
        },
      }),
      ...(fakeTimers && {
        'form fake timers': { cases: { 'fake timers': 'error 1/2' }, checks: {} },
      }),
    },
  };
}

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
  'run guard': ['Error: run stopped early by runTimeout: not every case ran to a verdict'],
  'error guard': ['Error: run stopped early by maxErrors: not every case ran to a verdict'],
  'all skipped': ['Error: no case ran to a verdict'],
  // A case skipped while it ran (ctx.skip), so the set check over all cases is partial.
  'partial checks': [partialLine('1 of 2', '"no-account" (no test account)')],
  'form checks': [partialLine('1 of 2', '"no-account" (no test account)')],
};

/**
 * The config that the suites `run options` and `form checks` pass, and the hash of its canonical
 * JSON (the sha256 of `{"effort":"low","model":"contract"}`).
 */
const runConfig = {
  config: { model: 'contract', effort: 'low' },
  configHash: 'sha256:7c61d38594f5b3eaf115e78cb23220267ced9c3a4ee439d47daf7b87cc551e03',
};

/**
 * The trialkit events of each eval that started a run. A case is `<outcome> <passing
 * trials>/<trials>`, so the flaky case shows its three trials. A check is its outcome; a skipped
 * check also has its reason. `labels`, `config` and `configHash` are the fields of RunStarted, when
 * there are any. `policy` is its policy: an eval is checked for it only when its entry lists it.
 * Every run ends with RunCompleted.
 */
const outcomeCases = {
  passes: 'pass 2/2',
  fails: 'fail 0/2',
  flaky: 'pass 2/3',
  errors: 'error 0/1',
  invariant: 'fail 0/2',
  'known-bug': 'xfail 0/2',
  'fixed-bug': 'xpass 2/2',
  'not-ready': 'skip 0/0',
  'no-account': 'skip 0/0',
};
const outcomeChecks = { 'core cases pass': 'fail', 'stable cases pass': 'pass' };

export const events = {
  concurrency: {
    peak: 2,
    cases: {
      'overlap-first': 'pass 2/2',
      'overlap-second': 'pass 2/2',
      'overlap-third': 'pass 2/2',
    },
    checks: { 'dataset order': 'pass' },
  },
  'run guard': {
    stoppedBy: 'runTimeout',
    cases: { 'guard-hangs': 'error 0/1', 'guard-not-started': 'skip 0/0' },
    checks: {},
  },
  'error guard': {
    stoppedBy: 'maxErrors',
    cases: { 'guard-errors': 'error 0/1', 'guard-not-started': 'skip 0/0' },
    checks: {},
  },
  outcomes: { cases: outcomeCases, checks: outcomeChecks },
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
    ...runConfig,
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
  'false skip mark': { cases: { 'declaring the suite throws': 'pass 1/1' }, checks: {} },
  'all skipped': { cases: { first: 'skip 0/0', second: 'skip 0/0' }, checks: {} },
  'token budget': {
    stoppedBy: 'tokenBudget',
    cases: { first: 'pass 1/1', second: 'skip 0/0' },
    checks: {},
  },
  'foreign realm': { cases: { object: 'pass 1/1' }, checks: {} },
  // The runs of the suites with no `reporters` option, which are in eval-results/. The suite with
  // `reporters: []` has none.
  'default reporter': { cases: { first: 'pass 1/1' }, checks: {} },
  'form default reporter': { cases: { first: 'pass 1/1' }, checks: {} },
  // The test form writes the same events as the definition form, and one more failing case.
  'form outcomes': {
    cases: { ...outcomeCases, 'custom matcher': 'fail 0/2' },
    checks: outcomeChecks,
  },
  'form rows': {
    cases: { 'row right': 'pass 1/1', 'row wrong': 'fail 0/1' },
    checks: { 'all cases pass': 'fail' },
  },
  'form checks': {
    labels: { source: 'contract' },
    ...runConfig,
    cases: { ran: 'pass 1/1', 'no-account': 'skip 0/0', 'not-ready': 'skip 0/0' },
    checks: { 'all cases pass': 'skip: partial: 1 of 2 cases ran', 'ran cases pass': 'pass' },
  },
  'form errors': {
    cases: {
      'another input': 'error 1/2',
      'unawaited score': 'error 0/1',
      'unawaited run': 'error 0/1',
    },
    checks: {},
  },
  // The policy of each block, and the trials that its cases ran before the policy decided them.
  'form policy strict': {
    policy: { trials: 20, verdict: { atLeast: 16 }, earlyStop: true, errorRetries: 0 },
    cases: { 'all right': 'pass 16/16', 'all wrong': 'fail 0/5', 'fifteen right': 'fail 15/20' },
    checks: {},
  },
  'form policy majority': {
    policy: { trials: 3, verdict: 'majority', earlyStop: true, errorRetries: 0 },
    cases: { 'all right': 'pass 2/2', 'all wrong': 'fail 0/2', 'fifteen right': 'pass 2/2' },
    checks: {},
  },
  // The 3rd trial of a case skips after the 2nd decided its verdict, and the verdict stays.
  'form skip after verdict': {
    policy: { trials: 3, verdict: 'majority', earlyStop: false, errorRetries: 0 },
    cases: {
      'passes then skips': 'pass 2/2',
      'fails then skips': 'fail 0/2',
      'skips while open': 'skip 1/1',
    },
    checks: {},
  },
  'form marks': { cases: { 'declaring the test throws': 'pass 1/1' }, checks: {} },
  'form duplicate': {
    labels: { model: 'm', prompt: 'p' },
    cases: { 'duplicate suite throws': 'pass 1/1' },
    checks: {},
  },
};

/**
 * The evals whose suite has no `reporters` option. The adapter writes each of their runs to
 * `eval-results/` in the working directory (the workspace), and no other eval writes there.
 */
export const recordedByDefault = ['default reporter', 'form default reporter'];

/**
 * The run of the focused test: the run that the `only` command of a harness starts. Its test file
 * has `it.only`, `it.skip` and a test that is neither. The runner runs `focused` and leaves out the
 * others, also `set checks`, as a name filter does (`filteredTests` below). Only `focused` starts
 * the run, so the check over all cases is partial, and the closing hook passes: no case skipped
 * while it ran.
 */
export const focused = {
  tests: {
    'form only > focused': { state: 'passed', annotations: counts('1/1 trials passed') },
    'form only > other': { state: 'skipped' },
    'form only > skipped': { state: 'skipped' },
    'form only > set checks': { state: 'skipped' },
  },
  suiteErrors: {},
  events: {
    'form only': {
      cases: { focused: 'pass 1/1' },
      checks: { 'all cases pass': 'skip: partial: 1 of 3 cases ran' },
    },
  },
};

/**
 * Runs with a name filter (the pattern is a regular expression on the test name and its suite).
 * Only the listed tests run. The others are skipped without a note, or the runner leaves them out
 * (`filteredTests` below). Only the evals of those tests start a run, and no check passes over a
 * subset.
 */
export const nameFilters = [
  {
    pattern: 'overlap-first$',
    tests: { 'concurrency > overlap-first': tests['concurrency > overlap-first'] },
    suiteErrors: {},
    events: {
      concurrency: {
        peak: 1,
        cases: { 'overlap-first': 'pass 2/2' },
        checks: { 'dataset order': 'skip: partial: 1 of 3 cases ran' },
      },
    },
  },
  {
    pattern: 'flaky',
    tests: {
      'outcomes > flaky': tests['outcomes > flaky'],
      'form outcomes > flaky': tests['form outcomes > flaky'],
    },
    suiteErrors: {},
    events: {
      outcomes: {
        cases: { flaky: 'pass 2/3' },
        checks: {
          'core cases pass': 'skip: partial: 1 of 3 cases ran',
          'stable cases pass': 'skip: partial: 1 of 2 cases ran',
        },
      },
      'form outcomes': {
        cases: { flaky: 'pass 2/3' },
        checks: {
          'core cases pass': 'skip: partial: 1 of 3 cases ran',
          'stable cases pass': 'skip: partial: 1 of 2 cases ran',
        },
      },
    },
  },
  // Every case of the two checks runs, but the runner drops their `set checks` tests.
  {
    pattern: '(?:^| > | )(?:passes|fails|flaky)$',
    tests: Object.fromEntries(
      ['outcomes', 'form outcomes'].flatMap((suite) =>
        ['passes', 'fails', 'flaky'].map((name) => [
          `${suite} > ${name}`,
          tests[`${suite} > ${name}`],
        ]),
      ),
    ),
    suiteErrors: Object.fromEntries(
      ['outcomes', 'form outcomes'].map((suite) => [
        suite,
        [
          'Error: ✗ core cases pass: fail — 2/3 cases passed (66.7%, 95% CI 20.8%–93.9%); needs ≥ 100.0%',
        ],
      ]),
    ),
    events: Object.fromEntries(
      ['outcomes', 'form outcomes'].map((suite) => [
        suite,
        {
          cases: { passes: 'pass 2/2', fails: 'fail 0/2', flaky: 'pass 2/3' },
          checks: { 'core cases pass': 'fail', 'stable cases pass': 'pass' },
        },
      ]),
    ),
  },
  // Each set checks test starts the run of its eval, and no case runs: every check is partial.
  {
    pattern: 'set checks',
    tests: {
      'concurrency > set checks': {
        state: 'skipped',
        note: '- dataset order: skip — partial: 0 of 3 cases ran',
      },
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
      'run options > set checks': checksFailed(
        '1 of 1 set checks failed\n✗ all cases pass: fail — partial: 0 of 2 cases ran',
      ),
      'reporter errors > set checks': {
        state: 'skipped',
        note: '- all cases pass: skip — partial: 0 of 1 cases ran',
      },
      'form outcomes > set checks': {
        state: 'skipped',
        note: '- core cases pass: skip — partial: 0 of 3 cases ran; - stable cases pass: skip — partial: 0 of 2 cases ran',
      },
      'form rows > set checks': {
        state: 'skipped',
        note: '- all cases pass: skip — partial: 0 of 2 cases ran',
      },
      'form checks > set checks': {
        state: 'skipped',
        note: '- all cases pass: skip — partial: 0 of 2 cases ran; - ran cases pass: skip — partial: 0 of 1 cases ran',
      },
    },
    // The token budget suite has no `set checks` test, so no test of it runs, and its hook passes.
    // No case ran in any suite, so none of them fails for the lack of a verdict: the person who
    // chose only `set checks` knows that no case ran.
    suiteErrors: reporterErrors,
    events: {
      concurrency: { cases: {}, checks: { 'dataset order': 'skip: partial: 0 of 3 cases ran' } },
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
        ...runConfig,
        cases: {},
        checks: { 'all cases pass': 'fail' },
      },
      'reporter errors': {
        cases: {},
        checks: { 'all cases pass': 'skip: partial: 0 of 1 cases ran' },
      },
      'form outcomes': {
        cases: {},
        checks: {
          'core cases pass': 'skip: partial: 0 of 3 cases ran',
          'stable cases pass': 'skip: partial: 0 of 2 cases ran',
        },
      },
      'form rows': {
        cases: {},
        checks: { 'all cases pass': 'skip: partial: 0 of 2 cases ran' },
      },
      'form checks': {
        labels: { source: 'contract' },
        ...runConfig,
        cases: {},
        checks: {
          'all cases pass': 'skip: partial: 0 of 2 cases ran',
          'ran cases pass': 'skip: partial: 0 of 1 cases ran',
        },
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
 * - `only`: the harness can run a test file with a focused test (`it.only`) apart from the other
 *   files, and the contract suite has a run for it (`focused`): the runner runs the focused test
 *   and leaves out the other tests of that file (`filteredTests` tells how it reports them).
 * - `refusals`: the runner features that do not combine with trials, which the runner has and the
 *   adapter refuses (`refusalTables`). `expect.soft` is Vitest's alone. Vitest and Jest have
 *   `expect.assertions`, inline snapshots and fake timers, and node:test has none of them: its
 *   test body has no snapshot assertion, and its mock timers are not detected (see the README).
 */
export const capabilities = {
  vitest: {
    runtimeSkip: true,
    filteredTests: 'skipped',
    suiteErrors: 'suite',
    testOptions: true,
    abort: true,
    only: true,
    matchers: true,
    refusals: ['expect.soft', 'expect.assertions', 'snapshot', 'fake timers'],
  },
  'node-test': {
    runtimeSkip: true,
    filteredTests: 'omitted',
    suiteErrors: 'suite',
    testOptions: false,
    abort: true,
    only: true,
    matchers: false,
    refusals: [],
  },
  jest: {
    runtimeSkip: false,
    filteredTests: 'skipped',
    suiteErrors: 'file',
    testOptions: false,
    abort: false,
    only: true,
    matchers: true,
    refusals: ['expect.assertions', 'snapshot', 'fake timers'],
  },
};
