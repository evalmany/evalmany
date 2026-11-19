import { setImmediate as nextMacrotask } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as adapter from '../src/adapter.js';
import type {
  EvalOptions,
  EvalTestBody,
  MatcherContext,
  Suite,
  TestReport,
  TrialHooks,
} from '../src/adapter.js';
import {
  type Dataset,
  infrastructureError,
  isInfrastructureError,
  rate,
  type Scorer,
  type TrialContext,
  type TrialkitEvent,
} from '../src/index.js';
import { memoryReporter, readSpec, thrownBy } from './helpers.js';

let createTestSuite: typeof adapter.createTestSuite;
beforeEach(async () => {
  // Each test is a separate declaration scope; a static import would share its suite registry.
  vi.resetModules();
  ({ createTestSuite } = await import('../src/adapter.js'));
});

// The test form (`describeEval` in the adapters). The shared fixtures (trial-outcomes.json,
// run-attachment.json, input-hash.json, the testForm block of dataset-hash.json) pin what a trial
// records; these tests cover the declaration, the trial loop and the test errors.

/** The app's entry: it labels a ticket, and fails on an empty one. */
async function classify(text: string, ctx: TrialContext): Promise<string> {
  ctx.signal.throwIfAborted();
  if (text === '') throw new Error('empty ticket');
  return text.includes('charged') ? 'billing' : 'bug';
}

/** An assertion error, as a runner's `expect` throws one. */
function assertion(message: string): Error {
  return Object.assign(new Error(message), { name: 'AssertionError' });
}

/** Resolves when the signal aborts. */
function aborted(signal: AbortSignal): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  signal.addEventListener('abort', () => resolve(), { once: true });
  return promise;
}

/** The suite of an eval of `classify`, with these options. */
function suiteOf(
  declare: Parameters<typeof createTestSuite<string, string>>[2],
  options: Partial<EvalOptions<string, string>> = {},
): Suite {
  return createTestSuite('classify', { task: classify, ...options }, declare);
}

/** Runs the test with this name, as a runner does. */
async function execute(
  suite: Suite,
  name: string,
  hooks?: TrialHooks,
  signal?: AbortSignal,
): Promise<TestReport> {
  const test = suite.tests.find((candidate) => candidate.name === name);
  if (test === undefined) throw new Error(`no test "${name}"`);
  return test.run(signal, hooks);
}

/** The error of a report that fails its test. */
function errorOfReport(report: TestReport): Error {
  if (report.status !== 'fail') throw new Error(`the test did not fail: ${JSON.stringify(report)}`);
  return report.error;
}

function eventsOf(events: TrialkitEvent[], type: TrialkitEvent['type']): TrialkitEvent[] {
  return events.filter((event) => event.type === type);
}

