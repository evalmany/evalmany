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
} from '@trialkit/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { describeEval, evalSuite } from '../src/index.js';

// A fake node:test. It records what the adapter declares, and the tests below run the callbacks
// with a fake test context. What the tests report is in the core tests
// (packages/core/test/adapter.test.ts), and the contract suite (fixtures/contract) runs the real
// node:test. These tests cover the glue.
interface Declared {
  suites: { name: string; options: unknown }[];
  tests: { name: string; options: unknown; fn: (t: FakeContext) => Promise<void> }[];
  hooks: { options: unknown; fn: () => Promise<void> }[];
}
interface FakeContext {
  signal: AbortSignal;
  skip(message?: string): void;
  diagnostic(message: string): void;
}
const declared = vi.hoisted<Declared>(() => ({ suites: [], tests: [], hooks: [] }));

vi.mock('node:test', () => ({
  describe: (name: string, options: unknown, body: () => void) => {
    declared.suites.push({ name, options });
    body();
  },
  test: (name: string, options: unknown, fn: Declared['tests'][number]['fn']) => {
    declared.tests.push({ name, options, fn });
  },
  after: (fn: () => Promise<void>, options: unknown) => {
    declared.hooks.push({ fn, options });
  },
}));

// A suite with no `reporters` option writes its run to eval-results/ in the working directory, so
// each test runs in a new temporary directory.
const startDir = process.cwd();
let workDir = startDir;

beforeEach(async () => {
  declared.suites.length = 0;
  declared.tests.length = 0;
  declared.hooks.length = 0;
  workDir = await mkdtemp(join(tmpdir(), 'trialkit-node-test-'));
  process.chdir(workDir);
});

afterEach(async () => {
  // As node:test does after the tests of a suite: each closing hook ends its run, and its file closes.
  await Promise.allSettled(declared.hooks.map(({ fn }) => fn()));
  process.chdir(startDir);
  await rm(workDir, { recursive: true, force: true });
});

/**
 * Runs the test with a fake context: what it threw, and the notes that it made. `signal` is the
 * signal of the test: node:test aborts it when it cancels the test.
 */
async function execute(name: string, signal: AbortSignal = new AbortController().signal) {
  const test = declared.tests.find((candidate) => candidate.name === name);
  if (test === undefined) throw new Error(`no test "${name}"`);
  const skipped: string[] = [];
  const diagnostics: string[] = [];
  const t = {
    signal,
    skip: (message = '') => void skipped.push(message),
    diagnostic: (message: string) => void diagnostics.push(message),
  };
  const error = await test.fn(t).then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  return { error, skipped, diagnostics };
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
    expect(declared.suites).toEqual([
      { name: 'outcomes [model a]', options: { concurrency: false } },
    ]);
    expect(declared.tests.map(({ name }) => name)).toEqual([
      ...outcomes.dataset.cases.map(({ id }) => id),
      'set checks',
    ]);
    expect(declared.hooks).toHaveLength(1);
  });

  it('turns off the node:test timeout of each test and of the closing hook', () => {
    evalSuite(outcomes);
    for (const { options } of [...declared.tests, ...declared.hooks]) {
      expect(options).toEqual({ timeout: NO_TIMEOUT });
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

describe('what a test does', () => {
  it('passes a passing case without a note, and fails a failing case and an error case', async () => {
    evalSuite(outcomes);
    expect(await execute('passes')).toEqual({
      error: undefined,
      skipped: [],
      diagnostics: ['1/1 trials passed'],
    });
    expect((await execute('fails')).error).toBeInstanceOf(Error);
    expect(isInfrastructureError((await execute('errors')).error)).toBe(true);
  });

  it('skips the test of a case that did not run, with the reason', async () => {
    evalSuite(outcomes);
    expect((await execute('no-account')).skipped).toEqual(['no account']);
    expect((await execute('known-bug')).skipped).toEqual(['xfail: bug 7']);
    expect((await execute('set checks')).skipped).toEqual([
      expect.stringMatching(/^- all pass: skip — partial: \d of 6/),
    ]);
  });

  it('passes the test of an xpass case, with a diagnostic that says warning', async () => {
    evalSuite(outcomes);
    const { skipped, diagnostics } = await execute('fixed-bug');
    expect(skipped).toEqual([]);
    expect(diagnostics).toEqual(['1/1 trials passed', expect.stringMatching(/^warning: .*bug 8/)]);
  });

  it('passes the signal of the test to the case: aborting the test stops the task, and the case errors', async () => {
    const running = Promise.withResolvers<void>();
    let taskSignal: AbortSignal | undefined;
    evalSuite(
      defineEval({
        name: 'hanging',
        dataset: { id: 'hanging', cases: [{ id: 'hangs', input: 'wrong' as Step }] },
        task: async (_input, ctx) => {
          taskSignal = ctx.signal;
          running.resolve();
          // It never answers: only the signal ends the trial.
          return new Promise<string>(() => {});
        },
        scorers: [exact],
      }),
    );
    const controller = new AbortController();
    const execution = execute('hangs', controller.signal);
    await running.promise;
    expect(taskSignal?.aborted).toBe(false);
    controller.abort();
    const { error } = await execution;
    expect(taskSignal?.aborted).toBe(true);
    expect(isInfrastructureError(error)).toBe(true);
    expect((error as Error).message).toMatch(/^0\/0 trials passed, 1 error, needs 1; AbortError/);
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
    expect((await execute('passes')).error).toBeUndefined();
    await expect(declared.hooks[0]?.fn()).rejects.toThrow('reporter error: Error: disk full');
  });

  it('fails the hook, and not a test, when the token budget stopped the run', async () => {
    evalSuite(outcomes, { tokenBudget: 10 });
    expect((await execute('passes')).error).toBeUndefined();
    // The budget is used up: this case skips, so its test does not fail.
    expect(await execute('fails')).toEqual({
      error: undefined,
      skipped: ['token budget of 10 reached'],
      diagnostics: ['0/0 trials passed'],
    });
    await expect(declared.hooks[0]?.fn()).rejects.toThrow('run stopped early by tokenBudget');
  });
});

describe('describeEval', () => {
  it('declares one test for each it, with only and skip as test options, and shows the trial counts', async () => {
    describeEval(
      'classify',
      { task: async (text: string) => text.toUpperCase(), trials: 2 },
      (evalIt) => {
        evalIt('upper', async ({ run }) => {
          if ((await run('a')) !== 'A') throw new Error('not upper case');
        });
        evalIt.only('focused', () => {});
        evalIt.skip('later', () => {});
      },
    );
    expect(declared.tests.map(({ name, options }) => [name, options])).toEqual([
      ['upper', { timeout: NO_TIMEOUT }],
      ['focused', { timeout: NO_TIMEOUT, only: true }],
      ['later', { timeout: NO_TIMEOUT, skip: true }],
    ]);
    expect(await execute('upper')).toEqual({
      error: undefined,
      skipped: [],
      diagnostics: ['2/2 trials passed'],
    });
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

  /** Runs every declared test with a fake context, then every closing hook, as node:test does. */
  async function runAll(): Promise<void> {
    const t = { signal: new AbortController().signal, skip: () => {}, diagnostic: () => {} };
    for (const test of declared.tests) await test.fn(t);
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
