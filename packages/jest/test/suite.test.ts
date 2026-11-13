import { existsSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  defineEval,
  isInfrastructureError,
  type Reporter,
  type RunStarted,
  rate,
  type Scorer,
  type TrialContext,
  type TrialkitEvent,
} from '@trialkit/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { describeEval, evalMatchers, evalSuite } from '../src/index.js';

// A fake @jest/globals. It records what the adapter declares, and the tests below run the
// callbacks. What the tests report is in the core tests (packages/core/test/adapter.test.ts), and
// the contract suite (fixtures/contract) runs the real Jest. These tests cover the glue.
interface Declared {
  suites: string[];
  tests: { name: string; fn: () => Promise<void>; timeout: number | undefined; mode?: string }[];
  hooks: { fn: () => Promise<void>; timeout: number | undefined }[];
  state: {
    expectedAssertionsNumber: number | null;
    isExpectingAssertions: boolean;
    snapshotState?: { added: number; matched: number; unmatched: number; updated: number };
  };
}
const declared = vi.hoisted<Declared>(() => ({
  suites: [],
  tests: [],
  hooks: [],
  state: { expectedAssertionsNumber: null, isExpectingAssertions: false },
}));

vi.mock('@jest/globals', () => {
  const declare = (mode?: string) => (name: string, fn: () => Promise<void>, timeout?: number) => {
    declared.tests.push({ name, fn, timeout, ...(mode && { mode }) });
  };
  return {
    describe: (name: string, body: () => void) => {
      declared.suites.push(name);
      body();
    },
    test: Object.assign(declare(), { only: declare('only'), skip: declare('skip') }),
    afterAll: (fn: () => Promise<void>, timeout?: number) => {
      declared.hooks.push({ fn, timeout });
    },
    expect: {
      getState: () => declared.state,
      setState: (state: Partial<Declared['state']>) => Object.assign(declared.state, state),
    },
  };
});

const lines = { info: [] as string[], warn: [] as string[] };
const taskCalls: Step[] = [];
// A suite with no `reporters` option writes its run to eval-results/ in the working directory, so
// each test runs in a new temporary directory.
const startDir = process.cwd();
let workDir = startDir;

beforeEach(async () => {
  declared.suites.length = 0;
  declared.tests.length = 0;
  declared.hooks.length = 0;
  declared.state = { expectedAssertionsNumber: null, isExpectingAssertions: false };
  lines.info.length = 0;
  lines.warn.length = 0;
  taskCalls.length = 0;
  vi.spyOn(console, 'info').mockImplementation((line: string) => void lines.info.push(line));
  vi.spyOn(console, 'warn').mockImplementation((line: string) => void lines.warn.push(line));
  workDir = await mkdtemp(join(tmpdir(), 'trialkit-jest-'));
  process.chdir(workDir);
});

afterEach(async () => {
  // As Jest does after the tests of a file: each closing hook ends its run, and its file closes.
  await Promise.allSettled(declared.hooks.map(({ fn }) => fn()));
  vi.restoreAllMocks();
  process.chdir(startDir);
  await rm(workDir, { recursive: true, force: true });
});

/** Runs the test: what it threw. The test is run as often as the caller wants, as Jest retries. */
async function execute(name: string): Promise<unknown> {
  const test = declared.tests.find((candidate) => candidate.name === name);
  if (test === undefined) throw new Error(`no test "${name}"`);
  return executeDeclared(test);
}

async function executeAt(index: number): Promise<unknown> {
  const test = declared.tests[index];
  if (test === undefined) throw new Error(`no declared test at index ${index}`);
  return executeDeclared(test);
}

async function executeDeclared(test: Declared['tests'][number]): Promise<unknown> {
  return test.fn().then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
}

/** Resolves when the trial timer aborts the signal. */
function aborted(signal: AbortSignal): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  signal.addEventListener('abort', () => resolve(), { once: true });
  return promise;
}

type Step = 'right' | 'wrong' | 'throw' | 'skip';