describe('createTestSuite: declaration', () => {
  it('has one test for each it, in order, with the test name as the case id, and set checks last', () => {
    const suite = suiteOf(
      (evalIt) => {
        evalIt('double-charge', async ({ run }) => void (await run('I was charged twice.')));
        evalIt('crash', { tags: ['regression'] }, async ({ run }) => void (await run('crash')));
      },
      { checks: [rate({ name: 'all pass' }).atLeast(1)] },
    );
    expect(suite.name).toBe('classify');
    expect(suite.tests.map(({ name }) => name)).toEqual(['double-charge', 'crash', 'set checks']);
  });

  it('names the suite with the name option', () => {
    const suite = suiteOf((evalIt) => evalIt('a', () => {}), { name: 'classify [model a]' });
    expect(suite.name).toBe('classify [model a]');
  });

  it('declares one case for each row of it.for, with $key and $a.b from the row, and the marks of the row', async () => {
    const reporter = memoryReporter();
    const rows = [
      { id: 'refund-1', input: 'refund', tags: ['billing'], meta: { n: 1 } },
      { id: 'refund-2', input: 'refund', skip: 'later', meta: { n: 2 } },
      {
        id: 'refund-3',
        input: 'refund',
        xfail: 'bug 9',
        metadata: { lang: 'en' },
        meta: { n: true },
      },
    ];
    const suite = suiteOf(
      (evalIt) => {
        evalIt.for(rows)(
          '$id: $meta.n of $ (text)',
          async (row, { run }) => void (await run(row.input)),
        );
      },
      { reporters: [reporter] },
    );
    expect(suite.tests.map(({ name }) => name)).toEqual([
      'refund-1: 1 of $ (text)',
      'refund-2: 2 of $ (text)',
      'refund-3: true of $ (text)',
    ]);
    for (const { name } of suite.tests) await execute(suite, name);
    await suite.close();
    const completed = eventsOf(reporter.events, 'CaseCompleted').map((event) =>
      event.type === 'CaseCompleted' ? [event.outcome, event.reason] : [],
    );
    // The skip mark skips the case, and the xfail mark turns a pass into an xpass.
    expect(completed).toEqual([
      ['pass', undefined],
      ['skip', 'later'],
      ['xpass', 'marked xfail (bug 9) but passed; remove the mark'],
    ]);
    expect(eventsOf(reporter.events, 'CaseStarted')).toMatchObject([
      { tags: ['billing'] },
      { tags: [] },
    ]);
  });

  it('throws when a row has no value for a $key of the name', () => {
    expect(
      thrownBy(() => suiteOf((evalIt) => evalIt.for([{ id: 'a' }, {}])('$id', () => {}))),
    ).toMatchObject({
      name: 'TypeError',
      message: 'it.for: row 1 has no value for $id in the name "$id"',
    });
  });

  it('declares it.only and it.skip with the mode of the runner', () => {
    const suite = suiteOf((evalIt) => {
      evalIt('plain', () => {});
      evalIt.only('focused', () => {});
      evalIt.skip('skipped', { tags: ['x'] }, () => {});
    });
    expect(suite.tests.map(({ name, mode }) => [name, mode])).toEqual([
      ['plain', undefined],
      ['focused', 'only'],
      ['skipped', 'skip'],
    ]);
  });

  it('starts no run until the first test runs', () => {
    const reporter = memoryReporter();
    suiteOf((evalIt) => evalIt('a', () => {}), { reporters: [reporter] });
    expect(reporter.events).toEqual([]);
  });

  it('names the case whose metadata is invalid, including a row name', () => {
    const direct = thrownBy(() =>
      suiteOf((evalIt) =>
        evalIt('refund', { metadata: { bad: new Error('bad') } } as never, () => {}),
      ),
    );
    const row = thrownBy(() =>
      suiteOf((evalIt) =>
        evalIt.for([{ id: 'refund', metadata: { bad: new Error('bad') } }])('$id', () => {}),
      ),
    );
    for (const error of [direct, row]) {
      expect(error).toBeInstanceOf(TypeError);
      expect((error as Error).message).toContain('it("refund"): metadata');
    }
  });

  it.each([
    [
      'a runner option as a mark, and names trialTimeoutMs for a timeout',
      (evalIt: Parameters<Parameters<typeof suiteOf>[0]>[0]) =>
        evalIt('a', { timeout: 5000 } as never, () => {}),
      'it("a"): "timeout" is not a case mark (tags, metadata, skip, xfail); limit each trial with trialTimeoutMs in the options of describeEval',
    ],
    [
      'another key that is not a mark',
      (evalIt: Parameters<Parameters<typeof suiteOf>[0]>[0]) =>
        evalIt('a', { retry: 2 } as never, () => {}),
      'it("a"): "retry" is not a case mark (tags, metadata, skip, xfail)',
    ],
    [
      'a runner timeout after the body',
      (evalIt: Parameters<Parameters<typeof suiteOf>[0]>[0]) =>
        (evalIt as unknown as (...args: unknown[]) => void)('a', () => {}, 5000),
      'it("a"): a test of an eval takes no runner options; limit each trial with trialTimeoutMs in the options of describeEval',
    ],
    [
      'a runner timeout after the marks and the body',
      (evalIt: Parameters<Parameters<typeof suiteOf>[0]>[0]) =>
        (evalIt as unknown as (...args: unknown[]) => void)('a', { tags: ['x'] }, () => {}, 5000),
      'it("a"): a test of an eval takes no runner options; limit each trial with trialTimeoutMs in the options of describeEval',
    ],
    [
      'a second argument that is neither the marks nor the body',
      (evalIt: Parameters<Parameters<typeof suiteOf>[0]>[0]) =>
        evalIt('a', 'tags' as never, () => {}),
      'it("a"): the second argument must be the marks of the case or the body, got "tags"',
    ],
    [
      'a body that is not a function',
      (evalIt: Parameters<Parameters<typeof suiteOf>[0]>[0]) => evalIt('a', {}, 'body' as never),
      'it("a"): the body must be a function, got "body"',
    ],
    [
      'an empty name',
      (evalIt: Parameters<Parameters<typeof suiteOf>[0]>[0]) => evalIt('', () => {}),
      'it: name must be a non-empty string, got ""',
    ],
    [
      'tags that are not strings',
      (evalIt: Parameters<Parameters<typeof suiteOf>[0]>[0]) =>
        evalIt('a', { tags: [1] as never }, () => {}),
      'it("a"): tags must be an array of strings, got [1]',
    ],
    [
      'metadata that is not JSON',
      (evalIt: Parameters<Parameters<typeof suiteOf>[0]>[0]) =>
        evalIt('a', { metadata: { n: Number.NaN } }, () => {}),
      'it("a"): metadata must be a JSON value: NaN is not valid JSON',
    ],
    [
      'metadata that is not an object',
      (evalIt: Parameters<Parameters<typeof suiteOf>[0]>[0]) =>
        evalIt('a', { metadata: 'text' as never }, () => {}),
      'it("a"): metadata must be an object of strings, numbers or booleans, got "text"',
    ],
    [
      'a skip mark that is not a string',
      (evalIt: Parameters<Parameters<typeof suiteOf>[0]>[0]) =>
        evalIt('a', { skip: 5 as never }, () => {}),
      'it("a"): skip must be a non-empty string, got 5',
    ],
    [
      'a skip mark that is empty: it would skip the case',
      (evalIt: Parameters<Parameters<typeof suiteOf>[0]>[0]) => evalIt('a', { skip: '' }, () => {}),
      'it("a"): skip must be a non-empty string, got ""',
    ],
    [
      'an xfail mark that is false: it would hide a failure',
      (evalIt: Parameters<Parameters<typeof suiteOf>[0]>[0]) =>
        evalIt('a', { xfail: false as never }, () => {}),
      'it("a"): xfail must be a non-empty string, got false',
    ],
    [
      'an xfail mark of a row that is empty',
      (evalIt: Parameters<Parameters<typeof suiteOf>[0]>[0]) =>
        evalIt.for([{ id: 'a', xfail: '' }])('$id', () => {}),
      'it("a"): xfail must be a non-empty string, got ""',
    ],
    [
      'two tests with one name',
      (evalIt: Parameters<Parameters<typeof suiteOf>[0]>[0]) => {
        evalIt('a', () => {});
        evalIt('a', () => {});
      },
      'eval "classify" has two tests named "a"; give each test its own name',
    ],
  ])('throws for %s, when it is called', (_, declare, message) => {
    expect(thrownBy(() => suiteOf(declare))).toMatchObject({ name: 'TypeError', message });
  });

  it('throws for a test named like the set checks test when the eval has checks, and allows it otherwise', () => {
    const declare = (evalIt: Parameters<Parameters<typeof suiteOf>[0]>[0]) =>
      evalIt('set checks', () => {});
    expect(
      thrownBy(() => suiteOf(declare, { checks: [rate({ name: 'all' }).atLeast(1)] })),
    ).toMatchObject({
      message:
        'eval "classify" has a test named "set checks", the name of the test for the set checks; rename the test',
    });
    expect(suiteOf(declare).tests.map(({ name }) => name)).toEqual(['set checks']);
  });

  it('throws for an eval with no test: a run that ran nothing must not pass', () => {
    expect(thrownBy(() => suiteOf(() => {}))).toMatchObject({
      name: 'TypeError',
      message: 'eval "classify" has no tests; declare at least one with it',
    });
  });

  it('throws when it or it.for is called after the callback returned', () => {
    const later: (() => void)[] = [];
    suiteOf((evalIt) => {
      evalIt('a', () => {});
      later.push(
        () => evalIt('b', () => {}),
        () => evalIt.for([{ id: 'c' }])('$id', () => {}),
      );
    });
    for (const call of later) {
      expect(thrownBy(call)).toMatchObject({
        message:
          'it: called after the callback of describeEval returned; declare each test inside the callback',
      });
    }
  });

  it('refuses it.for rows that are not an array, a name that is not text, and a body that is not a function', () => {
    // TypeScript refuses these values, so cast, as JavaScript would not.
    const declaring = (rows: unknown, name: unknown, body: unknown) => () =>
      suiteOf((evalIt) =>
        (evalIt.for as unknown as (rows: unknown) => (name: unknown, body: unknown) => void)(rows)(
          name,
          body,
        ),
      );
    expect(thrownBy(declaring('abc', 'n', () => {}))).toMatchObject({
      name: 'TypeError',
      message: 'it.for: rows must be an array, got "abc"',
    });
    expect(thrownBy(declaring([{}], '', () => {}))).toMatchObject({
      name: 'TypeError',
      message: 'it.for: name must be a non-empty string, got ""',
    });
    expect(thrownBy(declaring([{}], 'n', 'x'))).toMatchObject({
      name: 'TypeError',
      message: 'it.for: the body must be a function, got "x"',
    });
  });

  it('names a row by a nested field of any length, and by the JSON of a field that is not text', () => {
    const suite = suiteOf((evalIt) =>
      evalIt.for([
        { a: { bcd: 'x' }, o: { k: 1 }, n: 5 },
        { a: { bcd: 'y' }, o: [1, 'two'], n: null },
      ])('$a.bcd $o $n', () => {}),
    );
    expect(suite.tests.map(({ name }) => name)).toEqual(['x {"k":1} 5', 'y [1,"two"] null']);
  });

  it('takes a mark that is null as not given, as in a row read from JSON', async () => {
    const reporter = memoryReporter();
    const suite = suiteOf(
      (evalIt) => {
        evalIt(
          'null marks',
          { tags: null, metadata: null, skip: null, xfail: null } as never,
          () => {
            throw assertion('wrong');
          },
        );
        evalIt.for([{ id: 'null row', skip: null, xfail: null }])('$id', () => {
          throw assertion('wrong');
        });
      },
      { reporters: [reporter] },
    );
    // Neither case skips, and neither failure is an expected one: both tests fail.
    expect((await execute(suite, 'null marks')).status).toBe('fail');
    expect((await execute(suite, 'null row')).status).toBe('fail');
    await suite.close();
    const started = eventsOf(reporter.events, 'CaseStarted');
    expect(started.map((event) => event.type === 'CaseStarted' && event.tags)).toEqual([[], []]);
  });

  it.each([
    [{ trials: 0 }, 'RangeError', 'trials must be an integer >= 1, got 0'],
    [{ errorRetries: -1 }, 'RangeError', 'errorRetries must be an integer >= 0, got -1'],
    [{ earlyStop: 'yes' }, 'TypeError', 'earlyStop must be a boolean, got "yes"'],
    [
      { trials: 3, verdict: { atLeast: 4 } },
      'RangeError',
      'verdict needs 4 passes, but there are 3 trials',
    ],
    [
      { trialTimeoutMs: 0 },
      'RangeError',
      'trialTimeoutMs must be an integer from 1 to 2147483647, got 0',
    ],
    [{ labels: { a: 1 } }, 'TypeError', 'labels.a must be a string, got 1'],
    [{ config: 'gpt-5' }, 'TypeError', 'config must be a JSON object, got "gpt-5"'],
    [{ config: { n: Number.NaN } }, 'TypeError', 'config must be JSON: NaN is not valid JSON'],
    [{ task: 'classify' }, 'TypeError', 'task must be a function, got "classify"'],
    [{ name: '' }, 'TypeError', 'name must be a non-empty string, got ""'],
    [
      { checks: [rate({ name: 'x' }).atLeast(1), rate({ name: 'x' }).atLeast(1)] },
      'TypeError',
      'two checks are named "x"; give each a name',
    ],
  ])('validates the options when it is called: %j', (options, name, message) => {
    const declare = (evalIt: Parameters<Parameters<typeof suiteOf>[0]>[0]) => evalIt('a', () => {});
    expect(
      thrownBy(() => createTestSuite('classify', { task: classify, ...options } as never, declare)),
    ).toMatchObject({ name, message });
  });

  it('validates the eval name', () => {
    expect(
      thrownBy(() => createTestSuite('', { task: classify }, (evalIt) => evalIt('a', () => {}))),
    ).toMatchObject({
      message: 'name must be a non-empty string, got ""',
    });
  });
});

