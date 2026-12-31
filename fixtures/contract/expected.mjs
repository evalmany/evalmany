// The results that every runner must report for the contract suite (at every version of it).
// scripts/contract.mjs compares each run with these tables. The tables are for a runner that has
// every capability below; the driver adjusts them for a runner that lacks one.

/**
 * The annotations of a case test: the trial counts, which each runner shows its own way and its
 * reporter maps to `trials: <counts>` (an annotation in Vitest, a diagnostic in node:test, a line
 * on the console in Jest), then the warnings.
 */
const counts = (text, ...warnings) => [`trials: ${text}`, ...warnings];

/** Derives event trial counts from the same test annotation, including retried errors. */
function caseEvents(table, suite, outcomes) {
  return Object.fromEntries(
    Object.entries(outcomes).map(([name, outcome]) => {
      const annotation = table[`${suite} > ${name}`]?.annotations?.[0];
      const match =
        typeof annotation === 'string' &&
        /^trials: (\d+)\/(\d+) trials passed(?:, (\d+) errors?)?$/.exec(annotation);
      if (!match) throw new Error(`missing trial counts for ${suite} > ${name}`);
      const [, passes, counted, errors = '0'] = match;
      const passed = Number(passes);
      return [
        name,
        { outcome, passes: passed, failures: Number(counted) - passed, errors: Number(errors) },
      ];
    }),
  );
}

// An error case, whose task threw. The test fails with a short infrastructure error: one line, the
// reason once, then the task's stack, whose first frame in user code is the task (`at`), and the
// error that the task's error names as its cause. No runner can read a brand from it (`evalmany`).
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
// await. A mistake in the use of evalmany (`misuse`) keeps the class of its error, `TypeError`; the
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

const trialSampleLine =
  'Error: set check "all cases pass" has an incomplete trial sample: partial: 1 of 3 trials ran. Run every requested trial.';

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

// The line of a failed check that core writes for `outcomes` and `form outcomes`.
const CORE_FAIL =
  '✗ core cases pass: fail — 2/3 cases passed (66.7%, 95% CI 20.8%–93.9%); needs ≥ 100.0%';

const CORE_CHECKS = [
  '1 of 2 set checks failed',
  CORE_FAIL,
  '✓ stable cases pass: pass — 2/2 cases passed (100.0%, 95% CI 34.2%–100.0%); needs ≥ 100.0%',
].join('\n');

// The test of the set checks of `run options`, which fails when `ran` of its 2 cases ran.
const partialFailed = (ran) =>
  checksFailed(`1 of 1 set checks failed\n✗ all cases pass: fail — partial: ${ran} of 2 cases ran`);

// The tests that the definition form (`outcomes`) and the test form (`form outcomes`) report alike.
const alikeOutcomes = {
  passes: { state: 'passed', annotations: counts('2/2 trials passed') },
  flaky: { state: 'passed', annotations: counts('2/3 trials passed') },
  errors: taskFailed(2),
  'known-bug': {
    state: 'skipped',
    note: 'xfail: bug 7',
    annotations: counts('0/2 trials passed'),
  },
  'fixed-bug': {
    state: 'passed',
    annotations: counts(
      '2/2 trials passed',
      'warning: marked xfail (bug 8) but passed; remove the mark',
    ),
  },
  'not-ready': {
    state: 'skipped',
    note: 'needs a live model',
    annotations: counts('0/0 trials passed'),
  },
  'no-account': {
    state: 'skipped',
    note: 'no test account',
    annotations: counts('0/0 trials passed'),
  },
};

/** The rows of `rows` as the tests of `suite`. */
const inSuite = (suite, rows) =>
  Object.fromEntries(Object.entries(rows).map(([name, row]) => [`${suite} > ${name}`, row]));

/**
 * Each test by full name (`<eval name> > <test name>`), as the reporter of the runner records it
 * (scripts/contract.mjs describes the record). Keys that a test does not have (no errors, no note,
 * no annotations) are left out.
 */
