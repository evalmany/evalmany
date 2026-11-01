import {
  defineEval,
  isInfrastructureError,
  type Reporter,
  rate,
  type Scorer,
  type TrialContext,
} from '@trialkit/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { evalSuite } from '../src/index.js';

// A fake @jest/globals. It records what the adapter declares, and the tests below run the
// callbacks. What the tests report is in the core tests (packages/core/test/adapter.test.ts), and
// the contract suite (fixtures/contract) runs the real Jest. These tests cover the glue.
interface Declared {
  suites: string[];
  tests: { name: string; fn: () => Promise<void>; timeout: number | undefined }[];
  hooks: { fn: () => Promise<void>; timeout: number | undefined }[];
}
const declared = vi.hoisted<Declared>(() => ({ suites: [], tests: [], hooks: [] }));

vi.mock('@jest/globals', () => ({
  describe: (name: string, body: () => void) => {
    declared.suites.push(name);
    body();
  },
  test: (name: string, fn: () => Promise<void>, timeout?: number) => {
    declared.tests.push({ name, fn, timeout });
  },
  afterAll: (fn: () => Promise<void>, timeout?: number) => {
    declared.hooks.push({ fn, timeout });
  },
}));

const lines = { info: [] as string[], warn: [] as string[] };
const subjectCalls: Step[] = [];

beforeEach(() => {
  declared.suites.length = 0;
  declared.tests.length = 0;
  declared.hooks.length = 0;
  lines.info.length = 0;
  lines.warn.length = 0;
  subjectCalls.length = 0;
  vi.spyOn(console, 'info').mockImplementation((line: string) => void lines.info.push(line));
  vi.spyOn(console, 'warn').mockImplementation((line: string) => void lines.warn.push(line));
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** Runs the test: what it threw. The test is run as often as the caller wants, as Jest retries. */
async function execute(name: string): Promise<unknown> {
  const test = declared.tests.find((candidate) => candidate.name === name);
  if (test === undefined) throw new Error(`no test "${name}"`);
  return test.fn().then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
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

async function subject(input: Step, ctx: TrialContext): Promise<string> {
  subjectCalls.push(input);
  if (input === 'throw') throw new Error('boom');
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
  subject,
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
    expect(declared.tests.map(({ name }) => name)).toEqual(['a']);
  });
});

describe('what a test does', () => {
  it('passes a passing case without a note, and fails a failing case and an error case', async () => {
    evalSuite(outcomes);
    expect(await execute('passes')).toBeUndefined();
    expect(lines).toEqual({ info: [], warn: [] });
    expect((await execute('fails')) as Error).toBeInstanceOf(Error);
    expect(isInfrastructureError(await execute('errors'))).toBe(true);
  });

  it('passes the test of a case that did not run, and prints the reason: Jest cannot skip a running test', async () => {
    evalSuite(outcomes);
    expect(await execute('no-account')).toBeUndefined();
    expect(await execute('known-bug')).toBeUndefined();
    expect(await execute('set checks')).toBeUndefined();
    expect(lines.info).toEqual([
      'outcomes > no-account: skipped (no account)',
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
    expect(lines.info).toEqual([]);
  });

  it('runs a case once: a retry of its test reports the first result, also after set checks', async () => {
    evalSuite(outcomes);
    const first = await execute('fails');
    await execute('set checks');
    const retried = await execute('fails');
    expect(subjectCalls).toEqual(['wrong']);
    expect((retried as Error).message).toBe((first as Error).message);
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
    expect(lines.info).toEqual(['outcomes > fails: skipped (token budget of 10 reached)']);
    await expect(declared.hooks[0]?.fn()).rejects.toThrow('run stopped early by tokenBudget');
  });
});