describe('createTestSuite: the run', () => {
  it('records the eval name as the dataset id, the policy of the options, and the hash of the declared cases', async () => {
    const reporter = memoryReporter();
    const { testForm } = readSpec<{ testForm: { dataset: Dataset<unknown>; hash: string } }>(
      'fixtures/dataset-hash.json',
    );
    const suite = createTestSuite(
      'classify',
      {
        task: classify,
        trials: 3,
        verdict: 'majority',
        labels: { model: 'm' },
        reporters: [reporter],
      },
      (evalIt) => {
        for (const { id, ...marks } of testForm.dataset.cases) {
          evalIt(id, marks as never, async ({ run }) => void (await run('I was charged twice.')));
        }
      },
    );
    await execute(suite, 'double-charge');
    await suite.close();
    expect(reporter.events[0]).toMatchObject({
      type: 'RunStarted',
      evalName: 'classify',
      dataset: { id: 'classify', hash: testForm.hash, size: 4 },
      policy: { trials: 3, verdict: 'majority', earlyStop: true, errorRetries: 0 },
      labels: { model: 'm' },
    });
  });

  it('runs the body as the trials of its case, with a new context for each trial', async () => {
    const contexts: unknown[] = [];
    let calls = 0;
    const suite = suiteOf(
      (evalIt) => {
        evalIt('flaky', async (ctx) => {
          contexts.push(ctx);
          calls += 1;
          expect(ctx.caseId).toBe('flaky');
          const label = await ctx.run('I was charged twice.');
          if (ctx.trial === 1) throw assertion(`expected bug, got ${label}`);
        });
      },
      { trials: 3, verdict: 'majority' },
    );
    const report = await execute(suite, 'flaky');
    expect(report).toMatchObject({
      status: 'pass',
      case: { outcome: 'pass', trials: '2/3 trials passed' },
    });
    expect(calls).toBe(3);
    expect(new Set(contexts).size).toBe(3);
  });

  it('stops early when the verdict is decided, and runs every trial with earlyStop: false', async () => {
    for (const [earlyStop, expected] of [
      [true, 2],
      [false, 3],
    ] as const) {
      let calls = 0;
      const suite = suiteOf(
        (evalIt) => {
          evalIt('a', () => {
            calls += 1;
          });
        },
        { trials: 3, verdict: 'majority', earlyStop, labels: { earlyStop: String(earlyStop) } },
      );
      await execute(suite, 'a');
      expect(calls).toBe(expected);
    }
  });

  it('routes matcher scores through each trial and rejects a matcher after its trial ends', async () => {
    const reporter = memoryReporter();
    const matchers: MatcherContext[] = [];
    const expectedValues: (string | undefined)[] = [];
    let entered = 0;
    const asyncExact: Scorer<string, string, string> = {
      name: 'async exact',
      version: '2',
      async score({ output, evalCase }) {
        await Promise.resolve();
        expectedValues.push(evalCase.expected);
        const pass = output === evalCase.expected;
        return {
          value: Number(pass),
          pass,
          reason: `expected ${evalCase.expected}, got ${output}`,
        };
      },
    };
    const suite = suiteOf(
      (evalIt) => {
        evalIt('scored', async ({ run }) => {
          const matcher = matchers.at(-1);
          if (matcher === undefined) throw new Error('the matcher did not start');
          await matcher.score(asyncExact, await run('I was charged twice.'), 'billing');
        });
      },
      { trials: 2, earlyStop: false, reporters: [reporter] },
    );

    const report = await execute(suite, 'scored', {
      withinTrial(matcher, body) {
        entered += 1;
        matchers.push(matcher);
        return body();
      },
    });

    expect(report).toMatchObject({ status: 'pass', case: { trials: '2/2 trials passed' } });
    expect(expectedValues).toEqual(['billing', 'billing']);
    expect(entered).toBe(2);
    expect(eventsOf(reporter.events, 'TrialCompleted')).toMatchObject([
      {
        scores: [
          {
            name: 'async exact',
            version: '2',
            value: 1,
            pass: true,
            reason: 'expected billing, got billing',
          },
          { name: 'assert', version: '1', value: 1, pass: true },
        ],
      },
      {
        scores: [
          {
            name: 'async exact',
            version: '2',
            value: 1,
            pass: true,
            reason: 'expected billing, got billing',
          },
          { name: 'assert', version: '1', value: 1, pass: true },
        ],
      },
    ]);
    const ended = matchers.at(-1);
    if (ended === undefined) throw new Error('the matcher did not start');
    await expect(ended.score(asyncExact, 'billing', 'billing')).rejects.toThrow(
      'score: the trial has ended',
    );
  });

  it('bounds each trial with trialTimeoutMs, aborts ctx.signal, and lets no late run or score call anything', async () => {
    let signal: AbortSignal | undefined;
    let taskCalls = 0;
    let entered = 0;
    const late = Promise.withResolvers<unknown>();
    const suite = createTestSuite(
      'timeouts',
      {
        task: async (text: string) => {
          taskCalls += 1;
          return text;
        },
        trialTimeoutMs: 20,
      },
      (evalIt) => {
        evalIt('hangs', async (ctx) => {
          signal = ctx.signal;
          // It ignores the signal, and calls run and score after the trial ended.
          await aborted(ctx.signal);
          late.resolve(
            await Promise.allSettled([
              ctx.run('late'),
              ctx.score({ name: 's', version: '1', score: () => ({ value: 1, pass: true }) }, 'x'),
            ]),
          );
        });
      },
    );
    const report = await execute(suite, 'hangs', {
      withinTrial(_matcher, body) {
        entered += 1;
        return body();
      },
    });
    expect(errorOfReport(report).message).toBe(
      '0/0 trials passed, 1 error, needs 1; TimeoutError: trial timed out after 20 ms',
    );
    expect(signal?.aborted).toBe(true);
    expect(await late.promise).toMatchObject([
      { status: 'rejected', reason: { message: 'run: the trial has ended' } },
      { status: 'rejected', reason: { message: 'score: the trial has ended' } },
    ]);
    expect(entered).toBe(1);
    expect(taskCalls).toBe(0);
  });

  it('raises no unhandled rejection for a late run or score call that the body does not await', async () => {
    const unhandled: unknown[] = [];
    const listener = (reason: unknown) => void unhandled.push(reason);
    process.on('unhandledRejection', listener);
    try {
      const called = Promise.withResolvers<void>();
      const suite = suiteOf(
        (evalIt) => {
          evalIt('hangs', async (ctx) => {
            await aborted(ctx.signal);
            // The trial ended: the body makes the calls, and nobody awaits them.
            void ctx.run('late');
            void ctx.score(
              { name: 's', version: '1', score: () => ({ value: 1, pass: true }) },
              'x',
            );
            called.resolve();
          });
        },
        { trialTimeoutMs: 20 },
      );
      await execute(suite, 'hangs');
      await called.promise;
      // Node reports an unhandled rejection after the microtasks of its turn have run.
      await nextMacrotask();
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', listener);
    }
  });

  it('aborts the body of a test that still runs when close() ends the run', async () => {
    const started = Promise.withResolvers<AbortSignal>();
    const release = Promise.withResolvers<void>();
    const suite = suiteOf(
      (evalIt) => {
        evalIt('abandoned', async (ctx) => {
          started.resolve(ctx.signal);
          // The release only frees the body when the abort does not come.
          await Promise.race([aborted(ctx.signal), release.promise]);
        });
      },
      { trialTimeoutMs: 600_000 },
    );
    // The runner abandoned this test: nobody awaits its report before close().
    const running = execute(suite, 'abandoned');
    const signal = await started.promise;
    try {
      await suite.close();
      expect(signal.aborted).toBe(true);
      expect(signal.reason).toMatchObject({ message: 'the suite ended' });
    } finally {
      release.resolve();
      await running;
    }
  });

  it('gives the body the trial context: attach, addUsage, metric and traceId reach the trial', async () => {
    const reporter = memoryReporter();
    const suite = suiteOf(
      (evalIt) => {
        evalIt('a', async (ctx) => {
          ctx.attach('note', { seen: true });
          ctx.addUsage({ inputTokens: 3 });
          ctx.metric('latencyMs', 12);
          ctx.traceId = 'trace-1';
          await ctx.run('crash');
          expect(() => {
            ctx.traceId = 5 as unknown as string;
          }).toThrow('ctx.traceId must be a string, got 5');
        });
      },
      { reporters: [reporter] },
    );
    await execute(suite, 'a');
    await suite.close();
    expect(eventsOf(reporter.events, 'TrialCompleted')).toMatchObject([
      {
        outcome: 'pass',
        usage: { inputTokens: 3, outputTokens: 0 },
        metrics: { latencyMs: 12 },
        traceId: 'trace-1',
      },
    ]);
    expect(
      eventsOf(reporter.events, 'AttachmentAdded').map((event) =>
        event.type === 'AttachmentAdded' ? event.name : '',
      ),
    ).toEqual(['note', 'run']);
  });

  it('gives a scorer the case id, its marks, the input of the latest run call, expected and the trial context', async () => {
    const seen: unknown[] = [];
    const judge: Scorer<string, string, string> = {
      name: 'judge',
      version: '2',
      score: ({ evalCase, output, ctx }) => {
        seen.push({ evalCase, output, trial: ctx.trial });
        return { value: 1, pass: true, data: { judge: { template: 'rubric@1', model: 'm:x' } } };
      },
    };
    const reporter = memoryReporter();
    const suite = suiteOf(
      (evalIt) => {
        evalIt('a', { tags: ['t'], metadata: { k: 1 } }, async ({ run, score }) => {
          await run('first turn');
          const output = await run('I was charged twice.');
          await score(judge, output, 'billing');
        });
      },
      { reporters: [reporter] },
    );
    await execute(suite, 'a');
    await suite.close();
    expect(seen).toEqual([
      {
        evalCase: {
          id: 'a',
          input: 'I was charged twice.',
          expected: 'billing',
          tags: ['t'],
          metadata: { k: 1 },
        },
        output: 'billing',
        trial: 1,
      },
    ]);
    // A judge keeps its template and model in data.judge, under its own name and version.
    expect(eventsOf(reporter.events, 'TrialCompleted')).toMatchObject([
      {
        scores: [
          { name: 'judge', version: '2', data: { judge: { template: 'rubric@1', model: 'm:x' } } },
          { name: 'assert', version: '1', value: 1, pass: true },
        ],
      },
    ]);
  });

  it('runs the set checks over the cases of the test form, and a case that it.skip left out makes a check partial', async () => {
    const suite = suiteOf(
      (evalIt) => {
        evalIt('billing', async ({ run }) => {
          if ((await run('I was charged twice.')) !== 'billing') throw assertion('wrong');
        });
        evalIt.skip('later', () => {});
      },
      { checks: [rate({ name: 'all pass' }).atLeast(1)] },
    );
    await execute(suite, 'billing');
    // The runner does not run a test that it.skip declared.
    expect(await execute(suite, 'set checks')).toEqual({
      status: 'skip',
      message: '- all pass: skip — partial: 1 of 2 cases ran',
    });
  });

  it('applies filter and tokenBudget as in the definition form', async () => {
    const suite = suiteOf(
      (evalIt) => {
        evalIt('spends', async (ctx) => {
          ctx.addUsage({ inputTokens: 10 });
          await ctx.run('crash');
        });
        evalIt('dropped', () => {});
        evalIt('later', () => {});
      },
      { filter: ({ id }) => id !== 'dropped', tokenBudget: 10 },
    );
    expect(await execute(suite, 'spends')).toMatchObject({ status: 'pass' });
    expect(await execute(suite, 'dropped')).toMatchObject({
      status: 'skip',
      message: 'filtered out',
    });
    expect(await execute(suite, 'later')).toMatchObject({
      status: 'skip',
      message: 'token budget of 10 reached',
    });
    await expect(suite.close()).rejects.toThrow('run stopped early by tokenBudget');
  });

  it('gives partialChecks to the run: with partialChecks: fail, a partial set check fails', async () => {
    const suite = suiteOf(
      (evalIt) => {
        evalIt('a', async ({ run }) => void (await run('I was charged twice.')));
        evalIt('b', async ({ run }) => void (await run('The app crashed.')));
      },
      { checks: [rate({ name: 'all pass' }).atLeast(1)], partialChecks: 'fail' },
    );
    // A name filter ran `a` only.
    await execute(suite, 'a');
    expect(errorOfReport(await execute(suite, 'set checks')).message).toBe(
      '1 of 1 set checks failed\n✗ all pass: fail — partial: 1 of 2 cases ran',
    );
  });

  it('runs two blocks of one file as two evals, each with its own policy, labels and reporters', async () => {
    const reporters = [memoryReporter(), memoryReporter()];
    const suites = [
      suiteOf(
        (evalIt) =>
          evalIt('a', async ({ run }) => {
            if ((await run('I was charged twice.')) !== 'billing') throw assertion('wrong');
          }),
        {
          name: 'strict',
          trials: 3,
          verdict: 'majority',
          labels: { model: 'a' },
          reporters: reporters.slice(0, 1),
        },
      ),
      suiteOf(
        (evalIt) =>
          evalIt('a', async ({ run }) => {
            // The same case id with another input: each block has its own case.
            if ((await run('The app crashed.')) !== 'bug') throw assertion('wrong');
          }),
        { name: 'lenient', labels: { model: 'b' }, reporters },
      ),
    ];
    for (const suite of suites) {
      expect(await execute(suite, 'a')).toMatchObject({ status: 'pass' });
      await suite.close();
    }
    const runs = reporters.map(({ events }) => {
      const byRun = Map.groupBy(events, (event) => event.runId);
      return [...byRun.values()].map((run) => ({
        started: run.find((event) => event.type === 'RunStarted'),
        trials: eventsOf(run, 'TrialStarted').length,
      }));
    });
    const strict = {
      started: {
        policy: { trials: 3, verdict: 'majority', earlyStop: true, errorRetries: 0 },
        labels: { model: 'a' },
      },
      trials: 2,
    };
    const lenient = {
      started: {
        policy: { trials: 1, verdict: 'all', earlyStop: true, errorRetries: 0 },
        labels: { model: 'b' },
      },
      trials: 1,
    };
    // The first reporter is in both blocks, the second one only in `lenient`.
    expect(runs).toMatchObject([[strict, lenient], [lenient]]);
  });

  it('calls the body of it.for with the row and the trial context', async () => {
    const seen: unknown[] = [];
    const suite = suiteOf((evalIt) =>
      evalIt.for([{ id: 'a', n: 1 }])('$id', async (row, ctx) => {
        seen.push(row, ctx.caseId, ctx.trial);
        await ctx.run('I was charged twice.');
      }),
    );
    expect(await execute(suite, 'a')).toMatchObject({ status: 'pass' });
    expect(seen).toEqual([{ id: 'a', n: 1 }, 'a', 1]);
  });

  it('lets the body read the traceId that it set, as a property of the context', async () => {
    const seen: unknown[] = [];
    const suite = suiteOf((evalIt) =>
      evalIt('a', async (ctx) => {
        ctx.traceId = 'trace-1';
        seen.push(ctx.traceId, Object.keys(ctx).includes('traceId'));
        await ctx.run('I was charged twice.');
      }),
    );
    expect(await execute(suite, 'a')).toMatchObject({ status: 'pass' });
    expect(seen).toEqual(['trace-1', true]);
  });

  it('gives the error of the last failing trial when a later trial passed', async () => {
    const suite = suiteOf(
      (evalIt) =>
        evalIt('a', async ({ run, trial }) => {
          if (trial < 3) throw assertion(`assertion of trial ${trial}`);
          await run('I was charged twice.');
        }),
      { trials: 3, verdict: 'majority', earlyStop: false },
    );
    expect(errorOfReport(await execute(suite, 'a')).message).toBe(
      '1/3 trials passed, needs 2; assertion of trial 2\n  trial 1: assertion of trial 1',
    );
  });

  it('lists the assertion of each other failing trial, not its first score', async () => {
    const fine: Scorer<string, string> = {
      name: 'fine',
      version: '1',
      score: () => ({ value: 1, pass: true, reason: 'looks fine' }),
    };
    const suite = suiteOf(
      (evalIt) =>
        evalIt('a', async ({ run, score, trial }) => {
          await score(fine, await run('I was charged twice.'));
          throw assertion(`the real reason ${trial}`);
        }),
      { trials: 2, earlyStop: false },
    );
    expect(errorOfReport(await execute(suite, 'a')).message).toBe(
      '0/2 trials passed, needs 2; the real reason 2\n  trial 1: the real reason 1',
    );
  });

  it('keeps the class of a mistake in the use of trialkit in the test error: a RangeError', async () => {
    const suite = suiteOf((evalIt) =>
      evalIt('a', (ctx) => {
        ctx.metric('latency', Number.NaN);
      }),
    );
    const error = errorOfReport(await execute(suite, 'a'));
    expect(error).toBeInstanceOf(RangeError);
    expect(isInfrastructureError(error)).toBe(false);
    expect(error.message).toBe(
      '0/0 trials passed, 1 error, needs 1; RangeError: metric "latency": NaN is not a finite number',
    );
  });
});