export const tests = {
  'form lifecycle > hook-first': {
    state: 'passed',
    annotations: counts('3/3 trials passed'),
  },
  'form lifecycle > hook-second': {
    state: 'passed',
    annotations: counts('3/3 trials passed'),
  },
  ...inSuite('known marks', {
    'known-bug': alikeOutcomes['known-bug'],
    'fixed-bug': alikeOutcomes['fixed-bug'],
    'no-account': alikeOutcomes['no-account'],
    'set checks': {
      state: 'skipped',
      note: '- known only: skip — every covered case is xfail or xpass',
    },
  }),
  'concurrency > overlap-first': { state: 'passed', annotations: counts('2/2 trials passed') },
  'concurrency > overlap-second': { state: 'passed', annotations: counts('2/2 trials passed') },
  'concurrency > overlap-third': { state: 'passed', annotations: counts('2/2 trials passed') },
  'concurrency > set checks': { state: 'passed' },
  'run guard > guard-hangs': coreError(
    counts('0/0 trials passed, 1 error'),
    '0/0 trials passed, 1 error, needs 1; TimeoutError: run timed out after 3000 ms',
    'definitions.ts',
  ),
  'run guard > guard-not-started': {
    state: 'skipped',
    note: 'run timed out after 3000 ms',
    annotations: counts('0/0 trials passed'),
  },
  'error guard > guard-errors': taskFailed(1),
  'error guard > guard-not-started': {
    state: 'skipped',
    note: 'error limit of 1 reached',
    annotations: counts('0/0 trials passed'),
  },
  ...inSuite('outcomes', alikeOutcomes),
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
  'run options > set checks': partialFailed(1),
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
  // The body outlives its trial and calls `run` after the timeout, without awaiting the call: the
  // test reports the timeout alone, and the late call is no unhandled rejection.
  'form late call > unawaited run': coreError(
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
  ...inSuite('form outcomes', alikeOutcomes),
  'form outcomes > fails': {
    ...assertionFailed,
    annotations: counts(
      '0/2 trials passed',
      /^logs: trial 1: #1 \+[\d.e-]+ ms contract evidence\ntrial 2: #1 \+[\d.e-]+ ms contract evidence$/,
    ),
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
  'form default reporter > first': { state: 'passed', annotations: counts('1/1 trials passed') },
};

/** The cases that opt in overlap, and checks run only after both case tests have ended. */
export function nativeConcurrencyTables(runner) {
  if (runner === 'jest') {
    return {
      tests: { 'refuses concurrent Jest tests': { state: 'passed' } },
      suiteErrors: {},
      events: {},
    };
  }
  const group = runner === 'node-test' ? 'native concurrency > cases' : 'native concurrency';
  const cases = { first: 'pass', second: 'pass' };
  const passed = { state: 'passed', annotations: counts('2/2 trials passed') };
  const marked = { ...passed, runnerOptions: { concurrent: true } };
  const testTable = {
    ...inSuite(group, { first: marked, second: marked }),
    ...inSuite('native serial', { first: passed, second: passed }),
    'native concurrency > set checks': { state: 'passed' },
    'native serial > set checks': { state: 'passed' },
  };
  const eventTable = {
    'native concurrency': {
      peak: 2,
      cases: caseEvents(testTable, group, cases),
      checks: { 'all trials': 'pass' },
    },
    'native serial': {
      peak: 1,
      cases: caseEvents(testTable, 'native serial', cases),
      checks: { 'all trials': 'pass' },
    },
  };
  if (runner === 'node-test') {
    const suite = 'native case abort';
    const abortGroup = `${suite} > cases`;
    Object.assign(
      testTable,
      inSuite(abortGroup, {
        cancelled: coreError(
          counts('0/0 trials passed, 1 error'),
          '0/0 trials passed, 1 error, needs 2; Error: cancel one case',
          'native-concurrency.mjs',
        ),
        survives: passed,
      }),
    );
    eventTable[suite] = {
      cases: caseEvents(testTable, abortGroup, { cancelled: 'error', survives: 'pass' }),
      checks: {},
    };
  } else if (runner === 'vitest') {
    const suite = 'native snapshot isolation';
    Object.assign(
      testTable,
      inSuite(suite, {
        snapshot: {
          ...coreError(
            counts('0/0 trials passed, 1 error'),
            /^0\/0 trials passed, 1 error, needs 1; TypeError: snapshots do not work in an eval test:/,
            'snapshot-isolation.eval.ts',
            'TypeError',
          ),
          runnerOptions: { concurrent: true },
        },
        'local assertion count': {
          ...coreError(
            counts('0/0 trials passed, 1 error'),
            `0/0 trials passed, 1 error, needs 1; TypeError: ${refusals['expect.assertions'].reason}`,
            'snapshot-isolation.eval.ts',
            'TypeError',
          ),
          runnerOptions: { concurrent: true },
        },
        'other case': {
          state: 'passed',
          annotations: counts('1/1 trials passed'),
          runnerOptions: { concurrent: true },
        },
      }),
    );
    eventTable[suite] = {
      cases: caseEvents(testTable, suite, {
        snapshot: 'error',
        'local assertion count': 'error',
        'other case': 'pass',
      }),
      checks: {},
    };
    const matcherSuite = 'native asymmetric matcher';
    const assertion = {
      state: 'passed',
      annotations: counts('1/1 trials passed'),
      runnerOptions: { concurrent: true },
    };
    Object.assign(testTable, inSuite(matcherSuite, { first: assertion, second: assertion }));
  }
  return { tests: testTable, suiteErrors: {}, events: eventTable };
}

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
  'expect.hasAssertions': {
    test: 'has assertions',
    reason:
      'expect.assertions and expect.hasAssertions do not work in an eval test: the runner counts the assertions of all the trials of the test',
  },
  snapshot: {
    test: 'snapshot',
    reason:
      'snapshots do not work in an eval test: each trial asserts on a new output, and the first one that the runner writes becomes the truth; assert on the parts of the output that must hold',
  },
};

/** Opt-in scoring matchers exist in Vitest and Jest, not node:test. */
const matcherTests = {
  'form timer spy > call-through': { state: 'passed', annotations: counts('2/2 trials passed') },
  'form mixed timer spy > real timeout': {
    state: 'passed',
    annotations: counts('2/2 trials passed'),
  },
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
  'form matchers > caught negated score': {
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
};

export const matcherTables = {
  tests: matcherTests,
  events: {
    'form timer spy': {
      cases: caseEvents(matcherTests, 'form timer spy', { 'call-through': 'pass' }),
      checks: {},
    },
    'form mixed timer spy': {
      cases: caseEvents(matcherTests, 'form mixed timer spy', { 'real timeout': 'pass' }),
      checks: {},
    },
    'form matchers': {
      cases: caseEvents(matcherTests, 'form matchers', {
        'passing score': 'pass',
        'failing score': 'fail',
        'expected value': 'pass',
        infrastructure: 'error',
        'negated score': 'error',
        'caught negated score': 'error',
      }),
      checks: {},
    },
    'matcher timeout isolation': {
      cases: caseEvents(matcherTests, 'matcher timeout isolation', { 'late continuation': 'pass' }),
      checks: {},
    },
  },
};

// Jest legacy timers have no clock marker. This case restores real timers in its second trial;
// applications must not use legacy timers because trial timeouts cannot detect them reliably.
const legacyTimerTests = {
  'form legacy timers > legacy timer detection': {
    state: 'passed',
    annotations: counts('2/2 trials passed'),
  },
};
export const legacyTimerTables = {
  tests: legacyTimerTests,
  events: {
    'form legacy timers': {
      cases: caseEvents(legacyTimerTests, 'form legacy timers', {
        'legacy timer detection': 'pass',
      }),
      checks: {},
    },
  },
};

/** Expected refusal tests and events, including fake timers hidden by a spy. */
export function refusalTables(features) {
  const chosen = features.flatMap((feature) => refusals[feature] ?? []);
  const fakeTimers = features.includes('fake timers');
  const fakeTimerSpy = features.includes('fake timer spy');
  const timeout = coreError(
    counts('0/0 trials passed, 1 error'),
    '0/0 trials passed, 1 error, needs 1; TimeoutError: trial timed out after 50 ms',
    'definitions.ts',
  );
  const retry = { state: 'passed', annotations: counts('1/1 trials passed, 1 error') };
  const hasAssertionCounts = features.includes('expect.assertions');
  const failedStart = {
    state: 'failed',
    errors: [
      { name: 'TypeError', message: /^fake timers do not work in an eval test:.*use real timers/ },
    ],
  };
  const records = {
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
    ...(hasAssertionCounts && {
      ...inSuite('form timeout with 0 retries', {
        'plain hang': timeout,
        'dirty expect': timeout,
      }),
      ...inSuite('form timeout with 1 retries', {
        'plain hang': retry,
        'dirty expect': retry,
      }),
    }),
    ...(fakeTimers && {
      ...inSuite('timers > fake start', {
        'first case': failedStart,
        restored: failedStart,
      }),
      'form fake timers > fake timers': coreError(
        counts('1/1 trials passed, 1 error'),
        /^1\/1 trials passed, 1 error, needs 2; TypeError: fake timers do not work in an eval test:/,
        'definitions.ts',
        'TypeError',
      ),
    }),
    ...(fakeTimerSpy && {
      'form fake timer spy > fake timer spy': coreError(
        counts('1/1 trials passed, 1 error'),
        /^1\/1 trials passed, 1 error, needs 2; TypeError: fake timers do not work in an eval test:/,
        'definitions.ts',
        'TypeError',
      ),
    }),
  };
  return {
    tests: records,
    events: {
      ...(hasAssertionCounts && {
        'form timeout with 0 retries': {
          cases: caseEvents(records, 'form timeout with 0 retries', {
            'plain hang': 'error',
            'dirty expect': 'error',
          }),
          checks: {},
        },
        'form timeout with 1 retries': {
          cases: caseEvents(records, 'form timeout with 1 retries', {
            'plain hang': 'pass',
            'dirty expect': 'pass',
          }),
          checks: {},
        },
      }),
      ...(chosen.length > 0 && {
        'form refusals': {
          cases: caseEvents(
            records,
            'form refusals',
            Object.fromEntries(chosen.map(({ test }) => [test, 'error'])),
          ),
          checks: {},
        },
      }),
      ...(fakeTimers && {
        'form fake timers': {
          cases: caseEvents(records, 'form fake timers', { 'fake timers': 'error' }),
          checks: {},
        },
      }),
      ...(fakeTimerSpy && {
        'form fake timer spy': {
          cases: caseEvents(records, 'form fake timer spy', { 'fake timer spy': 'error' }),
          checks: {},
        },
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
  'partial checks': [
    `${trialSampleLine}\n${partialLine('1 of 2', '"no-account" (no test account)').slice('Error: '.length)}`,
  ],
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
 * The evalmany events of each eval that started a run. A case is `<outcome> <passing
 * trials>/<trials>`, so the flaky case shows its three trials. A check is its outcome; a skipped
 * check also has its reason. `labels`, `config` and `configHash` are the fields of RunStarted, when
 * there are any. `policy` is its policy: an eval is checked for it only when its entry lists it.
 * Every run ends with RunCompleted.
 */
const outcomeKinds = {
  passes: 'pass',
  fails: 'fail',
  flaky: 'pass',
  errors: 'error',
  invariant: 'fail',
  'known-bug': 'xfail',
  'fixed-bug': 'xpass',
  'not-ready': 'skip',
  'no-account': 'skip',
};
const outcomeChecks = { 'core cases pass': 'fail', 'stable cases pass': 'pass' };

export const events = {
  'form lifecycle': {
    cases: caseEvents(tests, 'form lifecycle', { 'hook-first': 'pass', 'hook-second': 'pass' }),
    checks: {},
  },
  concurrency: {
    peak: 2,
    cases: caseEvents(tests, 'concurrency', {
      'overlap-first': 'pass',
      'overlap-second': 'pass',
      'overlap-third': 'pass',
    }),
    checks: { 'dataset order': 'pass' },
  },
  'run guard': {
    stoppedBy: 'runTimeout',
    cases: caseEvents(tests, 'run guard', { 'guard-hangs': 'error', 'guard-not-started': 'skip' }),
    checks: {},
  },
  'error guard': {
    stoppedBy: 'maxErrors',
    cases: caseEvents(tests, 'error guard', {
      'guard-errors': 'error',
      'guard-not-started': 'skip',
    }),
    checks: {},
  },
  outcomes: { cases: caseEvents(tests, 'outcomes', outcomeKinds), checks: outcomeChecks },
  'passing checks': {
    cases: caseEvents(tests, 'passing checks', { first: 'pass', second: 'pass' }),
    checks: { 'all cases pass': 'pass' },
  },
  'known marks': {
    cases: caseEvents(tests, 'known marks', {
      'known-bug': 'xfail',
      'fixed-bug': 'xpass',
      'no-account': 'skip',
    }),
    checks: { 'known only': 'skip: every covered case is xfail or xpass' },
  },
  'partial checks': {
    cases: caseEvents(tests, 'partial checks', {
      ran: 'pass',
      'no-account': 'skip',
      'not-ready': 'skip',
    }),
    checks: { 'all cases pass': 'skip: partial: 1 of 2 cases ran', 'ran cases pass': 'pass' },
  },
  'run options': {
    labels: { source: 'contract' },
    ...runConfig,
    cases: caseEvents(tests, 'run options', { kept: 'pass', dropped: 'skip' }),
    checks: { 'all cases pass': 'fail' },
  },
  errors: { cases: caseEvents(tests, 'errors', { broken: 'error' }), checks: {} },
  'reporter errors': {
    cases: caseEvents(tests, 'reporter errors', { first: 'pass' }),
    checks: { 'all cases pass': 'pass' },
  },
  'test timeout': { cases: caseEvents(tests, 'test timeout', { slow: 'pass' }), checks: {} },
  'slow close': { cases: caseEvents(tests, 'slow close', { first: 'pass' }), checks: {} },
  'trial timeout': { cases: caseEvents(tests, 'trial timeout', { hangs: 'error' }), checks: {} },
  'empty dataset': {
    cases: caseEvents(tests, 'empty dataset', { 'declaring the suite throws': 'pass' }),
    checks: {},
  },
  'invalid definition': {
    cases: caseEvents(tests, 'invalid definition', { 'declaring the suite throws': 'pass' }),
    checks: {},
  },
  'false skip mark': {
    cases: caseEvents(tests, 'false skip mark', { 'declaring the suite throws': 'pass' }),
    checks: {},
  },
  'all skipped': {
    cases: caseEvents(tests, 'all skipped', { first: 'skip', second: 'skip' }),
    checks: {},
  },
  'token budget': {
    stoppedBy: 'tokenBudget',
    cases: caseEvents(tests, 'token budget', { first: 'pass', second: 'skip' }),
    checks: {},
  },
  'foreign realm': { cases: caseEvents(tests, 'foreign realm', { object: 'pass' }), checks: {} },
  // The runs of the suites with no `reporters` option, which are in eval-results/. The suite with
  // `reporters: []` has none.
  'default reporter': {
    cases: caseEvents(tests, 'default reporter', { first: 'pass' }),
    checks: {},
  },
  'form default reporter': {
    cases: caseEvents(tests, 'form default reporter', { first: 'pass' }),
    checks: {},
  },
  // The test form writes the same events as the definition form, and one more failing case.
  'form outcomes': {
    cases: caseEvents(tests, 'form outcomes', { ...outcomeKinds, 'custom matcher': 'fail' }),
    checks: outcomeChecks,
  },
  'form rows': {
    cases: caseEvents(tests, 'form rows', { 'row right': 'pass', 'row wrong': 'fail' }),
    checks: { 'all cases pass': 'fail' },
  },
  'form checks': {
    labels: { source: 'contract' },
    ...runConfig,
    cases: caseEvents(tests, 'form checks', {
      ran: 'pass',
      'no-account': 'skip',
      'not-ready': 'skip',
    }),
    checks: { 'all cases pass': 'skip: partial: 1 of 2 cases ran', 'ran cases pass': 'pass' },
  },
  'form errors': {
    cases: caseEvents(tests, 'form errors', {
      'another input': 'error',
      'unawaited score': 'error',
      'unawaited run': 'error',
    }),
    checks: {},
  },
  'form late call': {
    cases: caseEvents(tests, 'form late call', { 'unawaited run': 'error' }),
    checks: {},
  },
  // The policy of each block, and the trials that its cases ran before the policy decided them.
  'form policy strict': {
    policy: { trials: 20, verdict: { atLeast: 16 }, earlyStop: true, errorRetries: 0 },
    cases: caseEvents(tests, 'form policy strict', {
      'all right': 'pass',
      'all wrong': 'fail',
      'fifteen right': 'fail',
    }),
    checks: {},
  },
  'form policy majority': {
    policy: { trials: 3, verdict: 'majority', earlyStop: true, errorRetries: 0 },
    cases: caseEvents(tests, 'form policy majority', {
      'all right': 'pass',
      'all wrong': 'fail',
      'fifteen right': 'pass',
    }),
    checks: {},
  },
  // The 3rd trial of a case skips after the 2nd decided its verdict, and the verdict stays.
  'form skip after verdict': {
    policy: { trials: 3, verdict: 'majority', earlyStop: false, errorRetries: 0 },
    cases: caseEvents(tests, 'form skip after verdict', {
      'passes then skips': 'pass',
      'fails then skips': 'fail',
      'skips while open': 'skip',
    }),
    checks: {},
  },
  'form marks': {
    cases: caseEvents(tests, 'form marks', { 'declaring the test throws': 'pass' }),
    checks: {},
  },
};

/** The shared declaration-error fixture; node:test checks this in its native and packed probes. */
const duplicateFixtureTests = {
  'form duplicate > duplicate suite throws': {
    state: 'passed',
    annotations: counts('1/1 trials passed'),
  },
};

export const duplicateFixtureTables = {
  tests: duplicateFixtureTests,
  events: {
    'form duplicate': {
      labels: { model: 'm', prompt: 'p' },
      cases: caseEvents(duplicateFixtureTests, 'form duplicate', {
        'duplicate suite throws': 'pass',
      }),
      checks: {},
    },
  },
};

/**
 * The evals whose suite has no `reporters` option. The adapter writes each of their runs to
 * `eval-results/` in the working directory (the workspace), and no other eval writes there.
 */
export const recordedByDefault = [
  'default reporter',
  'form default reporter',
  'native snapshot isolation',
];

/**
 * The run of the focused test: the run that the `only` command of a harness starts. Its test file
 * has `it.only`, `it.skip` and a test that is neither. The runner runs `focused` and leaves out the
 * others, also `set checks`, as a name filter does (`filteredTests` below). Only `focused` starts
 * the run, so the check over all cases is partial, and the closing hook passes: no case skipped
 * while it ran.
 */
const focusedTests = {
  'form only > focused': { state: 'passed', annotations: counts('1/1 trials passed') },
  'form only > other': { state: 'skipped' },
  'form only > skipped': { state: 'skipped' },
  'form only > set checks': { state: 'skipped' },
};
export const focused = {
  tests: focusedTests,
  suiteErrors: {},
  events: {
    'form only': {
      cases: caseEvents(focusedTests, 'form only', { focused: 'pass' }),
      checks: { 'all cases pass': 'skip: partial: 1 of 3 cases ran' },
    },
  },
};

// The full case count of every set check. The set-check-only run uses it, and so do the name-filter
// runs, through `partialChecks`.
const emptyCheckSizes = {
  concurrency: { 'dataset order': 3 },
  outcomes: { 'core cases pass': 3, 'stable cases pass': 2 },
  'passing checks': { 'all cases pass': 2 },
  'known marks': { 'known only': 2 },
  'partial checks': { 'all cases pass': 2, 'ran cases pass': 1 },
  'reporter errors': { 'all cases pass': 1 },
  'form outcomes': { 'core cases pass': 3, 'stable cases pass': 2 },
  'form rows': { 'all cases pass': 2 },
  'form checks': { 'all cases pass': 2, 'ran cases pass': 1 },
};

/** The checks of `suite` when `ran` of their cases ran: each is partial over its full count. */
const partialChecks = (suite, ran) =>
  Object.fromEntries(
    Object.entries(emptyCheckSizes[suite]).map(([name, size]) => [
      name,
      `skip: partial: ${ran} of ${size} cases ran`,
    ]),
  );

const emptyCheckEvents = Object.fromEntries(
  Object.keys(emptyCheckSizes).map((suite) => [
    suite,
    {
      ...(suite === 'form checks' && { labels: { source: 'contract' }, ...runConfig }),
      cases: {},
      checks: partialChecks(suite, 0),
    },
  ]),
);

const emptyCheckTests = Object.fromEntries(
  Object.entries(emptyCheckEvents).map(([suite, { checks }]) => [
    `${suite} > set checks`,
    {
      state: 'skipped',
      note: Object.entries(checks)
        .map(([name, reason]) => `- ${name}: ${reason.replace('skip: ', 'skip — ')}`)
        .join('; '),
    },
  ]),
);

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
        cases: { 'overlap-first': events.concurrency.cases['overlap-first'] },
        checks: partialChecks('concurrency', 1),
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
        cases: { flaky: events.outcomes.cases.flaky },
        checks: partialChecks('outcomes', 1),
      },
      'form outcomes': {
        cases: { flaky: events['form outcomes'].cases.flaky },
        checks: partialChecks('form outcomes', 1),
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
      ['outcomes', 'form outcomes'].map((suite) => [suite, [`Error: ${CORE_FAIL}`]]),
    ),
    events: Object.fromEntries(
      ['outcomes', 'form outcomes'].map((suite) => [
        suite,
        {
          cases: Object.fromEntries(
            ['passes', 'fails', 'flaky'].map((name) => [name, events[suite].cases[name]]),
          ),
          checks: outcomeChecks,
        },
      ]),
    ),
  },
  // Each set checks test starts the run of its eval, and no case runs: every check is partial.
  {
    pattern: 'set checks',
    tests: {
      ...emptyCheckTests,
      'run options > set checks': partialFailed(0),
    },
    // The token budget suite has no `set checks` test, so no test of it runs, and its hook passes.
    // No case ran in any suite, so none of them fails for the lack of a verdict: the person who
    // chose only `set checks` knows that no case ran.
    suiteErrors: reporterErrors,
    events: {
      ...emptyCheckEvents,
      'run options': {
        labels: { source: 'contract' },
        ...runConfig,
        cases: {},
        checks: { 'all cases pass': 'fail' },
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
 * - `matchers`: the runner supports the opt-in `toPass` matcher.
 * - `legacyTimers`: the runner has the legacy fake timers whose detection limit is tested.
 * - `sharedDuplicateFixture`: include the shared test of a duplicate declaration. node:test tests
 *   the same behavior in the dedicated native runtime and packed consumer probes.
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
    sharedDuplicateFixture: true,
    refusals: [
      'expect.soft',
      'expect.assertions',
      'expect.hasAssertions',
      'snapshot',
      'fake timers',
      'fake timer spy',
    ],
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
    legacyTimers: true,
    sharedDuplicateFixture: true,
    refusals: [
      'expect.assertions',
      'expect.hasAssertions',
      'snapshot',
      'fake timers',
      'fake timer spy',
    ],
  },
};
