import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import {
  createTestSuite,
  type EvalOptions,
  type EvalTestBody,
  type Suite,
  type TestReport,
  type TrialHooks,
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
import { memoryReporter, readSpec } from './helpers.js';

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

/** What the function throws, or undefined. */
function thrownBy(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  return undefined;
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
function errorOf(report: TestReport): Error {
  if (report.status !== 'fail') throw new Error(`the test did not fail: ${JSON.stringify(report)}`);
  return report.error;
}

function eventsOf(events: TrialkitEvent[], type: TrialkitEvent['type']): TrialkitEvent[] {
  return events.filter((event) => event.type === type);
}

describe('createTestSuite: declaration', () => {
  it('has one test for each it, in order, with the test name as the case id, and set checks last', () => {
    const suite = suiteOf(
      (it) => {
        it('double-charge', async ({ run }) => void (await run('I was charged twice.')));
        it('crash', { tags: ['regression'] }, async ({ run }) => void (await run('crash')));
      },
      { checks: [rate({ name: 'all pass' }).atLeast(1)] },
    );
    expect(suite.name).toBe('classify');
    expect(suite.tests.map(({ name }) => name)).toEqual(['double-charge', 'crash', 'set checks']);
  });

  it('names the suite with the name option', () => {
    const suite = suiteOf((it) => it('a', () => {}), { name: 'classify [model a]' });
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
      (it) => {
        it.for(rows)(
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
      thrownBy(() => suiteOf((it) => it.for([{ id: 'a' }, {}])('$id', () => {}))),
    ).toMatchObject({
      name: 'TypeError',
      message: 'it.for: row 1 has no value for $id in the name "$id"',
    });
  });

  it('declares it.only and it.skip with the mode of the runner', () => {
    const suite = suiteOf((it) => {
      it('plain', () => {});
      it.only('focused', () => {});
      it.skip('skipped', { tags: ['x'] }, () => {});
    });
    expect(suite.tests.map(({ name, mode }) => [name, mode])).toEqual([
      ['plain', undefined],
      ['focused', 'only'],
      ['skipped', 'skip'],
    ]);
  });

  it('starts no run until the first test runs', () => {
    const reporter = memoryReporter();
    suiteOf((it) => it('a', () => {}), { reporters: [reporter] });
    expect(reporter.events).toEqual([]);
  });

  it.each([
    [
      'a runner option as a mark, and names trialTimeoutMs for a timeout',
      (it: Parameters<Parameters<typeof suiteOf>[0]>[0]) =>
        it('a', { timeout: 5000 } as never, () => {}),
      'it("a"): "timeout" is not a case mark (tags, metadata, skip, xfail); limit each trial with trialTimeoutMs in the options of describeEval',
    ],
    [
      'another key that is not a mark',
      (it: Parameters<Parameters<typeof suiteOf>[0]>[0]) =>
        it('a', { retry: 2 } as never, () => {}),
      'it("a"): "retry" is not a case mark (tags, metadata, skip, xfail)',
    ],
    [
      'a runner timeout after the body',
      (it: Parameters<Parameters<typeof suiteOf>[0]>[0]) =>
        (it as unknown as (...args: unknown[]) => void)('a', () => {}, 5000),
      'it("a"): a test of an eval takes no runner options; limit each trial with trialTimeoutMs in the options of describeEval',
    ],
    [
      'a body that is not a function',
      (it: Parameters<Parameters<typeof suiteOf>[0]>[0]) => it('a', {}, 'body' as never),
      'it("a"): the body must be a function, got "body"',
    ],
    [
      'an empty name',
      (it: Parameters<Parameters<typeof suiteOf>[0]>[0]) => it('', () => {}),
      'it: name must be a non-empty string, got ""',
    ],
    [
      'tags that are not strings',
      (it: Parameters<Parameters<typeof suiteOf>[0]>[0]) =>
        it('a', { tags: [1] as never }, () => {}),
      'it("a"): tags must be an array of strings, got [1]',
    ],
    [
      'metadata that is not JSON',
      (it: Parameters<Parameters<typeof suiteOf>[0]>[0]) =>
        it('a', { metadata: { n: Number.NaN } }, () => {}),
      'it("a"): metadata must be a JSON value: NaN is not valid JSON',
    ],
    [
      'a skip mark that is not a string',
      (it: Parameters<Parameters<typeof suiteOf>[0]>[0]) => it('a', { skip: 5 as never }, () => {}),
      'it("a"): skip must be a string, got 5',
    ],
    [
      'two tests with one name',
      (it: Parameters<Parameters<typeof suiteOf>[0]>[0]) => {
        it('a', () => {});
        it('a', () => {});
      },
      'eval "classify" has two tests named "a"; give each test its own name',
    ],
  ])('throws for %s, when it is called', (_, declare, message) => {
    expect(thrownBy(() => suiteOf(declare))).toMatchObject({ name: 'TypeError', message });
  });

  it('throws for a test named like the set checks test when the eval has checks, and allows it otherwise', () => {
    const declare = (it: Parameters<Parameters<typeof suiteOf>[0]>[0]) =>
      it('set checks', () => {});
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

  it('throws when it is called after the callback returned', () => {
    let later: (() => void) | undefined;
    suiteOf((it) => {
      it('a', () => {});
      later = () => it('b', () => {});
    });
    expect(thrownBy(() => later?.())).toMatchObject({
      message:
        'it: called after the callback of describeEval returned; declare each test inside the callback',
    });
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
    const declare = (it: Parameters<Parameters<typeof suiteOf>[0]>[0]) => it('a', () => {});
    expect(
      thrownBy(() => createTestSuite('classify', { task: classify, ...options } as never, declare)),
    ).toMatchObject({ name, message });
  });

  it('validates the eval name', () => {
    expect(
      thrownBy(() => createTestSuite('', { task: classify }, (it) => it('a', () => {}))),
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
      (it) => {
        for (const { id, ...marks } of testForm.dataset.cases) {
          it(id, marks as never, async ({ run }) => void (await run('I was charged twice.')));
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
      (it) => {
        it('flaky', async (ctx) => {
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
        (it) => {
          it('a', () => {
            calls += 1;
          });
        },
        { trials: 3, verdict: 'majority', earlyStop },
      );
      await execute(suite, 'a');
      expect(calls).toBe(expected);
    }
  });

  it('bounds each trial with trialTimeoutMs, aborts ctx.signal, and lets no late run or score call anything', async () => {
    let signal: AbortSignal | undefined;
    let taskCalls = 0;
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
      (it) => {
        it('hangs', async (ctx) => {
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
    const report = await execute(suite, 'hangs');
    expect(errorOf(report).message).toBe(
      '0/0 trials passed, 1 error, needs 1; TimeoutError: trial timed out after 20 ms',
    );
    expect(signal?.aborted).toBe(true);
    expect(await late.promise).toMatchObject([
      { status: 'rejected', reason: { message: 'run: the trial has ended' } },
      { status: 'rejected', reason: { message: 'score: the trial has ended' } },
    ]);
    expect(taskCalls).toBe(0);
  });

  it('gives the body the trial context: attach, addUsage, metric and traceId reach the trial', async () => {
    const reporter = memoryReporter();
    const suite = suiteOf(
      (it) => {
        it('a', async (ctx) => {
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
      eventsOf(reporter.events, 'Attachment').map((event) =>
        event.type === 'Attachment' ? event.name : '',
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
      (it) => {
        it('a', { tags: ['t'], metadata: { k: 1 } }, async ({ run, score }) => {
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
      (it) => {
        it('billing', async ({ run }) => {
          if ((await run('I was charged twice.')) !== 'billing') throw assertion('wrong');
        });
        it.skip('later', () => {});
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
      (it) => {
        it('spends', async (ctx) => {
          ctx.addUsage({ inputTokens: 10 });
          await ctx.run('crash');
        });
        it('dropped', () => {});
        it('later', () => {});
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
});

describe('createTestSuite: what a thrown value does to a trial', () => {
  /** What the outcome of a one-trial case is, when its body throws this value. */
  async function outcomeOfThrowing(thrown: unknown): Promise<string | undefined> {
    const reporter = memoryReporter();
    const suite = suiteOf(
      (it) => {
        it('a', () => {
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
      (it) => {
        it('crash', async ({ run, trial }) => {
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
    const error = errorOf(report);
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
    const suite = suiteOf((it) => {
      it('frozen', () => {
        throw Object.freeze(assertion('frozen'));
      });
    });
    const error = errorOf(await execute(suite, 'frozen'));
    expect(error.message).toBe('0/1 trials passed, needs 1; frozen');
    expect(error.stack?.split('\n')[1]).toContain('test-form.test.ts');
  });

  it('points at the score call when a score did not pass', async () => {
    const exact: Scorer<string, string> = {
      name: 'exact',
      version: '1',
      score: ({ output }) => ({ value: 0, pass: false, reason: `got ${output}` }),
    };
    const suite = suiteOf((it) => {
      it('scored', async ({ run, score }) => {
        await score(exact, await run('crash'));
      });
    });
    const error = errorOf(await execute(suite, 'scored'));
    expect(isInfrastructureError(error)).toBe(false);
    expect(error.message).toBe('0/1 trials passed, needs 1; exact: got bug');
    expect(error.stack?.split('\n')[1]).toMatch(/^\s+at .*test-form\.test\.ts/);
  });
});

describe('createTestSuite: runner features that do not combine with trials', () => {
  it('ends the case in error when the adapter refuses what a trial did, and starts no other trial', async () => {
    let calls = 0;
    const suite = suiteOf(
      (it) => {
        it('soft', () => {
          calls += 1;
        });
      },
      { trials: 3, verdict: 'majority', earlyStop: false, errorRetries: 2 },
    );
    const afterTrial = () => (calls === 3 ? ('expect.soft' as const) : undefined);
    const report = await execute(suite, 'soft', { afterTrial });
    // Two trials passed and decided the verdict, but the runner fails the test anyway.
    expect(calls).toBe(3);
    expect(errorOf(report).message).toBe(
      '2/2 trials passed, 1 error, needs 2; TypeError: expect.soft does not work in an eval test: a soft failure does not end the trial, and the runner fails the test whatever the verdict; use expect',
    );
    expect(report.case?.outcome).toBe('error');
    // A mistake in the use of the runner, not of the infrastructure: the error keeps its class.
    expect(errorOf(report)).toBeInstanceOf(TypeError);
    expect(isInfrastructureError(errorOf(report))).toBe(false);
  });

  it('refuses a snapshot assertion of the runner', async () => {
    const suite = suiteOf((it) => it('snapshot', () => {}));
    const report = await execute(suite, 'snapshot', { afterTrial: () => 'snapshot' });
    expect(errorOf(report)).toBeInstanceOf(TypeError);
    expect(errorOf(report).message).toBe(
      '0/0 trials passed, 1 error, needs 1; TypeError: snapshots do not work in an eval test: each trial asserts on a new output, and the first one that the runner writes becomes the truth; assert on the parts of the output that must hold',
    );
  });

  it('names the assertion counts of the runner', async () => {
    const suite = suiteOf((it) => it('counted', () => {}));
    const report = await execute(suite, 'counted', { afterTrial: () => 'expect.assertions' });
    expect(errorOf(report).message).toBe(
      '0/0 trials passed, 1 error, needs 1; TypeError: expect.assertions and expect.hasAssertions do not work in an eval test: the runner counts the assertions of all the trials of the test',
    );
  });

  it('passes the signal of the runner test to the case', async () => {
    const running = Promise.withResolvers<void>();
    const suite = suiteOf((it) => {
      it('hangs', async (ctx) => {
        running.resolve();
        await aborted(ctx.signal);
      });
    });
    const controller = new AbortController();
    const execution = execute(suite, 'hangs', undefined, controller.signal);
    await running.promise;
    controller.abort();
    expect(errorOf(await execution).message).toMatch(
      /^0\/0 trials passed, 1 error, needs 1; AbortError/,
    );
  });
});

describe('createTestSuite: a run or score call that the body did not await', () => {
  /** The test error of the one test of a suite with this body. */
  async function errorOfBody(body: EvalTestBody<string, string>): Promise<Error> {
    const suite = suiteOf((it) => it('case', body));
    return errorOf(await execute(suite, 'case'));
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
    const suite = suiteOf((it) => {
      it('await', async ({ run }) => void (await run('a')));
      it('Promise.all', async ({ run }) => void (await Promise.all([run('a'), run('b')])));
      it('then', async ({ run }) => run('a').then((output) => output.length));
      // A body that returns the promise, without `async`: the runner awaits what it returns.
      it('returned', ({ run }) => run('a'));
      it('catch', async ({ run }) => void (await run('').catch(() => 'refused')));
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
});

describe('createTestSuite: declarations that would run less than they say', () => {
  it('throws for it.for with no row: a loader that returned nothing would make the eval smaller', () => {
    const thrown = thrownBy(() =>
      suiteOf((it) => {
        it('kept', () => {});
        it.for([])('row $id', () => {});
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
        suiteOf(async (it) => {
          await Promise.resolve();
          // Too late: the callback returned at its first await.
          it('late', () => {});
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
    const suite = suiteOf((it) =>
      it('hangs', async () => {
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
    expect(errorOf(report)).toBeInstanceOf(TypeError);
    expect(errorOf(report).message).toBe(`0/0 trials passed, 1 error, needs 1; ${FAKE_TIMERS}`);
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
      (it) =>
        it('installs', async ({ run, trial }) => {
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
    expect(errorOf(report).message).toBe(`1/1 trials passed, 1 error, needs 2; ${FAKE_TIMERS}`);
  });
});

/**
 * Resolves after the current turn of the event loop. Node.js reports an unhandled rejection after
 * the microtasks of a turn, so a test that looks for one waits for this. No time passes.
 */
function nextTurn(): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setImmediate(resolve);
  return promise;
}