describe('createTestSuite: what a thrown value does to a trial', () => {
  /** What the outcome of a one-trial case is, when its body throws this value. */
  async function outcomeOfThrowing(thrown: unknown): Promise<string | undefined> {
    const reporter = memoryReporter();
    const suite = suiteOf(
      (evalIt) => {
        evalIt('a', () => {
          throw thrown;
        });
      },
      { reporters: [reporter] },
    );
    await execute(suite, 'a');
    await suite.close();
    const completed = eventsOf(reporter.events, 'CaseCompleted')[0];
    return completed?.type === 'CaseCompleted' ? completed.outcome : undefined;
  }

  // A value that is not about infrastructure is a failure, whatever its class: the assertion errors
  // of the runners, the errors of the app, and values that are not errors.
  it.each([
    ['the name AssertionError (Vitest, chai, node:assert)', assertion('x')],
    ['a matcherResult object (Jest)', Object.assign(new Error('x'), { matcherResult: {} })],
    [
      'the code ERR_ASSERTION (node:assert)',
      Object.assign(new Error('x'), { code: 'ERR_ASSERTION' }),
    ],
    [
      'own actual and expected, also undefined (a custom matcher of Vitest)',
      Object.assign(new Error('x'), { actual: undefined, expected: undefined }),
    ],
    [
      'an error of another realm',
      runInNewContext("Object.assign(new Error('x'), { name: 'AssertionError' })"),
    ],
    ['an error with no mark', new Error('x')],
    [
      'a TypeError of the app',
      new TypeError("Cannot read properties of undefined (reading 'length')"),
    ],
    ['a string', 'AssertionError'],
    ['null', null],
  ])('fails the trial for %s', async (_, thrown) => {
    expect(await outcomeOfThrowing(thrown)).toBe('fail');
  });

  it.each([
    ['an infrastructure error', infrastructureError('503')],
    ['an HTTP error reply', Object.assign(new Error('rate limited'), { status: 429 })],
    [
      'an error whose cause is a network error',
      new Error('request failed', {
        cause: Object.assign(new Error('reset'), { code: 'ECONNRESET' }),
      }),
    ],
    [
      'an infrastructure error of another realm',
      runInNewContext("Object.assign(new Error('x'), { status: 503 })"),
    ],
  ])('ends the trial in error for %s', async (_, thrown) => {
    expect(await outcomeOfThrowing(thrown)).toBe('error');
  });
});