const exact: Scorer<Step, string> = {
  name: 'exact',
  version: '1',
  score: ({ output }) => ({
    value: Number(output === 'right'),
    pass: output === 'right',
    reason: `got ${output}`,
  }),
};

async function task(input: Step, ctx: TrialContext): Promise<string> {
  taskCalls.push(input);
  // An HTTP error is about infrastructure, so the case ends in `error`. A plain `Error` would be a `fail`.
  if (input === 'throw') throw Object.assign(new Error('boom'), { status: 503 });
  if (input === 'skip') ctx.skip('no account');
  ctx.addUsage({ inputTokens: 10 });
  return input;
}

const outcomes = defineEval({
  name: 'outcomes',
  dataset: {
    id: 'outcomes',
    cases: [
      { id: 'passes', input: 'right' as Step },
      { id: 'fails', input: 'wrong' as Step },
      { id: 'errors', input: 'throw' as Step },
      { id: 'known-bug', input: 'wrong' as Step, xfail: 'bug 7' },
      { id: 'fixed-bug', input: 'right' as Step, xfail: 'bug 8' },
      { id: 'no-account', input: 'skip' as Step },
    ],
  },
  task,
  scorers: [exact],
  checks: [rate({ name: 'all pass' }).atLeast(1)],
});

const NO_TIMEOUT = 2 ** 31 - 1;

