import { describe, expect, it } from 'vitest';
import { createSuite, createTestSuite, type SuiteOptions } from '../src/adapter.js';
import { type RunOptions, runEval, type StartRunOptions, startRun } from '../src/index.js';
import { scriptedEval } from './helpers.js';

// A key that a call does not take was ignored: `attempt: 3` (a typo) ran one attempt, and
// `evalSuite(definition, { attempts: 3 })` ran one trial. Each call refuses such a key when it is
// called, names it, and says where the option belongs or which option the key is close to.

const definition = scriptedEval({ a: ['pass'] });
const task = async (input: string) => input;

/** What the call throws, also when it returns a promise that rejects. */
async function errorOf(call: () => unknown): Promise<unknown> {
  try {
    await call();
  } catch (error) {
    return error;
  }
  return undefined;
}

/** The options of each call, with keys that TypeScript would refuse: JavaScript or a cast. */
const calls = {
  describeEval: (options: Record<string, unknown>) =>
    createTestSuite('typos', { task, ...options }, (it) => it('a', () => {})),
  evalSuite: (options: Record<string, unknown>) => createSuite(definition, options as SuiteOptions),
  startRun: (options: Record<string, unknown>) => startRun(definition, options as StartRunOptions),
  runEval: (options: Record<string, unknown>) => runEval(definition, options as RunOptions),
};

describe('a key that the call does not take', () => {
  it.each([
    ['describeEval', { attempt: 3 }, '"attempt" is not an option; did you mean "attempts"?'],
    ['describeEval', { verdicts: 'all' }, '"verdicts" is not an option; did you mean "verdict"?'],
    [
      'describeEval',
      { earlystop: false },
      '"earlystop" is not an option; did you mean "earlyStop"?',
    ],
    ['describeEval', { report: [] }, '"report" is not an option; did you mean "reporters"?'],
    [
      'describeEval',
      { trialTimeout: 9 },
      '"trialTimeout" is not an option; did you mean "trialTimeoutMs"?',
    ],
    [
      'describeEval',
      { timeout: 5000 },
      '"timeout" is not an option; limit each trial with trialTimeoutMs',
    ],
    [
      'describeEval',
      { retries: 2 },
      '"retries" is not an option; retry a trial that ends in error with errorRetries',
    ],
    [
      'describeEval',
      { concurrency: 4 },
      '"concurrency" is not an option; the cases of a suite run one after another: concurrency is an option of runEval',
    ],
    [
      'describeEval',
      { policy: { attempts: 3 } },
      '"policy" is not an option; give attempts, verdict, earlyStop and errorRetries as options of describeEval',
    ],
    [
      'describeEval',
      { signal: new AbortController().signal },
      `"signal" is not an option; the adapter gives each case the abort signal of the runner's test`,
    ],
    ['describeEval', { budget: 10 }, '"budget" is not an option'],
    [
      'evalSuite',
      { attempts: 3 },
      '"attempts" is not an option; set attempts in the policy of the definition (definition.policy)',
    ],
    [
      'evalSuite',
      { verdict: 'majority' },
      '"verdict" is not an option; set verdict in the policy of the definition (definition.policy)',
    ],
    ['evalSuite', { checks: [] }, '"checks" is not an option; checks is a field of the definition'],
    ['evalSuite', { task }, '"task" is not an option; task is a field of the definition'],
    [
      'evalSuite',
      { retry: 2 },
      '"retry" is not an option; retry a trial that ends in error with errorRetries in the policy of the definition (definition.policy)',
    ],
    ['evalSuite', { lables: {} }, '"lables" is not an option; did you mean "labels"?'],
    [
      'startRun',
      { concurrency: 2 },
      '"concurrency" is not an option; the cases of a suite run one after another: concurrency is an option of runEval',
    ],
    [
      'startRun',
      { name: 'x' },
      '"name" is not an option; the name of the eval is a field of the definition',
    ],
    ['runEval', { concurency: 2 }, '"concurency" is not an option; did you mean "concurrency"?'],
    [
      'runEval',
      { errorRetries: 1 },
      '"errorRetries" is not an option; set errorRetries in the policy of the definition (definition.policy)',
    ],
    ['runEval', { filters: () => true }, '"filters" is not an option; did you mean "filter"?'],
  ] as const)('%s refuses %j', async (call, options, text) => {
    const thrown = await errorOf(() => calls[call](options));
    expect(thrown).toBeInstanceOf(TypeError);
    expect((thrown as Error).message).toBe(`${call}: ${text}`);
  });

  it.each(Object.keys(calls) as (keyof typeof calls)[])(
    '%s refuses the key also when its value is undefined',
    async (call) => {
      const thrown = await errorOf(() => calls[call]({ attempt: undefined }));
      expect((thrown as Error).message).toMatch(new RegExp(`^${call}: "attempt" is not an option`));
    },
  );

  it.each([
    ['startRun', () => startRun(definition, null as unknown as StartRunOptions)],
    ['runEval', () => runEval(definition, null as unknown as RunOptions)],
    ['evalSuite', () => createSuite(definition, 5 as unknown as SuiteOptions)],
  ] as const)('%s refuses options that are not an object', async (_, call) => {
    const thrown = await errorOf(call);
    expect(thrown).toBeInstanceOf(TypeError);
    expect((thrown as Error).message).toMatch(/^options must be an object, got /);
  });

  it('takes every option of each call', async () => {
    expect(
      createTestSuite(
        'all options',
        {
          task,
          attempts: 1,
          verdict: 'all',
          earlyStop: true,
          errorRetries: 0,
          checks: [],
          name: 'suite',
          reporters: [],
          trialTimeoutMs: 1000,
          labels: {},
          filter: () => true,
          partialChecks: 'skip',
          tokenBudget: 10,
        },
        (it) => it('a', () => {}),
      ).name,
    ).toBe('suite');
    const runOptions = {
      reporters: [],
      trialTimeoutMs: 1000,
      labels: {},
      filter: () => true,
      partialChecks: 'skip',
      tokenBudget: 10,
    } as const;
    expect(createSuite(definition, { ...runOptions, name: 'suite' }).name).toBe('suite');
    const signal = new AbortController().signal;
    await expect(startRun(definition, { ...runOptions, signal })).resolves.toBeDefined();
    const result = await runEval(definition, { ...runOptions, signal, concurrency: 2 });
    expect(result.summary.ok).toBe(true);
  });
});