describe('createTestSuite: the test error of a failed case', () => {
  it('is the assertion error of the last failing trial, with the counts first and its stack and fields kept', async () => {
    const thrown: Error[] = [];
    const suite = suiteOf(
      (evalIt) => {
        evalIt('crash', async ({ run, trial }) => {
          const label = await run('crash');
          const error = Object.assign(
            assertion(`expected billing, got ${label} (trial ${trial})`),
            {
              expected: 'billing',
              actual: label,
            },
          );
          thrown.push(error);
          throw error;
        });
      },
      { trials: 2, earlyStop: false },
    );
    const report = await execute(suite, 'crash');
    const error = errorOfReport(report);
    expect(error).toBe(thrown[1]);
    expect(error.message).toBe(
      '0/2 trials passed, needs 2; expected billing, got bug (trial 2)\n  trial 1: expected billing, got bug (trial 1)',
    );
    expect(error.stack?.startsWith(`AssertionError: ${error.message}\n    at `)).toBe(true);
    expect(error.stack).toContain('test-form.test.ts');
    expect(error).toMatchObject({ expected: 'billing', actual: 'bug' });
    expect(isInfrastructureError(error)).toBe(false);
  });

  it('is a new error with the same frames when the assertion error does not take a new message', async () => {
    const suite = suiteOf((evalIt) => {
      evalIt('frozen', () => {
        throw Object.freeze(assertion('frozen'));
      });
    });
    const error = errorOfReport(await execute(suite, 'frozen'));
    expect(error.message).toBe('0/1 trials passed, needs 1; frozen');
    expect(error.stack?.split('\n')[1]).toContain('test-form.test.ts');
  });

  it('points at the score call when a score did not pass', async () => {
    const exact: Scorer<string, string> = {
      name: 'exact',
      version: '1',
      score: ({ output }) => ({ value: 0, pass: false, reason: `got ${output}` }),
    };
    const suite = suiteOf((evalIt) => {
      evalIt('scored', async ({ run, score }) => {
        await score(exact, await run('crash'));
      });
    });
    const error = errorOfReport(await execute(suite, 'scored'));
    expect(isInfrastructureError(error)).toBe(false);
    expect(error.message).toBe('0/1 trials passed, needs 1; exact: got bug');
    expect(error.stack?.split('\n')[1]).toMatch(/^\s+at .*test-form\.test\.ts/);
  });
});