describe('declaration', () => {
  it('declares one suite: a test for each case in order, set checks, and the closing hook', () => {
    evalSuite(outcomes, { name: 'outcomes [model a]' });
    expect(declared.suites).toEqual(['outcomes [model a]']);
    expect(declared.tests.map(({ name }) => name)).toEqual([
      ...outcomes.dataset.cases.map(({ id }) => id),
      'set checks',
    ]);
    expect(declared.hooks).toHaveLength(1);
  });

  it('turns off the Jest timeout of each test and of the closing hook', () => {
    evalSuite(outcomes);
    for (const { timeout } of [...declared.tests, ...declared.hooks]) {
      expect(timeout).toBe(NO_TIMEOUT);
    }
  });

  it('throws when it is called, and declares nothing, for an option or a dataset that is not valid', () => {
    expect(() => evalSuite(outcomes, { trialTimeoutMs: 0 })).toThrow('trialTimeoutMs must be');
    expect(() => evalSuite({ ...outcomes, dataset: { id: 'empty', cases: [] } })).toThrow(
      'dataset "empty" has no cases',
    );
    expect(declared.suites).toEqual([]);
    expect(declared.hooks).toEqual([]);
  });

  it('infers the types from the definition', () => {
    // `input` is a string here only if `defineEval` and `evalSuite` infer it: no type arguments.
    evalSuite(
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
    expect(declared.tests.map(({ name }) => name)).toEqual(['a']);
  });
});

describe('Jest selection', () => {
  it.each([
    ['a configured name pattern', { testNamePattern: /passes$/, hasFocusedTests: false }],
    ['a focused test', { testNamePattern: null, hasFocusedTests: true }],
  ])('does not look ahead with %s', async (_name, state) => {
    const symbol = Symbol('JEST_STATE_SYMBOL');
    Object.defineProperty(globalThis, symbol, { value: state, configurable: true });
    try {
      evalSuite(outcomes, { concurrency: 2, reporters: [] });
      expect(await execute('passes')).toBeUndefined();
      expect(taskCalls).toEqual(['right']);
    } finally {
      Reflect.deleteProperty(globalThis, symbol);
    }
  });

  it('does not look ahead when Jest selection state is unavailable', async () => {
    evalSuite(outcomes, { concurrency: 2, reporters: [] });
    expect(await execute('passes')).toBeUndefined();
    expect(taskCalls).toEqual(['right']);
  });

  it('looks ahead when Jest reports no selection', async () => {
    const symbol = Symbol('JEST_STATE_SYMBOL');
    Object.defineProperty(globalThis, symbol, {
      value: { testNamePattern: null, hasFocusedTests: false },
      configurable: true,
    });
    try {
      evalSuite(outcomes, { concurrency: 2, reporters: [] });
      expect(await execute('passes')).toBeUndefined();
      expect(taskCalls).toEqual(['right', 'wrong']);
    } finally {
      Reflect.deleteProperty(globalThis, symbol);
    }
  });
});

describe('what a test does', () => {
  it('passes a passing case without a note, and fails a failing case and an error case', async () => {
    evalSuite(outcomes);
    expect(await execute('passes')).toBeUndefined();
    expect(lines).toEqual({ info: ['outcomes > passes: pass, 1/1 trials passed'], warn: [] });
    expect((await execute('fails')) as Error).toBeInstanceOf(Error);
    expect(isInfrastructureError(await execute('errors'))).toBe(true);
  });

  it('passes the test of a case that did not run, and prints the reason: Jest cannot skip a running test', async () => {
    evalSuite(outcomes);
    expect(await execute('no-account')).toBeUndefined();
    expect(await execute('known-bug')).toBeUndefined();
    expect(await execute('set checks')).toBeUndefined();
    expect(lines.info).toEqual([
      'outcomes > no-account: skip, 0/0 trials passed',
      'outcomes > no-account: skipped (no account)',
      'outcomes > known-bug: xfail, 0/1 trials passed',
      'outcomes > known-bug: skipped (xfail: bug 7)',
      expect.stringMatching(
        /^outcomes > set checks: skipped \(- all pass: skip — partial: \d of 6/,
      ),
    ]);
    expect(lines.warn).toEqual([]);
  });

  it('passes the test of an xpass case, and warns', async () => {
    evalSuite(outcomes);
    expect(await execute('fixed-bug')).toBeUndefined();
    expect(lines.warn).toEqual([expect.stringMatching(/^outcomes > fixed-bug: .*bug 8/)]);
    expect(lines.info).toEqual(['outcomes > fixed-bug: xpass, 1/1 trials passed']);
  });

  it('runs a case once: a retry of its test reports the first result, and its lines once', async () => {
    evalSuite(outcomes);
    const first = await execute('fails');
    await execute('set checks');
    const retried = await execute('fails');
    expect(taskCalls).toEqual(['wrong']);
    expect((retried as Error).message).toBe((first as Error).message);
    expect(lines.info.filter((line) => line.startsWith('outcomes > fails: '))).toEqual([
      'outcomes > fails: fail, 0/1 trials passed',
    ]);
  });
});

describe('closing hook', () => {
  it('ends the run that the first test started, so the reporters see it complete', async () => {
    const events: string[] = [];
    const reporter: Reporter = { onEvent: ({ type }) => void events.push(type) };
    evalSuite(outcomes, { reporters: [reporter] });
    expect(events).toEqual([]);
    await execute('passes');
    await declared.hooks[0]?.fn();
    expect(events[0]).toBe('RunStarted');
    expect(events.at(-1)).toBe('RunCompleted');
  });

  it('fails the hook, and not a test, when a reporter failed', async () => {
    const failing: Reporter = {
      onEvent: ({ type }) => {
        if (type === 'RunStarted') throw new Error('disk full');
      },
    };
    evalSuite(outcomes, { reporters: [failing] });
    expect(await execute('passes')).toBeUndefined();
    await expect(declared.hooks[0]?.fn()).rejects.toThrow('reporter error: Error: disk full');
  });

  it('fails the hook, and not a test, when the token budget stopped the run', async () => {
    evalSuite(outcomes, { tokenBudget: 10 });
    expect(await execute('passes')).toBeUndefined();
    // The budget is used up: this case skips, so its test passes with a note.
    expect(await execute('fails')).toBeUndefined();
    expect(lines.info).toEqual([
      'outcomes > passes: pass, 1/1 trials passed',
      'outcomes > fails: skip, 0/0 trials passed',
      'outcomes > fails: skipped (token budget of 10 reached)',
    ]);
    await expect(declared.hooks[0]?.fn()).rejects.toThrow('run stopped early by tokenBudget');
  });
});

describe('evalMatchers', () => {
  const upper = async (text: string) => text.toUpperCase();
  const matcher = (
    received: unknown,
    scorer: unknown,
    expected?: unknown,
    isNot = false,
  ): Promise<unknown> => evalMatchers.toPass.call({ isNot }, received, scorer, expected);

  it('records each awaited async score in repeated trials, including the explicit expected value', async () => {
    const expectedValues: (string | undefined)[] = [];
    const events: TrialkitEvent[] = [];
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
    const reporter: Reporter = { onEvent: (event) => void events.push(event) };

    describeEval(
      'matcher records',
      { task: upper, trials: 2, earlyStop: false, reporters: [reporter] },
      (evalIt) => {
        evalIt('case', async ({ run }) => {
          await matcher(await run('a'), asyncExact, 'A');
        });
      },
    );

    expect(await execute('case')).toBeUndefined();
    expect(expectedValues).toEqual(['A', 'A']);
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'TrialCompleted',
          trial: 1,
          outcome: 'pass',
          scores: [
            {
              name: 'async exact',
              version: '2',
              value: 1,
              pass: true,
              reason: 'expected A, got A',
            },
            { name: 'assert', version: '1', value: 1, pass: true },
          ],
        }),
        expect.objectContaining({
          type: 'TrialCompleted',
          trial: 2,
          outcome: 'pass',
          scores: [
            {
              name: 'async exact',
              version: '2',
              value: 1,
              pass: true,
              reason: 'expected A, got A',
            },
            { name: 'assert', version: '1', value: 1, pass: true },
          ],
        }),
      ]),
    );
  });

  it('turns .not into an error trial without recording a score', async () => {
    const events: TrialkitEvent[] = [];
    const scorer: Scorer<string, string> = {
      name: 'exact',
      version: '1',
      score: () => ({ value: 1, pass: true }),
    };
    const reporter: Reporter = { onEvent: (event) => void events.push(event) };

    describeEval('matcher not', { task: upper, reporters: [reporter] }, (evalIt) => {
      evalIt('case', async ({ run }) => {
        await matcher(await run('a'), scorer, undefined, true);
      });
    });

    const error = await execute('case');
    expect(error).toBeInstanceOf(TypeError);
    expect((error as Error).message).toContain('expect(...).not.toPass() does not work');
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'TrialCompleted',
        outcome: 'error',
        scores: [],
        error: expect.objectContaining({
          name: 'TypeError',
          message:
            'expect(...).not.toPass() does not work in an eval test; toPass records a score that must pass',
        }),
      }),
    );
  });

  it('rejects calls outside a running trial and after a trial ended', async () => {
    const scorer: Scorer<string, string> = {
      name: 'exact',
      version: '1',
      score: () => ({ value: 1, pass: true }),
    };
    await expect(matcher('A', scorer)).rejects.toThrow(
      'toPass: call it inside a running trial of describeEval',
    );

    let late: (() => Promise<unknown>) | undefined;
    describeEval('matcher ended', { task: upper, reporters: [] }, (evalIt) => {
      evalIt('case', async ({ run }) => {
        const output = await run('a');
        late = () => matcher(output, scorer);
        await late();
      });
    });

    expect(await execute('case')).toBeUndefined();
    if (late === undefined) throw new Error('the matcher call was not captured');
    await expect(late()).rejects.toThrow('toPass: call it inside a running trial of describeEval');
  });

  it('keeps a timed-out continuation from scoring the next trial of the same case', async () => {
    const secondStarted = Promise.withResolvers<void>();
    const lateScore = Promise.withResolvers<PromiseSettledResult<unknown>>();
    const scored: string[] = [];
    const events: TrialkitEvent[] = [];
    let calls = 0;
    const scorer: Scorer<string, string> = {
      name: 'exact',
      version: '1',
      score: ({ output }) => {
        scored.push(output);
        return { value: 1, pass: true };
      },
    };
    const reporter: Reporter = { onEvent: (event) => void events.push(event) };

    describeEval(
      'matcher timeout overlap',
      {
        task: async (text: string) => text,
        trials: 1,
        errorRetries: 1,
        // A real timer: trial 1 waits for it to fire. The limit also bounds trial 2, which must
        // finish its run and score within it, so it leaves room for a loaded CI machine.
        trialTimeoutMs: 1000,
        reporters: [reporter],
      },
      (evalIt) => {
        evalIt('case', async ({ signal, run }) => {
          calls += 1;
          if (calls === 1) {
            await aborted(signal);
            await secondStarted.promise;
            lateScore.resolve((await Promise.allSettled([matcher('old', scorer)]))[0]);
            return;
          }
          secondStarted.resolve();
          await expect(lateScore.promise).resolves.toMatchObject({
            status: 'rejected',
            reason: { message: 'score: the trial has ended' },
          });
          await matcher(await run('new'), scorer);
        });
      },
    );

    expect(await execute('case')).toBeUndefined();
    expect(scored).toEqual(['new']);
    expect(events).toContainEqual(
      expect.objectContaining({ type: 'TrialCompleted', trial: 1, outcome: 'error', scores: [] }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'TrialCompleted',
        trial: 2,
        outcome: 'pass',
        scores: [
          { name: 'exact', version: '1', value: 1, pass: true },
          { name: 'assert', version: '1', value: 1, pass: true },
        ],
      }),
    );
  });

  it('keeps concurrent describeEval blocks on their own trials', async () => {
    const firstReady = Promise.withResolvers<void>();
    const secondReady = Promise.withResolvers<void>();
    const releaseFirst = Promise.withResolvers<void>();
    const releaseSecond = Promise.withResolvers<void>();
    const scored: string[] = [];
    const scorer: Scorer<string, string> = {
      name: 'exact',
      version: '1',
      score: ({ output }) => {
        scored.push(output);
        return { value: 1, pass: true };
      },
    };

    describeEval(
      'matcher first',
      { task: async (text: string) => text, reporters: [] },
      (evalIt) => {
        evalIt('same', async ({ run }) => {
          firstReady.resolve();
          await releaseFirst.promise;
          await matcher(await run('first'), scorer);
        });
      },
    );
    describeEval(
      'matcher second',
      { task: async (text: string) => text, reporters: [] },
      (evalIt) => {
        evalIt('same', async ({ run }) => {
          secondReady.resolve();
          await releaseSecond.promise;
          await matcher(await run('second'), scorer);
        });
      },
    );

    const first = executeAt(0);
    await firstReady.promise;
    const second = executeAt(1);
    await secondReady.promise;
    releaseFirst.resolve();
    expect(await first).toBeUndefined();
    releaseSecond.resolve();
    expect(await second).toBeUndefined();
    expect(scored).toEqual(['first', 'second']);
  });
});
describe('describeEval', () => {
  const upper = async (text: string) => text.toUpperCase();

  it('declares one test for each it, with the runner modes, and runs the body as the trials', async () => {
    describeEval('classify', { task: upper, trials: 2 }, (evalIt) => {
      evalIt('upper', async ({ run }) => {
        if ((await run('a')) !== 'A') throw new Error('not upper case');
      });
      evalIt.only('focused', () => {});
      evalIt.skip('later', () => {});
    });
    expect(declared.tests.map(({ name, mode }) => [name, mode])).toEqual([
      ['upper', undefined],
      ['focused', 'only'],
      ['later', 'skip'],
    ]);
    expect(await execute('upper')).toBeUndefined();
    expect(lines.info).toEqual(['classify > upper: pass, 2/2 trials passed']);
  });

  it('ends the case in error when a trial set an expected number of assertions, and resets it', async () => {
    describeEval('counted', { task: upper }, (evalIt) => {
      evalIt('a', () => {
        declared.state.expectedAssertionsNumber = 1;
      });
    });
    const error = await execute('a');
    // A refused runner feature is a mistake in the use of the runner: a TypeError.
    expect(error).toBeInstanceOf(TypeError);
    expect(isInfrastructureError(error)).toBe(false);
    expect((error as Error).message).toContain(
      'TypeError: expect.assertions and expect.hasAssertions do not work in an eval test',
    );
    expect(declared.state.expectedAssertionsNumber).toBeNull();
  });

  it('ends the case in error when a trial made a snapshot assertion', async () => {
    declared.state.snapshotState = { added: 0, matched: 2, unmatched: 0, updated: 0 };
    describeEval('snapshots', { task: upper }, (evalIt) => {
      evalIt('a', () => {
        // As `toMatchSnapshot()` does: the snapshot state of the file counts the assertion.
        if (declared.state.snapshotState) declared.state.snapshotState.added += 1;
      });
    });
    const error = await execute('a');
    expect(error).toBeInstanceOf(TypeError);
    expect((error as Error).message).toBe(
      '0/0 trials passed, 1 error, needs 1; TypeError: snapshots do not work in an eval test: each trial asserts on a new output, and the first one that the runner writes becomes the truth; assert on the parts of the output that must hold',
    );
  });
});

