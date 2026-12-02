import { createSuiteScopes, type Suite, type SuiteTest, type TestReport } from '../src/adapter.js';
import { defineEval, rate, type Scorer } from '../src/index.js';

// A network error behind the error of the task: the cause makes the trial end in `error`.
export const cause = Object.assign(new Error('connection refused'), { code: 'ECONNREFUSED' });
export const thrown = new Error('task failed', { cause });

/** Passes when the task returns `right`. */
export const right: Scorer<string, string> = {
  name: 'exact',
  version: '1',
  score: ({ output }) => ({
    value: Number(output === 'right'),
    pass: output === 'right',
    reason: `got ${output}`,
  }),
};

/** One case for each outcome that a test can see, and a set check over the cases. */
export const outcomes = defineEval({
  name: 'report',
  dataset: {
    id: 'report',
    cases: [
      { id: 'passes', input: 'right' },
      { id: 'fails', input: 'wrong' },
      { id: 'errors', input: 'throw' },
      { id: 'known-bug', input: 'wrong', xfail: 'bug 7' },
      { id: 'fixed-bug', input: 'right', xfail: 'bug 8' },
      { id: 'not-ready', input: 'right', skip: 'not ready' },
      { id: 'no-account', input: 'skip' },
    ],
  },
  task: async (input, ctx) => {
    if (input === 'throw') throw thrown;
    if (input === 'skip') ctx.skip('no account');
    return input;
  },
  scorers: [right],
  checks: [rate({ name: 'all pass' }).atLeast(1)],
});

/** Two cases that pass, and a set check that passes. */
export const passing = defineEval({
  name: 'passing',
  dataset: {
    id: 'passing',
    cases: [
      { id: 'first', input: 'right' },
      { id: 'second', input: 'right' },
    ],
  },
  task: async (input) => input,
  scorers: [right],
  checks: [rate({ name: 'all pass' }).atLeast(1)],
});

/**
 * What a test gave: what the runner does with a test that did not fail (`report`), the error that
 * fails it (`error`: the error of a report with the status `fail`, or what `run` rejected with),
 * and the outcome and the trial counts that the runner shows for a case test (`shown`).
 */
export interface Executed {
  report: Exclude<TestReport, { status: 'fail' }> | undefined;
  error: unknown;
  shown?: TestReport['case'];
}

const testLists = new WeakMap<Suite, readonly SuiteTest[]>();

/** Enumerates a suite in its own collecting context, for tests that do not share a runner. */
export function isolatedTests(suite: Suite): readonly SuiteTest[] {
  let tests = testLists.get(suite);
  if (tests === undefined) {
    tests = suite.testsFor(createSuiteScopes()(undefined));
    testLists.set(suite, tests);
  }
  return tests;
}

/** Runs the test with this name. */
export async function execute(suite: Suite, name: string, signal?: AbortSignal): Promise<Executed> {
  const test = isolatedTests(suite).find((candidate) => candidate.name === name);
  if (test === undefined) throw new Error(`no test "${name}"`);
  return executeTest(test, signal);
}

function executeTest(test: SuiteTest, signal?: AbortSignal): Promise<Executed> {
  return test.run(signal).then(
    ({ case: shown, ...report }): Executed => {
      const seen = shown === undefined ? {} : { shown };
      if (report.status === 'fail') return { report: undefined, error: report.error, ...seen };
      return { report, error: undefined, ...seen };
    },
    (error: unknown) => ({ report: undefined, error }),
  );
}

/** Runs every test of the suite in order, as a runner does, and returns what the last one gave. */
export async function executeAll(suite: Suite): Promise<Executed> {
  let last: Executed | undefined;
  for (const test of isolatedTests(suite)) last = await executeTest(test);
  if (last === undefined) throw new Error('the suite has no test');
  return last;
}

/** The message of an error that a test threw. */
export function messageOf(error: unknown): string {
  return (error as Error).message;
}

/** The line of close() about set checks that cases which skipped while they ran made partial. */
export function partialLine(count: string, names: string): string {
  return `set checks are partial: ${count} cases skipped while they ran: ${names}. A set check over part of the cases is not a pass. Make the cases run, or mark them \`skip\` in the dataset.`;
}