describe('createTestSuite: runner features that do not combine with trials', () => {
  it('ends the case in error when the adapter refuses what a trial did, and starts no other trial', async () => {
    let calls = 0;
    const suite = suiteOf(
      (evalIt) => {
        evalIt('soft', () => {
          calls += 1;
        });
      },
      { trials: 3, verdict: 'majority', earlyStop: false, errorRetries: 2 },
    );
    const afterTrial = () => (calls === 3 ? ('expect.soft' as const) : undefined);
    const report = await execute(suite, 'soft', { afterTrial });
    // Two trials passed and decided the verdict, but the runner fails the test anyway.
    expect(calls).toBe(3);
    expect(errorOfReport(report).message).toBe(
      '2/2 trials passed, 1 error, needs 2; TypeError: expect.soft does not work in an eval test: a soft failure does not end the trial, and the runner fails the test whatever the verdict; use expect',
    );
    expect(report.case?.outcome).toBe('error');
    // A mistake in the use of the runner, not of the infrastructure: the error keeps its class.
    expect(errorOfReport(report)).toBeInstanceOf(TypeError);
    expect(isInfrastructureError(errorOfReport(report))).toBe(false);
  });

  it('refuses a snapshot assertion of the runner', async () => {
    const suite = suiteOf((evalIt) => evalIt('snapshot', () => {}));
    const report = await execute(suite, 'snapshot', { afterTrial: () => 'snapshot' });
    expect(errorOfReport(report)).toBeInstanceOf(TypeError);
    expect(errorOfReport(report).message).toBe(
      '0/0 trials passed, 1 error, needs 1; TypeError: snapshots do not work in an eval test: each trial asserts on a new output, and the first one that the runner writes becomes the truth; assert on the parts of the output that must hold',
    );
  });

  it('names the assertion counts of the runner', async () => {
    const suite = suiteOf((evalIt) => evalIt('counted', () => {}));
    const report = await execute(suite, 'counted', { afterTrial: () => 'expect.assertions' });
    expect(errorOfReport(report).message).toBe(
      '0/0 trials passed, 1 error, needs 1; TypeError: expect.assertions and expect.hasAssertions do not work in an eval test: the runner counts the assertions of all the trials of the test',
    );
  });

  it('passes the signal of the runner test to the case', async () => {
    const running = Promise.withResolvers<void>();
    const suite = suiteOf((evalIt) => {
      evalIt('hangs', async (ctx) => {
        running.resolve();
        await aborted(ctx.signal);
      });
    });
    const controller = new AbortController();
    const execution = execute(suite, 'hangs', undefined, controller.signal);
    await running.promise;
    controller.abort();
    expect(errorOfReport(await execution).message).toMatch(
      /^0\/0 trials passed, 1 error, needs 1; AbortError/,
    );
  });
});

