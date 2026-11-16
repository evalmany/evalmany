import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as adapter from '../src/adapter.js';
import { type Suite, type SuiteOptions, startRun, type TestReport } from '../src/adapter.js';
import {
  defineEval,
  isInfrastructureError,
  type Reporter,
  rate,
  type Scorer,
  type StartRunOptions,
  tag,
} from '../src/index.js';
import { refusedForFakeTimers } from '../src/trial.js';
import { memoryReporter } from './helpers.js';

let createSuite: typeof adapter.createSuite;
beforeEach(async () => {
  // Each test is a separate declaration scope; a static import would share its suite registry.
  vi.resetModules();
  ({ createSuite } = await import('../src/adapter.js'));
});

// A network error behind the error of the task: the cause makes the trial end in `error`.
const cause = Object.assign(new Error('connection refused'), { code: 'ECONNREFUSED' });
const thrown = new Error('task failed', { cause });

/** Passes when the task returns `right`. */
const right: Scorer<string, string> = {
  name: 'exact',
  version: '1',
  score: ({ output }) => ({
    value: Number(output === 'right'),
    pass: output === 'right',
    reason: `got ${output}`,
  }),
};

/** One case for each outcome that a test can see, and a set check over the cases. */
const outcomes = defineEval({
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
const passing = defineEval({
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

/** A case that passes, one that fails and one that skips, each with checks of its own. */
const checked = defineEval({
  name: 'checked',
  dataset: {
    id: 'checked',
    cases: [
      { id: 'good', input: 'right', tags: ['good'] },
      { id: 'bad', input: 'wrong', tags: ['bad'] },
      { id: 'away', input: 'skip' },
    ],
  },
  task: async (input, ctx) => {
    if (input === 'skip') ctx.skip('away');
    return input;
  },
  scorers: [right],
  checks: [
    rate({ name: 'bad cases pass', where: tag('bad') }).atLeast(1),
    rate({ name: 'good cases pass', where: tag('good') }).atLeast(1),
    rate({ name: 'all cases pass' }).atLeast(1),
  ],
});

/**
 * What a test gave: what the runner does with a test that did not fail (`report`), the error that
 * fails it (`error`: the error of a report with the status `fail`, or what `run` rejected with),
 * and the outcome and the trial counts that the runner shows for a case test (`shown`).
 */
interface Executed {
  report: Exclude<TestReport, { status: 'fail' }> | undefined;
  error: unknown;
  shown?: TestReport['case'];
}

/** Runs the test with this name. */
async function execute(suite: Suite, name: string, signal?: AbortSignal): Promise<Executed> {
  const test = suite.tests.find((candidate) => candidate.name === name);
  if (test === undefined) throw new Error(`no test "${name}"`);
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
async function executeAll(suite: Suite): Promise<Executed> {
  let last: Executed | undefined;
  for (const { name } of suite.tests) last = await execute(suite, name);
  if (last === undefined) throw new Error('the suite has no test');
  return last;
}

/** What the function throws, or undefined. */
function thrownBy(fn: () => void): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  return undefined;
}

/** What the promise rejects with, or undefined. */
function rejectedBy(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => undefined,
    (error: unknown) => error,
  );
}

/** The message of an error that a test threw. */
function messageOf(error: unknown): string {
  return (error as Error).message;
}

/** The line of close() about set checks that cases which skipped while they ran made partial. */
function partialLine(count: string, names: string): string {
  return `set checks are partial: ${count} cases skipped while they ran: ${names}. A set check over part of the cases is not a pass. Make the cases run, or mark them \`skip\` in the dataset.`;
}

describe('@trialkit/core/adapter', () => {
  it('exports the runner-neutral suite and hook helpers', () => {
    expect(Object.keys(adapter).sort()).toEqual([
      'createSuite',
      'createTestSuite',
      'createTrialHooks',
      'startRun',
    ]);
  });
});

describe('createSuite: declaration', () => {
  it('has one test for each case, in dataset order, and `set checks` after them', () => {
    const suite = createSuite(outcomes);
    expect(suite.name).toBe('report');
    expect(suite.tests.map(({ name }) => name)).toEqual([
      ...outcomes.dataset.cases.map(({ id }) => id),
      'set checks',
    ]);
  });

  it.each([undefined, []])('has no `set checks` test when checks is %j', (checks) => {
    const { checks: _, ...withoutChecks } = outcomes;
    const definition = checks === undefined ? withoutChecks : { ...outcomes, checks };
    expect(createSuite(definition).tests.map(({ name }) => name)).not.toContain('set checks');
  });

  it('names the suite with the name option, and with the eval name when the option is missing', () => {
    expect(createSuite(outcomes, { name: 'report [model a]', labels: { model: 'a' } }).name).toBe(
      'report [model a]',
    );
    expect(createSuite(outcomes, { name: undefined } as unknown as SuiteOptions).name).toBe(
      'report',
    );
  });

  it('does nothing else: the run starts when the first test runs', () => {
    const reporter = memoryReporter();
    createSuite(outcomes, { reporters: [reporter] });
    expect(reporter.events).toEqual([]);
  });

  it('accepts every option that an adapter takes', () => {
    expect(() =>
      createSuite(outcomes, {
        name: 'report [model a]',
        reporters: [],
        trialTimeoutMs: 30_000,
        labels: { model: 'a' },
        config: { model: 'a', effort: 'low' },
        partialChecks: 'fail',
        tokenBudget: 1000,
        filter: () => true,
      }),
    ).not.toThrow();
  });

  it.each([
    ['an empty string', '', '""'],
    ['a number', 5, '5'],
  ])('rejects a suite name that is %s, and names the option and the value', (_, name, shown) => {
    expect(
      thrownBy(() => createSuite(outcomes, { name } as unknown as SuiteOptions)),
    ).toMatchObject({
      name: 'TypeError',
      message: `name must be a non-empty string, got ${shown}`,
    });
  });

  it('uses the eval name when the suite name is null', () => {
    expect(createSuite(outcomes, { name: null } as unknown as SuiteOptions).name).toBe('report');
  });

  it('checks the name of the eval too, also when the name option replaces it', () => {
    // `startRun` would refuse the eval name, so the suite is refused when it is declared.
    const unnamed = { ...outcomes, name: '' };
    for (const options of [undefined, { name: 'named' }]) {
      expect(thrownBy(() => createSuite(unnamed, options))).toMatchObject({
        name: 'TypeError',
        message: 'name must be a non-empty string, got ""',
      });
    }
  });

  it.each([
    { trialTimeoutMs: 0 },
    { trialTimeoutMs: 1.5 },
    { trialTimeoutMs: 2 ** 31 },
    { trialTimeoutMs: Number.POSITIVE_INFINITY },
    { tokenBudget: 0 },
    { tokenBudget: Number.NaN },
    { partialChecks: 'maybe' },
  ])('throws what startRun throws for %j, but when the suite is declared', async (options) => {
    const expected = await rejectedBy(startRun(outcomes, options as StartRunOptions));
    expect(expected).toBeInstanceOf(RangeError);
    expect(thrownBy(() => createSuite(outcomes, options as SuiteOptions))).toMatchObject({
      name: 'RangeError',
      message: messageOf(expected),
    });
  });

  /** Cases that an eval with this dataset can name its tests after. */
  const withCases = (cases: unknown[]) => ({ ...outcomes, dataset: { id: 'd', cases } });
  const duplicate = withCases([
    { id: 'a', input: 'x' },
    { id: 'a', input: 'y' },
  ]);

  it.each([
    ['no scorer', { ...outcomes, scorers: [] }, {}, 'eval "report" needs at least one scorer'],
    [
      'a scorer without a version',
      { ...outcomes, scorers: [{ ...right, version: '' }] },
      {},
      'scorers[0].version must be a non-empty string, got ""',
    ],
    [
      'two scorers with one name',
      { ...outcomes, scorers: [right, right] },
      {},
      'two scorers are named "exact"; give each a name',
    ],
    [
      'a set check without a name',
      { ...outcomes, checks: [{ ...rate({ name: '' }).atLeast(1) }] },
      {},
      'checks[0].name must be a non-empty string, got ""',
    ],
    [
      'a dataset with no case',
      { ...outcomes, dataset: { id: 'empty', cases: [] } },
      {},
      'dataset "empty" has no cases',
    ],
    [
      'a dataset id that is empty',
      { ...outcomes, dataset: { id: '', cases: [{ id: 'a', input: 'x' }] } },
      {},
      'dataset.id must be a non-empty string, got ""',
    ],
    [
      'an empty case id',
      withCases([{ id: '', input: 'x' }]),
      {},
      'dataset.cases[0].id must be a non-empty string, got ""',
    ],
    [
      'a case id that is not a string',
      withCases([{ id: 5, input: 'x' }]),
      {},
      'dataset.cases[0].id must be a non-empty string, got 5',
    ],
    ['two cases with one id', duplicate, {}, 'dataset "d" has two cases with id "a"'],
    [
      'tags that are not an array',
      withCases([{ id: 'a', input: 'x', tags: 'x' }]),
      {},
      'dataset.cases[0].tags must be an array of strings, got "x"',
    ],
    [
      'an input that is not JSON',
      withCases([
        { id: 'a', input: 'x' },
        { id: 'b', input: 'y' },
        { id: 'c', input: '\ud83d' },
      ]),
      {},
      'dataset.cases[2].input must be a JSON value: a string has a lone surrogate',
    ],
    [
      'a policy that is out of range',
      { ...outcomes, trials: 0, verdict: 'all' },
      {},
      'trials must be an integer >= 1, got 0',
    ],
    [
      'labels that are not strings',
      outcomes,
      { labels: { a: 1 } },
      'labels.a must be a string, got 1',
    ],
  ])(
    'throws what startRun throws for %s, but when the suite is declared',
    async (_, definition, options, message) => {
      const expected = await rejectedBy(
        startRun(definition as typeof outcomes, options as StartRunOptions),
      );
      expect(messageOf(expected)).toBe(message);
      const refused = thrownBy(() =>
        createSuite(definition as typeof outcomes, options as SuiteOptions),
      );
      expect(refused).toMatchObject({ name: (expected as Error).name, message });
    },
  );

  it('throws for a case named like the checks test when the eval has set checks, and says why', () => {
    // The runner would give two tests one name, and the second one would run out of order.
    const definition = withCases([{ id: 'set checks', input: 'x' }]);
    expect(thrownBy(() => createSuite(definition as typeof outcomes))).toMatchObject({
      name: 'TypeError',
      message:
        'dataset "d" has a case with id "set checks", the name of the test for the set checks; rename the case',
    });
  });

  it('names the dataset by the eval name in that error when the dataset has no id', () => {
    const definition = { ...outcomes, dataset: { cases: [{ id: 'set checks', input: 'x' }] } };
    expect(thrownBy(() => createSuite(definition as typeof outcomes))).toMatchObject({
      name: 'TypeError',
      message:
        'dataset "report" has a case with id "set checks", the name of the test for the set checks; rename the case',
    });
  });

  it('allows a case named "set checks" when the eval has no set checks', () => {
    const { checks: _, ...noChecks } = outcomes;
    const definition = {
      ...noChecks,
      dataset: { id: 'd', cases: [{ id: 'set checks', input: 'x' }] },
    };
    expect(createSuite(definition).tests.map((t) => t.name)).toEqual(['set checks']);
  });

  it('takes no signal: the test runner owns it, and the adapter passes the one of the test', () => {
    const signal = new AbortController().signal;
    // tsc checks this too: `signal` is not an option of a suite.
    // @ts-expect-error `signal` is not in `SuiteOptions`.
    const refused = thrownBy(() => createSuite(outcomes, { signal }));
    expect(refused).toBeInstanceOf(TypeError);
    expect(messageOf(refused)).toBe(
      `evalSuite: "signal" is not an option; the adapter gives each case the abort signal of the runner's test`,
    );
  });

  it('infers the types from the definition', () => {
    // `input` is a string here only if `defineEval` and `createSuite` infer it: no type arguments.
    const suite = createSuite(
      defineEval({
        name: 'inferred',
        dataset: { id: 'inferred', cases: [{ id: 'a', input: 'abc', expected: 3 }] },
        task: async (input) => input.length,
        scorers: [
          {
            name: 'length',
            version: '1',
            score: ({ output, evalCase }) => ({
              value: Number(output === evalCase.expected),
              pass: output === evalCase.expected,
            }),
          },
        ],
      }),
      { labels: { source: 'test' } },
    );
    expect(suite.tests.map(({ name }) => name)).toEqual(['a']);
  });
});

describe('createSuite: what a case test does', () => {
  it('passes a case that passed, and shows its outcome and trial counts', async () => {
    expect(await execute(createSuite(outcomes), 'passes')).toEqual({
      report: { status: 'pass' },
      error: undefined,
      shown: { outcome: 'pass', trials: '1/1 trials passed' },
    });
  });

  it('fails a case that failed: the counts and the verdict, then each failing score of each trial', async () => {
    const { error, shown } = await execute(createSuite(outcomes), 'fails');
    expect(error).toBeInstanceOf(Error);
    expect(isInfrastructureError(error)).toBe(false);
    expect(messageOf(error)).toBe(
      '0/1 trials passed, needs 1; exact: got wrong\n  trial 1: exact: got wrong',
    );
    expect(shown).toEqual({ outcome: 'fail', trials: '0/1 trials passed' });
  });

  it('points a failed case and failed set checks at the call that declared the suite', async () => {
    // A failing score has no frame in the user's code, so the error gets the frames of this call.
    function evalSuite() {
      return createSuite(checked, {}, evalSuite);
    }
    const suite = evalSuite();
    const { error } = await execute(suite, 'bad');
    const { error: checksError } = await executeAll(suite);
    for (const failed of [error, checksError]) {
      const { stack = '' } = failed as Error;
      const header = `Error: ${messageOf(failed)}\n`;
      expect(stack.startsWith(header)).toBe(true);
      expect(stack.slice(header.length).split('\n')[0]).toMatch(/^\s+at .*adapter\.test\.ts/);
      expect(stack).not.toContain('evalSuite (');
    }
  });

  it('describes a score that has no reason, and the error of a trial, in a failed case', async () => {
    const flaky = defineEval({
      name: 'flaky',
      dataset: { id: 'flaky', cases: [{ id: 'case', input: 'x' }] },
      // The first trial errors and is retried. The second fails, and `all` cannot pass any more.
      trials: 2,
      verdict: 'all',
      errorRetries: 1,
      task: async (input, ctx) => {
        if (ctx.trial === 1) throw Object.assign(new Error('bad gateway'), { status: 502 });
        return input;
      },
      scorers: [{ name: 'length', version: '1', score: () => ({ value: 0.25, pass: false }) }],
    });
    const { error } = await execute(createSuite(flaky), 'case');
    expect(messageOf(error).split('\n')).toEqual([
      '0/1 trials passed, 1 error, needs 2; length: value 0.25',
      '  trial 1: Error: bad gateway',
      '  trial 2: length: value 0.25',
    ]);
  });

  it('fails a case whose task threw an error that is not about infrastructure, and points at the throw', async () => {
    const parse = new SyntaxError('Unexpected token \'`\', "```json" is not valid JSON', {
      cause: new Error('the reply was fenced'),
    });
    const definition = defineEval({
      name: 'parse',
      dataset: { id: 'parse', cases: [{ id: 'case', input: 'x' }] },
      task: async () => {
        throw parse;
      },
      scorers: [right],
    });
    const { error, shown } = await execute(createSuite(definition), 'case');
    expect(error).toBeInstanceOf(Error);
    expect(isInfrastructureError(error)).toBe(false);
    const detail = 'SyntaxError: Unexpected token \'`\', "```json" is not valid JSON';
    expect(messageOf(error).split('\n')).toEqual([
      `0/1 trials passed, needs 1; ${detail}`,
      `  trial 1: ${detail}`,
    ]);
    // The frames of the throw in the task, not of the call that declared the suite.
    const frames = (parse.stack ?? '').split('\n').slice(1).join('\n');
    expect((error as Error).stack).toBe(`Error: ${messageOf(error)}\n${frames}`);
    expect((error as Error).cause).toMatchObject({ message: 'the reply was fenced' });
    expect(shown).toEqual({ outcome: 'fail', trials: '0/1 trials passed' });
  });

  it('errors a case that errored: one line, then the frames of the task, and its cause as the cause', async () => {
    const { error, shown } = await execute(createSuite(outcomes), 'errors');
    expect(isInfrastructureError(error)).toBe(true);
    const message = '0/0 trials passed, 1 error, needs 1; Error: task failed';
    expect(messageOf(error)).toBe(message);
    // The first line of the task's stack is not there again: its frames follow the message.
    const frames = (thrown.stack ?? '').split('\n').slice(1).join('\n');
    expect((error as Error).stack).toBe(`InfrastructureError: ${message}\n${frames}`);
    expect((error as Error).cause).toMatchObject({
      message: 'connection refused',
      stack: cause.stack,
    });
    expect(shown).toEqual({ outcome: 'error', trials: '0/0 trials passed, 1 error' });
  });

  it('gives an error with no stack the frames of the call that declared the suite', async () => {
    const definition = defineEval({
      name: 'no stack',
      dataset: { id: 'no stack', cases: [{ id: 'case', input: 'x' }] },
      task: async () => {
        // A thrown object with an HTTP status has no stack and no cause.
        // biome-ignore lint/style/useThrowOnlyError: the test is about a thrown object that is not an Error
        throw { message: 'out of credit', status: 402 };
      },
      scorers: [right],
    });
    const { error } = await execute(createSuite(definition), 'case');
    expect(isInfrastructureError(error)).toBe(true);
    expect(messageOf(error)).toBe('0/0 trials passed, 1 error, needs 1; Error: out of credit');
    expect((error as Error).stack?.split('\n')[1]).toMatch(/^\s+at .*adapter\.test\.ts/);
    expect((error as Error).cause).toBeUndefined();
  });

  it('fails a case whose task threw a string, with the frames of the call that declared the suite', async () => {
    const definition = defineEval({
      name: 'string',
      dataset: { id: 'string', cases: [{ id: 'case', input: 'x' }] },
      task: async () => {
        // A thrown string has no stack and no cause.
        // biome-ignore lint/style/useThrowOnlyError: the test is about a thrown string
        throw 'no answer';
      },
      scorers: [right],
    });
    const { error } = await execute(createSuite(definition), 'case');
    expect(isInfrastructureError(error)).toBe(false);
    expect(messageOf(error).split('\n')[0]).toBe('0/1 trials passed, needs 1; Error: no answer');
    const { stack = '' } = error as Error;
    const header = `Error: ${messageOf(error)}\n`;
    expect(stack.startsWith(header)).toBe(true);
    expect(stack.slice(header.length).split('\n')[0]).toMatch(/^\s+at .*adapter\.test\.ts/);
  });

  it('gives the error of an errored case no property that a runner prints', async () => {
    // Runners print the own properties of an error (Vitest's `Serialized Error` block): the brand
    // is a symbol that is not enumerable.
    const { error } = await execute(createSuite(outcomes), 'errors');
    expect(Object.keys(error as Error)).toEqual([]);
    expect(Object.getOwnPropertyNames(error as Error).sort()).toEqual(
      ['cause', 'message', 'name', 'stack'].sort(),
    );
  });

  it('skips a case that did not run, with the reason', async () => {
    const suite = createSuite(outcomes);
    expect((await execute(suite, 'not-ready')).report).toEqual({
      status: 'skip',
      message: 'not ready',
    });
    expect((await execute(suite, 'no-account')).report).toEqual({
      status: 'skip',
      message: 'no account',
    });
  });

  it('skips an xfail case, and passes an xpass case with a warning', async () => {
    const suite = createSuite(outcomes);
    expect((await execute(suite, 'known-bug')).report).toEqual({
      status: 'skip',
      message: 'xfail: bug 7',
    });
    expect((await execute(suite, 'fixed-bug')).report).toEqual({
      status: 'pass',
      warning: 'marked xfail (bug 8) but passed; remove the mark',
    });
  });

  it('applies the options to the run: a filter skips the cases that it drops', async () => {
    const suite = createSuite(outcomes, { filter: ({ id }) => id !== 'passes' });
    expect((await execute(suite, 'passes')).report).toEqual({
      status: 'skip',
      message: 'filtered out',
    });
  });
});

describe('createSuite: the set checks test', () => {
  it('throws when a check failed, and lists every check', async () => {
    const { error } = await executeAll(createSuite(checked));
    expect(messageOf(error).split('\n')).toEqual([
      '1 of 3 set checks failed',
      expect.stringMatching(/^✗ bad cases pass: fail — /),
      expect.stringMatching(/^✓ good cases pass: pass — /),
      '- all cases pass: skip — partial: 2 of 3 cases ran',
    ]);
  });

  it('throws when a check errored', async () => {
    const broken = rate({
      name: 'broken',
      where: () => {
        throw new Error('no such tag');
      },
    }).atLeast(1);
    const { error } = await executeAll(createSuite({ ...passing, checks: [broken] }));
    expect(messageOf(error)).toMatch(/^1 of 1 set checks failed\n! broken: error — .*no such tag/);
  });

  it('passes when every check passed', async () => {
    expect((await executeAll(createSuite(passing))).report).toEqual({ status: 'pass' });
  });

  it('skips when every check skipped, for example when no case ran', async () => {
    const { report } = await execute(createSuite(outcomes), 'set checks');
    expect(report).toEqual({
      status: 'skip',
      // Six cases are covered: the case with a `skip` mark in the dataset never is.
      message: '- all pass: skip — partial: 0 of 6 cases ran',
    });
  });

  it('passes with a warning that lists the checks that skipped, when only some skipped', async () => {
    const ran = rate({ name: 'ran', where: ({ id }) => id === 'passes' }).atLeast(1);
    const suite = createSuite({ ...outcomes, checks: [ran, rate({ name: 'all' }).atLeast(1)] });
    await execute(suite, 'passes');
    const { report } = await execute(suite, 'set checks');
    expect(report).toEqual({
      status: 'pass',
      warning: '- all: skip — partial: 1 of 6 cases ran',
    });
  });

  it('fails a partial check with the option partialChecks: fail', async () => {
    const suite = createSuite(outcomes, { partialChecks: 'fail' });
    const { error } = await execute(suite, 'set checks');
    expect(messageOf(error)).toMatch(
      /^1 of 1 set checks failed\n✗ all pass: fail — partial: 0 of 6/,
    );
  });
});

describe('createSuite: order and retries', () => {
  it('fails a case that runs after set checks, and says why', async () => {
    const suite = createSuite(outcomes);
    await execute(suite, 'set checks');
    const { error } = await execute(suite, 'passes');
    expect(messageOf(error)).toBe(
      'report > passes ran after "set checks", which ends the run. The tests of an eval must run in order: do not randomize or reorder them.',
    );
  });

  it('runs a case once: a retry of its test gets the first result, also after set checks', async () => {
    let calls = 0;
    const suite = createSuite({
      ...outcomes,
      task: async (input, ctx) => {
        calls += 1;
        if (input === 'skip') ctx.skip('no account');
        return input;
      },
    });
    const first = await execute(suite, 'fails');
    await execute(suite, 'set checks');
    const retried = await execute(suite, 'fails');
    expect(calls).toBe(1);
    expect(retried.error).toBe(first.error);
  });

  it('runs the set checks once: a retry of their test gets the first result', async () => {
    const suite = createSuite(outcomes);
    const first = await execute(suite, 'set checks');
    expect(await execute(suite, 'set checks')).toEqual(first);
  });
});

describe('createSuite: the abort signal of a test', () => {
  it('stops the case with its test: the task sees the abort, and the case ends in error', async () => {
    const running = Promise.withResolvers<void>();
    let taskSignal: AbortSignal | undefined;
    const suite = createSuite(
      defineEval({
        name: 'hanging',
        dataset: { id: 'hanging', cases: [{ id: 'hangs', input: 'x' }] },
        task: async (_input, ctx) => {
          taskSignal = ctx.signal;
          running.resolve();
          // It never answers: only the signal ends the trial.
          return new Promise<string>(() => {});
        },
        scorers: [right],
      }),
    );
    const controller = new AbortController();
    const execution = execute(suite, 'hangs', controller.signal);
    await running.promise;
    expect(taskSignal?.aborted).toBe(false);
    controller.abort();
    const { error } = await execution;
    expect(taskSignal?.aborted).toBe(true);
    expect(isInfrastructureError(error)).toBe(true);
    // The name comes from the platform's AbortError, so match a prefix of the reason.
    expect(messageOf(error)).toMatch(/^0\/0 trials passed, 1 error, needs 1; AbortError/);
  });

  it('skips the case, without running the task, when the signal is aborted before it starts', async () => {
    const { report } = await execute(createSuite(outcomes), 'passes', AbortSignal.abort());
    expect(report).toEqual({ status: 'skip', message: 'case aborted' });
  });

  it('is not the signal of the run: a case that its test aborted does not stop the run', async () => {
    const suite = createSuite(passing);
    await execute(suite, 'first', AbortSignal.abort());
    expect((await execute(suite, 'second')).report).toEqual({ status: 'pass' });
    // The run did not stop early, but the set check is partial: the aborted case skipped.
    await expect(suite.close()).rejects.toMatchObject({
      message: partialLine('1 of 2', '"first" (case aborted)'),
    });
  });

  it('fails the test with the abort as its reason when the test aborts between two trials', async () => {
    const controller = new AbortController();
    const suite = createSuite(
      defineEval({
        name: 'between trials',
        dataset: { id: 'between trials', cases: [{ id: 'trials', input: 'right' }] },
        trials: 3,
        task: async (input, ctx) => {
          // The signal of a trial aborts when the trial ends: the test aborts after its first trial.
          ctx.signal.addEventListener('abort', () => controller.abort(), { once: true });
          return input;
        },
        scorers: [right],
      }),
    );
    const { error, shown } = await execute(suite, 'trials', controller.signal);
    expect(isInfrastructureError(error)).toBe(true);
    expect(messageOf(error)).toBe('1/1 trials passed, needs 3; case aborted before the verdict');
    expect(shown).toEqual({ outcome: 'error', trials: '1/1 trials passed' });
  });

  it('adds the error and the cause of the trial that the abort of the test followed', async () => {
    const controller = new AbortController();
    const suite = createSuite(
      defineEval({
        name: 'error then abort',
        dataset: { id: 'error then abort', cases: [{ id: 'trials', input: 'right' }] },
        trials: 3,
        errorRetries: 1,
        task: async (_input, ctx) => {
          ctx.signal.addEventListener('abort', () => controller.abort(), { once: true });
          throw thrown;
        },
        scorers: [right],
      }),
    );
    const { error } = await execute(suite, 'trials', controller.signal);
    expect(isInfrastructureError(error)).toBe(true);
    expect(messageOf(error)).toBe(
      '0/0 trials passed, 1 error, needs 3; case aborted before the verdict; last error: Error: task failed',
    );
    expect(messageOf((error as Error).cause)).toBe('connection refused');
  });

  it('shows nothing of an error that a later trial superseded: no message, no cause', async () => {
    const controller = new AbortController();
    let calls = 0;
    const suite = createSuite(
      defineEval({
        name: 'superseded',
        dataset: { id: 'superseded', cases: [{ id: 'trials', input: 'right' }] },
        trials: 3,
        errorRetries: 1,
        task: async (input, ctx) => {
          // Trial 1 fails as a call to a server that is down does. Trial 2 passes, and the test
          // aborts when it ends.
          if (++calls === 1) throw thrown;
          ctx.signal.addEventListener('abort', () => controller.abort(), { once: true });
          return input;
        },
        scorers: [right],
      }),
    );
    const { error } = await execute(suite, 'trials', controller.signal);
    expect(isInfrastructureError(error)).toBe(true);
    expect(messageOf(error)).toBe(
      '1/1 trials passed, 1 error, needs 3; case aborted before the verdict',
    );
    expect((error as Error).cause).toBeUndefined();
  });

  it('takes no cause from a trial that failed: only the error of a trial that erred', async () => {
    const controller = new AbortController();
    const suite = createSuite(
      defineEval({
        name: 'failed then abort',
        dataset: { id: 'failed then abort', cases: [{ id: 'trials', input: 'right' }] },
        trials: 3,
        verdict: 'majority',
        task: async (_input, ctx) => {
          ctx.signal.addEventListener('abort', () => controller.abort(), { once: true });
          // A parser of the reply throws: the trial fails, with this error and its cause.
          throw new TypeError('bad json', { cause: new Error('inner') });
        },
        scorers: [right],
      }),
    );
    const { error } = await execute(suite, 'trials', controller.signal);
    expect(isInfrastructureError(error)).toBe(true);
    expect(messageOf(error)).toBe('0/1 trials passed, needs 2; case aborted before the verdict');
    expect((error as Error).cause).toBeUndefined();
  });
});

describe('createSuite: starting and closing the run', () => {
  it('starts the run with the first test that runs, and close() ends it', async () => {
    const reporter = memoryReporter();
    const suite = createSuite(passing, { reporters: [reporter] });
    expect(reporter.events).toEqual([]);
    await execute(suite, 'first');
    expect(reporter.events[0]?.type).toBe('RunStarted');
    expect(reporter.events.at(-1)?.type).not.toBe('RunCompleted');
    await suite.close();
    expect(reporter.events.at(-1)?.type).toBe('RunCompleted');
  });

  it('closes the reporters once, also when the eval has no set checks', async () => {
    let closed = 0;
    const reporter: Reporter = {
      onEvent: () => {},
      close: () => {
        closed += 1;
      },
    };
    const { checks: _, ...withoutChecks } = passing;
    const suite = createSuite(withoutChecks, { reporters: [reporter] });
    await executeAll(suite);
    await suite.close();
    expect(closed).toBe(1);
  });

  it('does nothing when no test ran', async () => {
    const reporter = memoryReporter();
    await expect(createSuite(passing, { reporters: [reporter] }).close()).resolves.toBeUndefined();
    expect(reporter.events).toEqual([]);
  });

  it('fails close(), and not a test, when a reporter failed', async () => {
    const failing: Reporter = {
      onEvent: ({ type }) => {
        if (type === 'RunStarted') throw new Error('disk full');
      },
    };
    const suite = createSuite(passing, { reporters: [failing] });
    expect((await executeAll(suite)).error).toBeUndefined();
    await expect(suite.close()).rejects.toThrow('reporter error: Error: disk full');
  });

  it('fails every test with the error of startRun, and close() passes, when the definition changed after the declaration', async () => {
    // `createSuite` checked the definition, so only a change after that can make `startRun` throw.
    const scorers = [right];
    const suite = createSuite({ ...outcomes, scorers });
    scorers.length = 0;
    const message = 'eval "report" needs at least one scorer';
    expect(messageOf((await execute(suite, 'passes')).error)).toBe(message);
    expect(messageOf((await execute(suite, 'set checks')).error)).toBe(message);
    await expect(suite.close()).resolves.toBeUndefined();
  });
});

describe('createSuite: a run that stopped early', () => {
  /** Each trial uses 10 tokens. */
  const spending = defineEval({
    name: 'spending',
    dataset: {
      id: 'spending',
      cases: [
        { id: 'first', input: 'right' },
        { id: 'second', input: 'right' },
      ],
    },
    task: async (input, ctx) => {
      ctx.addUsage({ inputTokens: 10 });
      return input;
    },
    scorers: [right],
  });

  it('fails close() when the token budget kept a case from starting, and names the cause', async () => {
    const suite = createSuite(spending, { tokenBudget: 10 });
    expect((await execute(suite, 'first')).report).toEqual({ status: 'pass' });
    // The skipped test does not fail: the suite fails in close().
    expect((await execute(suite, 'second')).report).toEqual({
      status: 'skip',
      message: 'token budget of 10 reached',
    });
    await expect(suite.close()).rejects.toThrow(
      'run stopped early by tokenBudget: not every case ran to a verdict',
    );
  });

  it('does not fail close() when the last trial used the budget up and every case has its verdict', async () => {
    const suite = createSuite(spending, { tokenBudget: 20 });
    await executeAll(suite);
    await expect(suite.close()).resolves.toBeUndefined();
  });

  it('lists the reporter errors and the early stop together', async () => {
    const failing: Reporter = {
      onEvent: ({ type }) => {
        if (type === 'RunStarted') throw new Error('disk full');
      },
    };
    const suite = createSuite(spending, { tokenBudget: 10, reporters: [failing] });
    await executeAll(suite);
    await expect(suite.close()).rejects.toThrow(
      'reporter error: Error: disk full\nrun stopped early by tokenBudget',
    );
  });

  it('fails the test of a case whose filter threw, and close() names the error as the cause', async () => {
    const filter = ({ id }: { id: string }) => {
      if (id === 'second') throw new Error('bad filter');
      return true;
    };
    const suite = createSuite(spending, { filter });
    expect((await execute(suite, 'first')).report).toEqual({ status: 'pass' });
    expect((await execute(suite, 'second')).error).toMatchObject({ message: 'bad filter' });
    await expect(suite.close()).rejects.toThrow(
      'run stopped early by error: not every case ran to a verdict',
    );
  });
});

describe('createSuite: a run in which no case ran to a verdict', () => {
  // A skipped test does not fail, so a suite in which every case skipped passes unless `close()`
  // says that nothing ran. The cases skip themselves, as a task does without an account.
  const skipping = defineEval({
    name: 'skipping',
    dataset: {
      id: 'skipping',
      cases: [
        { id: 'first', input: 'x' },
        { id: 'second', input: 'y' },
      ],
    },
    task: async (_input, ctx): Promise<string> => ctx.skip('no account'),
    scorers: [right],
    checks: [rate({ name: 'all pass' }).atLeast(1)],
  });
  const failure = 'no case ran to a verdict';

  it('fails close() when every case skipped, and no test failed', async () => {
    const suite = createSuite(skipping);
    const last = await executeAll(suite);
    for (const name of ['first', 'second']) {
      expect((await execute(suite, name)).report).toEqual({
        status: 'skip',
        message: 'no account',
      });
    }
    expect(last.error).toBeUndefined();
    await expect(suite.close()).rejects.toMatchObject({
      message: `${failure}\n${partialLine('2 of 2', '"first" (no account), "second" (no account)')}`,
    });
  });

  it('fails close() when a filter dropped every case', async () => {
    const suite = createSuite(passing, { filter: () => false });
    await executeAll(suite);
    await expect(suite.close()).rejects.toMatchObject({
      message: `${failure}\n${partialLine('2 of 2', '"first" (filtered out), "second" (filtered out)')}`,
    });
  });

  it('does not fail close() when a name filter ran the set checks only: no case ran', async () => {
    // The test of the set checks skips, and the person who chose it knows that no case ran.
    const suite = createSuite(passing);
    expect((await execute(suite, 'set checks')).report).toMatchObject({ status: 'skip' });
    await expect(suite.close()).resolves.toBeUndefined();
  });

  it('fails close() when only cases that the dataset skips ran', async () => {
    const suite = createSuite(outcomes);
    await execute(suite, 'not-ready');
    await expect(suite.close()).rejects.toMatchObject({ message: failure });
  });

  it.each([
    ['a case that passed', 'passes'],
    ['a case that failed', 'fails'],
    ['a case that is known to fail (xfail)', 'known-bug'],
    ['a case that is known to fail and passed (xpass)', 'fixed-bug'],
  ])('does not fail close() when %s ran', async (_, caseId) => {
    // The failed case fails its own test: close() has nothing to add.
    const suite = createSuite(outcomes);
    await execute(suite, caseId);
    await expect(suite.close()).resolves.toBeUndefined();
  });

  it('does not add the line when the only case ended in error: its test failed', async () => {
    const suite = createSuite(outcomes);
    expect(isInfrastructureError((await execute(suite, 'errors')).error)).toBe(true);
    await expect(suite.close()).resolves.toBeUndefined();
  });

  it('names the reporter errors first, then the missing verdict', async () => {
    const failing: Reporter = {
      onEvent: ({ type }) => {
        if (type === 'RunStarted') throw new Error('disk full');
      },
    };
    const suite = createSuite(skipping, { reporters: [failing] });
    await executeAll(suite);
    await expect(suite.close()).rejects.toMatchObject({
      message: `reporter error: Error: disk full\n${failure}\n${partialLine('2 of 2', '"first" (no account), "second" (no account)')}`,
    });
  });

  it('fails close() when the runner aborted every case', async () => {
    const suite = createSuite(passing);
    await execute(suite, 'first', AbortSignal.abort());
    await execute(suite, 'second', AbortSignal.abort());
    await expect(suite.close()).rejects.toMatchObject({
      message: `${failure}\n${partialLine('2 of 2', '"first" (case aborted), "second" (case aborted)')}`,
    });
  });

  it('names the early stop and the partial checks, not the missing verdict, when the run stopped early', async () => {
    // The run is not `ok`, and the line about the early stop says that cases did not run.
    const spendingSkip = defineEval({
      ...skipping,
      task: async (_input, ctx): Promise<string> => {
        ctx.addUsage({ inputTokens: 10 });
        return ctx.skip('no account');
      },
    });
    const suite = createSuite(spendingSkip, { tokenBudget: 10 });
    await executeAll(suite);
    await expect(suite.close()).rejects.toMatchObject({
      message: `run stopped early by tokenBudget: not every case ran to a verdict\n${partialLine('2 of 2', '"first" (no account), "second" (token budget of 10 reached)')}`,
    });
  });
});

describe('createSuite: a token budget that counted nothing', () => {
  it('fails close() when the trials reported no token: the budget could stop nothing', async () => {
    const suite = createSuite(passing, { tokenBudget: 1000 });
    expect((await executeAll(suite)).error).toBeUndefined();
    await expect(suite.close()).rejects.toMatchObject({
      message: 'tokenBudget set but the task reported no usage: call ctx.addUsage',
    });
  });

  it('does not fail close() when the trials reported tokens', async () => {
    const counting = defineEval({
      ...passing,
      task: async (input: string, ctx) => {
        ctx.addUsage({ inputTokens: 1 });
        return input;
      },
    });
    const suite = createSuite(counting, { tokenBudget: 1000 });
    await executeAll(suite);
    await expect(suite.close()).resolves.toBeUndefined();
  });
});

describe('createSuite: mistakes in the use of trialkit', () => {
  it('fails the test of a case whose scorer returned a bad result with a TypeError, not an InfrastructureError', async () => {
    const bad: Scorer<string, string> = {
      name: 'bad',
      version: '1',
      score: () => ({ value: 2, pass: true }),
    };
    const { error } = await execute(createSuite({ ...passing, scorers: [bad] }), 'first');
    expect(error).toBeInstanceOf(TypeError);
    expect(isInfrastructureError(error)).toBe(false);
    expect(messageOf(error)).toBe(
      '0/0 trials passed, 1 error, needs 1; TypeError: scorer "bad" returned value 2; it must be from 0 to 1',
    );
  });

  it('fails the test of a case whose task threw with an InfrastructureError', async () => {
    expect(isInfrastructureError((await execute(createSuite(outcomes), 'errors')).error)).toBe(
      true,
    );
  });

  it('allows a call-through setTimeout spy because the timer remains real', async () => {
    const suite = createSuite(passing);
    const spy = vi.spyOn(globalThis, 'setTimeout');
    let executed: Executed;
    try {
      executed = await execute(suite, 'first');
    } finally {
      spy.mockRestore();
    }
    expect(executed.error).toBeUndefined();
    expect(executed.report?.status).toBe('pass');
    await suite.close();
  });

  it('refuses fake setTimeout wrapped by a Vitest spy', () => {
    vi.useFakeTimers();
    const spy = vi.spyOn(globalThis, 'setTimeout');
    try {
      expect(refusedForFakeTimers(1)?.stopped.outcome).toBe('error');
    } finally {
      spy.mockRestore();
      vi.useRealTimers();
    }
  });

  it('refuses a spy-like wrapper when another method exposes the fake timeout clock', () => {
    vi.useFakeTimers();
    const fake = globalThis.setTimeout;
    const spy = vi.fn((...args: Parameters<typeof setTimeout>) =>
      Reflect.apply(fake, globalThis, args),
    );
    // The timer mock does not expose Node's unused __promisify__ member.
    globalThis.setTimeout = spy as unknown as typeof setTimeout;
    try {
      expect('clock' in globalThis.setTimeout).toBe(false);
      expect(refusedForFakeTimers(1)?.stopped.outcome).toBe('error');
    } finally {
      globalThis.setTimeout = fake;
      vi.useRealTimers();
    }
  });

  it('allows a mock that directly uses the real timeout even if other methods are fake', () => {
    const real = globalThis.setTimeout;
    vi.useFakeTimers();
    const fake = globalThis.setTimeout;
    globalThis.setTimeout = vi.fn(real) as typeof setTimeout;
    try {
      expect(refusedForFakeTimers(1)).toBeUndefined();
    } finally {
      globalThis.setTimeout = fake;
      vi.useRealTimers();
    }
  });

  it('allows a real setTimeout spy when another clock method is fake', () => {
    vi.useFakeTimers({ toFake: ['clearTimeout'] });
    const spy = vi.spyOn(globalThis, 'setTimeout');
    try {
      expect(refusedForFakeTimers(1)).toBeUndefined();
    } finally {
      spy.mockRestore();
      vi.useRealTimers();
    }
  });

  it('refuses fake timers in its trials: they would stop the time limit of each trial', async () => {
    const suite = createSuite(passing);
    vi.useFakeTimers();
    let executed: Executed;
    try {
      executed = await execute(suite, 'first');
    } finally {
      vi.useRealTimers();
    }
    expect(executed.error).toBeInstanceOf(TypeError);
    expect(messageOf(executed.error)).toBe(
      '0/0 trials passed, 1 error, needs 1; TypeError: fake timers do not work in an eval test: they stop the time limit of each trial (trialTimeoutMs), the only limit of the test; use real timers in the file of the eval (vi.useRealTimers(), jest.useRealTimers())',
    );
  });
});