describe('the default reporter', () => {
  const single = defineEval({
    name: 'single',
    dataset: { id: 'single', cases: [{ id: 'a', input: 'right' as Step }] },
    task,
    scorers: [exact],
  });
  const upper = async (text: string) => text.toUpperCase();

  /** Runs every declared test, then every closing hook, as Jest does. */
  async function runAll(): Promise<void> {
    for (const test of declared.tests) await test.fn();
    for (const hook of declared.hooks) await hook.fn();
  }

  /** Each file in eval-results/ of the working directory, with the run id of its RunStarted. */
  async function recorded(): Promise<{ file: string; runId: string }[]> {
    const files = existsSync('eval-results') ? (await readdir('eval-results')).sort() : [];
    return Promise.all(
      files.map(async (file) => {
        const [first = ''] = (await readFile(join('eval-results', file), 'utf8')).split('\n');
        return { file, runId: (JSON.parse(first) as RunStarted).runId };
      }),
    );
  }

  it('writes the run of an evalSuite with no reporters to eval-results/<eval name>.<run id>.jsonl', async () => {
    evalSuite(single);
    await runAll();
    const runs = await recorded();
    expect(runs.map(({ file, runId }) => file === `single.${runId}.jsonl`)).toEqual([true]);
  });

  it('writes the run of a describeEval with no reporters there too', async () => {
    describeEval('upper', { task: upper }, (evalIt) => {
      evalIt('a', async ({ run }) => {
        if ((await run('a')) !== 'A') throw new Error('not upper case');
      });
    });
    await runAll();
    const runs = await recorded();
    expect(runs.map(({ file, runId }) => file === `upper.${runId}.jsonl`)).toEqual([true]);
  });

  it('writes one file for each run: two suites of one eval write two files', async () => {
    evalSuite(single, { name: 'single [model a]', labels: { model: 'a' } });
    evalSuite(single, { name: 'single [model b]', labels: { model: 'b' } });
    await runAll();
    const runs = await recorded();
    expect(runs.map(({ file, runId }) => file === `single.${runId}.jsonl`)).toEqual([true, true]);
    expect(runs[0]?.runId).not.toBe(runs[1]?.runId);
  });

  it('writes nothing with reporters: [], and only to the reporters that the options name', async () => {
    const types: string[] = [];
    evalSuite(single, { reporters: [] });
    describeEval(
      'upper',
      { task: upper, reporters: [{ onEvent: ({ type }) => void types.push(type) }] },
      (evalIt) => {
        evalIt('a', async ({ run }) => {
          await run('a');
        });
      },
    );
    await runAll();
    expect(existsSync('eval-results')).toBe(false);
    expect([types[0], types.at(-1)]).toEqual(['RunStarted', 'RunCompleted']);
  });
});