describe('createTestSuite: a run or score call that the body did not await', () => {
  let bodyVariant = 0;
  /** The test error of the one test of a suite with this body. */
  async function errorOfBody(
    body: EvalTestBody<string, string>,
    hooks?: TrialHooks,
  ): Promise<Error> {
    const suite = suiteOf((evalIt) => evalIt('case', body), {
      labels: { body: String(++bodyVariant) },
    });
    return errorOfReport(await execute(suite, 'case', hooks));
  }

  it.each<[string, EvalTestBody<string, string>]>([
    // `expect(run(x)).toBeTruthy()`: a promise is truthy, so the body passed without an output.
    [
      'a promise that the body used as a value',
      ({ run }) => {
        if (!run('I was charged twice.')) throw assertion('expected a truthy value');
      },
    ],
    // `expect(run(x)).toBe('billing')`: the body compared a promise. Not a quality `fail`.
    [
      'a promise that an assertion then compared',
      ({ run }) => {
        const output: unknown = run('I was charged twice.');
        if (output !== 'billing') throw assertion('expected Promise{} to be "billing"');
      },
    ],
    [
      'a bare call',
      ({ run }) => {
        void run('I was charged twice.');
      },
    ],
  ])('ends the trial in error for %s, with the frames of the call', async (_, body) => {
    const error = await errorOfBody(body);
    expect(error).toBeInstanceOf(TypeError);
    expect(isInfrastructureError(error)).toBe(false);
    expect(error.message).toBe(
      '0/0 trials passed, 1 error, needs 1; TypeError: run() was not awaited',
    );
    // The first frame is the call of run in this file.
    expect(error.stack?.split('\n')[1]).toMatch(/test-form\.test\.ts/);
  });

  it('ends the trial in error for a score that the body did not await, also for a scorer that settles at once', async () => {
    const exact: Scorer<string, string> = {
      name: 'exact',
      version: '1',
      score: () => ({ value: 1, pass: true }),
    };
    const error = await errorOfBody(async ({ run, score }) => {
      void score(exact, await run('I was charged twice.'));
    });
    expect(error).toBeInstanceOf(TypeError);
    expect(error.message).toBe(
      '0/0 trials passed, 1 error, needs 1; TypeError: score() was not awaited',
    );
  });

  it('passes when the body awaits each call in any way', async () => {
    const suite = suiteOf((evalIt) => {
      evalIt('await', async ({ run }) => void (await run('a')));
      evalIt('Promise.all', async ({ run }) => void (await Promise.all([run('a'), run('b')])));
      evalIt('then', async ({ run }) => run('a').then((output) => output.length));
      // A body that returns the promise, without `async`: the runner awaits what it returns.
      evalIt('returned', ({ run }) => run('a'));
      evalIt('catch', async ({ run }) => void (await run('').catch(() => 'refused')));
    });
    for (const name of ['await', 'Promise.all', 'then', 'returned', 'catch']) {
      expect(await execute(suite, name)).toMatchObject({ status: 'pass' });
    }
  });

  it('leaves no unhandled rejection for a call that the body did not await and that failed', async () => {
    const unhandled: unknown[] = [];
    const listener = (reason: unknown) => void unhandled.push(reason);
    process.on('unhandledRejection', listener);
    try {
      // The task throws for an empty ticket.
      const error = await errorOfBody(({ run }) => {
        void run('');
      });
      expect(error.message).toBe(
        '0/0 trials passed, 1 error, needs 1; TypeError: run() was not awaited',
      );
      await nextTurn();
    } finally {
      process.off('unhandledRejection', listener);
    }
    expect(unhandled).toEqual([]);
  });

  it('ends the trial in error for a bare call that settled before the body ended', async () => {
    const error = await errorOfBody(async ({ run }) => {
      void run('I was charged twice.');
      // The call settles while the body goes on, and nobody awaits it.
      await nextTurn();
    });
    expect(error.message).toBe(
      '0/0 trials passed, 1 error, needs 1; TypeError: run() was not awaited',
    );
  });

  it.each<[string, TrialHooks | undefined]>([
    ['directly', undefined],
    ['inside an adapter context', { withinTrial: (_matcher, work) => work() }],
  ])('rejects an unawaited then call %s', async (_label, hooks) => {
    const error = await errorOfBody(({ run }) => {
      void run('I was charged twice.').then(() => undefined);
    }, hooks);
    expect(error.message).toBe(
      '0/0 trials passed, 1 error, needs 1; TypeError: run() was not awaited',
    );
  });

  it('names the call that the body did not await, also when core refused the call', async () => {
    const refusedInput = await errorOfBody(({ run }) => {
      void run(1n as unknown as string);
    });
    expect(refusedInput.message).toBe(
      '0/0 trials passed, 1 error, needs 1; TypeError: run() was not awaited',
    );
    const refusedScorer = await errorOfBody(async ({ run, score }) => {
      const scorer = { name: '', version: '1', score: () => 1 };
      void score(scorer as unknown as Scorer<string, string>, await run('I was charged twice.'));
    });
    expect(refusedScorer.message).toBe(
      '0/0 trials passed, 1 error, needs 1; TypeError: score() was not awaited',
    );
    // The second trial calls run with another input than the first one.
    const suite = suiteOf(
      (evalIt) =>
        evalIt('case', async ({ run, trial }) => {
          if (trial === 1) await run('I was charged twice.');
          else void run('The app crashed.');
        }),
      { trials: 2 },
    );
    expect(errorOfReport(await execute(suite, 'case')).message).toBe(
      '1/1 trials passed, 1 error, needs 2; TypeError: run() was not awaited',
    );
  });

  it('ends the trial in error for an input that is not JSON, also when the body catches the refusal', async () => {
    const error = await errorOfBody(async ({ run }) => {
      try {
        await run(1n as unknown as string);
      } catch {
        // The body swallows the refusal.
      }
    });
    expect(error).toBeInstanceOf(TypeError);
    expect(error.message).toBe(
      '0/0 trials passed, 1 error, needs 1; TypeError: run: the input must be JSON: a bigint is not a JSON value',
    );
  });

  it.each<[string, unknown, string]>([
    [
      'an empty name',
      { name: '', version: '1', score: () => 1 },
      'name must be a non-empty string, got ""',
    ],
    [
      'a name that is not text',
      { name: 5, version: '1', score: () => 1 },
      'name must be a non-empty string, got 5',
    ],
    [
      'a version that is not text',
      { name: 'n', version: 3, score: () => 1 },
      'version must be a non-empty string, got 3',
    ],
    [
      'an empty version',
      { name: 'n', version: '', score: () => 1 },
      'version must be a non-empty string, got ""',
    ],
    [
      'a score that is not a function',
      { name: 'n', version: '1', score: 'x' },
      'score must be a function, got "x"',
    ],
  ])('ends the trial in error for a scorer with %s', async (_, scorer, problem) => {
    const error = await errorOfBody(async ({ run, score }) => {
      await score(scorer as Scorer<string, string>, await run('I was charged twice.'));
    });
    expect(error).toBeInstanceOf(TypeError);
    expect(error.message).toBe(
      `0/0 trials passed, 1 error, needs 1; TypeError: score: scorer.${problem}`,
    );
  });

  it('lets the body go on when it catches the skip signal of a scorer: the trial passes', async () => {
    const skipping: Scorer<string, string> = {
      name: 'skipping',
      version: '1',
      score: ({ ctx }) => ctx.skip('no account'),
    };
    const suite = suiteOf((evalIt) =>
      evalIt('case', async ({ run, score }) => {
        const output = await run('I was charged twice.');
        try {
          await score(skipping, output);
        } catch {
          // The body goes on.
        }
      }),
    );
    expect(await execute(suite, 'case')).toMatchObject({ status: 'pass' });
  });
});

