import { describe, expect, it } from 'vitest';
import * as adapter from '../src/adapter.js';
import { createSuite, type Suite, type SuiteOptions, type TestReport } from '../src/adapter.js';
import {
  type CaseResult,
  defineEval,
  isInfrastructureError,
  type Reporter,
  rate,
  runEval,
  type Scorer,
  type StartRunOptions,
  startRun,
  tag,
} from '../src/index.js';
import { memoryReporter } from './helpers.js';

const cause = new Error('connection refused');
const thrown = new Error('subject failed', { cause });

/** Passes when the subject returns `right`. */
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
  subject: async (input, ctx) => {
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
  subject: async (input) => input,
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
  subject: async (input, ctx) => {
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

/** The case results of a real run, by case id. */
async function resultsOf(): Promise<Record<string, CaseResult>> {
  const { cases } = await runEval(outcomes);
  return Object.fromEntries(cases.map((result) => [result.caseId, result]));
}

/** What a test gave: its report, or the error that fails it. */
interface Executed {
  report: TestReport | undefined;
  error: unknown;
}

/** Runs the test with this name. */
async function execute(suite: Suite, name: string, signal?: AbortSignal): Promise<Executed> {
  const test = suite.tests.find((candidate) => candidate.name === name);
  if (test === undefined) throw new Error(`no test "${name}"`);
  return test.run(signal).then(
    (report) => ({ report, error: undefined }),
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

/** The message of an error that a test threw. */
function messageOf(error: unknown): string {
  return (error as Error).message;
}

describe('@trialkit/core/adapter', () => {
  it('exports createSuite and nothing else at run time', () => {
    expect(Object.keys(adapter)).toEqual(['createSuite']);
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

  it('has no `set checks` test when the eval has no set checks', () => {
    const { checks: _, ...withoutChecks } = outcomes;
    for (const definition of [withoutChecks, { ...outcomes, checks: [] }]) {
      expect(createSuite(definition).tests.map(({ name }) => name)).not.toContain('set checks');
    }
  });

  it('names the suite with the name option, and with the eval name when the option is missing', () => {
    expect(createSuite(outcomes, { name: 'report [model a]' }).name).toBe('report [model a]');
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
        partialChecks: 'fail',
        tokenBudget: 1000,
        filter: () => true,
      }),
    ).not.toThrow();
  });

  it.each([
    ['an empty string', '', '""'],
    ['a number', 5, '5'],
    ['null', null, 'null'],
  ])('rejects a suite name that is %s, and names the option and the value', (_, name, shown) => {
    expect(
      thrownBy(() => createSuite(outcomes, { name } as unknown as SuiteOptions)),
    ).toMatchObject({
      name: 'TypeError',
      message: `name must be a non-empty string, got ${shown}`,
    });
  });

  it('checks the name of the eval too, unless the name option replaces it', () => {
    const unnamed = { ...outcomes, name: '' };
    expect(thrownBy(() => createSuite(unnamed))).toMatchObject({
      message: 'name must be a non-empty string, got ""',
    });
    expect(createSuite(unnamed, { name: 'named' }).name).toBe('named');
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
    const expected = await startRun(outcomes, options as StartRunOptions).then(
      () => undefined,
      (error: unknown) => error as Error,
    );
    expect(expected).toBeInstanceOf(RangeError);
    expect(thrownBy(() => createSuite(outcomes, options as SuiteOptions))).toMatchObject({
      name: 'RangeError',
      message: expected?.message,
    });
  });

  it('rejects an eval with no case when the suite is declared, with the error of startRun', async () => {
    // A suite with no case has no test, so nothing else could report the problem.
    const empty = { ...outcomes, dataset: { id: 'empty', cases: [] } };
    const expected = await startRun(empty).then(
      () => undefined,
      (error: unknown) => error as Error,
    );
    expect(expected).toBeInstanceOf(TypeError);
    expect(thrownBy(() => createSuite(empty))).toMatchObject({
      name: 'TypeError',
      message: expected?.message,
    });
  });

  it.each([
    ['an empty case id', [{ id: '', input: 'x' }], false, /case id must be a non-empty string/],
    [
      'two cases with one id',
      [
        { id: 'a', input: 'x' },
        { id: 'a', input: 'y' },
      ],
      false,
      /two cases with id "a"/,
    ],
    [
      'a case named like the checks test',
      [{ id: 'set checks', input: 'x' }],
      true,
      /cannot be "set checks"/,
    ],
  ])(
    'rejects %s when the suite is declared: the runner would rename or merge the tests',
    (_, cases, withChecks, message) => {
      const definition = {
        ...outcomes,
        dataset: { id: 'd', cases },
        checks: withChecks ? [rate({ name: 'all' }).atLeast(0)] : undefined,
      };
      expect(thrownBy(() => createSuite(definition as typeof outcomes))).toMatchObject({
        name: 'TypeError',
        message,
      });
    },
  );

  it('allows a case named "set checks" when the eval has no set checks', () => {
    const { checks: _, ...noChecks } = outcomes;
    const definition = {
      ...noChecks,
      dataset: { id: 'd', cases: [{ id: 'set checks', input: 'x' }] },
    };
    expect(createSuite(definition).tests.map((t) => t.name)).toEqual(['set checks']);
  });

  it('takes no signal: the test runner owns it, and the adapter passes the one of the test', () => {
    // tsc checks this: `signal` is not an option of a suite.
    // @ts-expect-error `signal` is not in `SuiteOptions`.
    createSuite(outcomes, { signal: new AbortController().signal });
  });

  it('infers the types from the definition', () => {
    // `input` is a string here only if `defineEval` and `createSuite` infer it: no type arguments.
    const suite = createSuite(
      defineEval({
        name: 'inferred',
        dataset: { id: 'inferred', cases: [{ id: 'a', input: 'abc', expected: 3 }] },
        subject: async (input) => input.length,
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
  it('passes a case that passed', async () => {
    expect(await execute(createSuite(outcomes), 'passes')).toEqual({
      report: { status: 'pass' },
      error: undefined,
    });
  });

  it('fails a case that failed: its reason, then each failing score of each trial', async () => {
    const result = (await resultsOf()).fails as CaseResult;
    const { error } = await execute(createSuite(outcomes), 'fails');
    expect(error).toBeInstanceOf(Error);
    expect(isInfrastructureError(error)).toBe(false);
    expect(messageOf(error)).toBe(`${result.reason}\n  trial 1: exact: got wrong`);
  });

  it('describes a score that has no reason, and the error of a trial, in a failed case', async () => {
    const flaky = defineEval({
      name: 'flaky',
      dataset: { id: 'flaky', cases: [{ id: 'case', input: 'x' }] },
      // The first trial errors and is retried. The second fails, and `all` cannot pass any more.
      policy: { attempts: 2, verdict: 'all', errorRetries: 1 },
      subject: async (input, ctx) => {
        if (ctx.attempt === 1) throw new Error('connection refused');
        return input;
      },
      scorers: [{ name: 'length', version: '1', score: () => ({ value: 0.25, pass: false }) }],
    });
    const { error } = await execute(createSuite(flaky), 'case');
    const lines = messageOf(error).split('\n');
    expect(lines.slice(1)).toEqual([
      '  trial 1: Error: connection refused',
      '  trial 2: length: value 0.25',
    ]);
  });

  it('errors a case that errored: its reason, then the stack and each cause of the subject', async () => {
    const result = (await resultsOf()).errors as CaseResult;
    const { error } = await execute(createSuite(outcomes), 'errors');
    expect(isInfrastructureError(error)).toBe(true);
    expect(messageOf(error)).toBe(
      [result.reason, '', thrown.stack, `Caused by: ${cause.stack}`].join('\n'),
    );
  });

  it('gives only the reason of an error that has no stack and no cause', async () => {
    const definition = defineEval({
      name: 'string error',
      dataset: { id: 'string error', cases: [{ id: 'case', input: 'x' }] },
      subject: async () => {
        // A thrown string has no stack and no cause.
        throw 'out of credit';
      },
      scorers: [right],
    });
    const { error } = await execute(createSuite(definition), 'case');
    const { cases } = await runEval(definition);
    expect(isInfrastructureError(error)).toBe(true);
    expect(messageOf(error)).toBe(cases[0]?.reason);
    expect(messageOf(error)).toContain('out of credit');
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
      'report > passes ran after "set checks", which ends the run. The tests of an eval must run in order: do not randomize them.',
    );
  });

  it('runs a case once: a retry of its test gets the first result, also after set checks', async () => {
    let calls = 0;
    const suite = createSuite({
      ...outcomes,
      subject: async (input, ctx) => {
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
  it('stops the case with its test: the subject sees the abort, and the case ends in error', async () => {
    const running = Promise.withResolvers<void>();
    let subjectSignal: AbortSignal | undefined;
    const suite = createSuite(
      defineEval({
        name: 'hanging',
        dataset: { id: 'hanging', cases: [{ id: 'hangs', input: 'x' }] },
        subject: async (_input, ctx) => {
          subjectSignal = ctx.signal;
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
    expect(subjectSignal?.aborted).toBe(false);
    controller.abort();
    const { error } = await execution;
    expect(subjectSignal?.aborted).toBe(true);
    expect(isInfrastructureError(error)).toBe(true);
    // The name comes from the platform's AbortError, so match a prefix.
    expect(messageOf(error)).toMatch(/^AbortError/);
  });

  it('skips the case, without running the subject, when the signal is aborted before it starts', async () => {
    const { report } = await execute(createSuite(outcomes), 'passes', AbortSignal.abort());
    expect(report).toEqual({ status: 'skip', message: 'case aborted' });
  });

  it('is not the signal of the run: a case that its test aborted does not stop the run', async () => {
    const suite = createSuite(passing);
    await execute(suite, 'first', AbortSignal.abort());
    expect((await execute(suite, 'second')).report).toEqual({ status: 'pass' });
    await expect(suite.close()).resolves.toBeUndefined();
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

  it('fails every test with the error of startRun for an invalid definition, and close() passes', async () => {
    const suite = createSuite({ ...outcomes, scorers: [] });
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
    subject: async (input, ctx) => {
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