describe('createTestSuite: declarations that would run less than they say', () => {
  it('throws for it.for with no row: a loader that returned nothing would make the eval smaller', () => {
    const thrown = thrownBy(() =>
      suiteOf((evalIt) => {
        evalIt('kept', () => {});
        evalIt.for([])('row $id', () => {});
      }),
    );
    expect(thrown).toBeInstanceOf(TypeError);
    expect((thrown as Error).message).toBe(
      'it.for: rows is an empty array; a table needs at least one row (name "row $id")',
    );
  });

  it('throws for a callback that returns a promise, and leaves no unhandled rejection', async () => {
    const unhandled: unknown[] = [];
    const listener = (reason: unknown) => void unhandled.push(reason);
    process.on('unhandledRejection', listener);
    try {
      const thrown = thrownBy(() =>
        suiteOf(async (evalIt) => {
          await Promise.resolve();
          // Too late: the callback returned at its first await.
          evalIt('late', () => {});
        }),
      );
      expect(thrown).toBeInstanceOf(TypeError);
      expect((thrown as Error).message).toBe(
        'the callback of describeEval for eval "classify" returned a promise; declare each test before it returns, and load data with a top-level await before describeEval',
      );
      await nextTurn();
    } finally {
      process.off('unhandledRejection', listener);
    }
    expect(unhandled).toEqual([]);
  });
});

describe('createTestSuite: fake timers', () => {
  const FAKE_TIMERS =
    'TypeError: fake timers do not work in an eval test: they stop the time limit of each trial (trialTimeoutMs), the only limit of the test; use real timers in the file of the eval (vi.useRealTimers(), jest.useRealTimers())';

  it('ends the case in error, without running the body, when a trial starts with fake timers', async () => {
    let calls = 0;
    const suite = suiteOf((evalIt) =>
      evalIt('hangs', async () => {
        calls += 1;
        await Promise.withResolvers<void>().promise;
      }),
    );
    vi.useFakeTimers();
    let report: TestReport;
    try {
      report = await execute(suite, 'hangs');
    } finally {
      vi.useRealTimers();
    }
    expect(calls).toBe(0);
    expect(errorOfReport(report)).toBeInstanceOf(TypeError);
    expect(errorOfReport(report).message).toBe(
      `0/0 trials passed, 1 error, needs 1; ${FAKE_TIMERS}`,
    );
  });

  it('clears the timer of a trial whose body installed fake timers, and refuses the next trial', async () => {
    // The pair of timer functions of the start of the trial: the fake clearTimeout that the body
    // installs cannot clear the real timer, which would keep the process alive for two minutes.
    const realSet = globalThis.setTimeout;
    const realClear = globalThis.clearTimeout;
    const started: unknown[] = [];
    const cleared: unknown[] = [];
    let fakeClears = 0;
    const suite = suiteOf(
      (evalIt) =>
        evalIt('installs', async ({ run, trial }) => {
          await run('I was charged twice.');
          if (trial === 1) {
            // As @sinonjs/fake-timers marks its fakes.
            const fakeSet = Object.assign(() => 0, { clock: {} });
            globalThis.setTimeout = fakeSet as unknown as typeof setTimeout;
            globalThis.clearTimeout = (() => {
              fakeClears += 1;
            }) as typeof clearTimeout;
          }
        }),
      { trials: 2 },
    );
    globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => {
      const timer = realSet(...args);
      started.push(timer);
      return timer;
    }) as typeof setTimeout;
    globalThis.clearTimeout = ((timer: Parameters<typeof clearTimeout>[0]) => {
      cleared.push(timer);
      realClear(timer);
    }) as typeof clearTimeout;
    let report: TestReport;
    try {
      report = await execute(suite, 'installs');
    } finally {
      globalThis.setTimeout = realSet;
      globalThis.clearTimeout = realClear;
    }
    expect(cleared).toEqual(started);
    expect(started).toHaveLength(1);
    expect(fakeClears).toBe(0);
    expect(errorOfReport(report).message).toBe(
      `1/1 trials passed, 1 error, needs 2; ${FAKE_TIMERS}`,
    );
  });
});

/**
 * Resolves after two turns of the event loop. Node.js reports an unhandled rejection after the
 * microtasks of a turn, so a test that looks for one waits for this; the second turn also covers a
 * rejection that a callback of the first turn makes. No time passes.
 */
async function nextTurn(): Promise<void> {
  for (let turn = 0; turn < 2; turn++) {
    const { promise, resolve } = Promise.withResolvers<void>();
    setImmediate(resolve);
    await promise;
  }
}
