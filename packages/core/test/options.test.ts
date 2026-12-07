import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  createSuite,
  createTestSuite,
  type Suite,
  type SuiteOptions,
  startRun,
} from '../src/adapter.js';
import {
  type CaseCompleted,
  type CheckCompleted,
  infrastructureError,
  type Reporter,
  type RunOptions,
  rate,
  runEval,
  type SetCheck,
  type StartRunOptions,
  type TrialContext,
  type TrialkitEvent,
} from '../src/index.js';
import { RUN_OPTIONS } from '../src/validate.js';
import { isolatedTests } from './adapter-support.js';
import { memoryReporter, rejectedBy, scriptedEval } from './helpers.js';

// A key that a call does not take was ignored: `trial: 3` (a typo) ran one trial, and
// `evalSuite(definition, { trials: 3 })` ran one trial. Each call refuses such a key when it is
// called, names it, and says where the option belongs or which option the key is close to.

const definition = scriptedEval({ a: ['pass'] });
const task = async (input: string) => input;

/** The options of each call, with keys that TypeScript would refuse: JavaScript or a cast. */
const calls = {
  describeEval: (options: Record<string, unknown>) =>
    createTestSuite('typos', { task, ...options }, (evalIt) => evalIt('a', () => {})),
  evalSuite: (options: Record<string, unknown>) => createSuite(definition, options as SuiteOptions),
  startRun: (options: Record<string, unknown>) => startRun(definition, options as StartRunOptions),
  runEval: (options: Record<string, unknown>) => runEval(definition, options as RunOptions),
};

describe('a key that the call does not take', () => {
  it.each([
    ['describeEval', { trial: 3 }, '"trial" is not an option; did you mean "trials"?'],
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
      '"concurrency" is not an option; use concurrent: true for runner-native concurrency in Vitest or node:test',
    ],
    ['describeEval', { policy: { trials: 3 } }, '"policy" is not an option'],
    [
      'describeEval',
      { signal: new AbortController().signal },
      `"signal" is not an option; the adapter gives each case the abort signal of the runner's test`,
    ],
    ['describeEval', { budget: 10 }, '"budget" is not an option'],
    ['evalSuite', { trials: 3 }, '"trials" is not an option; trials is a field of the definition'],
    [
      'evalSuite',
      { verdict: 'majority' },
      '"verdict" is not an option; verdict is a field of the definition',
    ],
    ['evalSuite', { checks: [] }, '"checks" is not an option; checks is a field of the definition'],
    ['evalSuite', { task }, '"task" is not an option; task is a field of the definition'],
    [
      'evalSuite',
      { retry: 2 },
      '"retry" is not an option; retry a trial that ends in error with errorRetries, a field of the definition',
    ],
    ['evalSuite', { lables: {} }, '"lables" is not an option; did you mean "labels"?'],
    [
      'startRun',
      { concurrency: 2 },
      '"concurrency" is not an option; concurrency is an option of evalSuite and runEval',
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
      '"errorRetries" is not an option; errorRetries is a field of the definition',
    ],
    ['runEval', { filters: () => true }, '"filters" is not an option; did you mean "filter"?'],
  ] as const)('%s refuses %j', async (call, options, text) => {
    const thrown = await rejectedBy(() => calls[call](options));
    expect(thrown).toBeInstanceOf(TypeError);
    expect((thrown as Error).message).toBe(`${call}: ${text}`);
  });

  it.each(Object.keys(calls) as (keyof typeof calls)[])(
    '%s refuses the key also when its value is undefined',
    async (call) => {
      const thrown = await rejectedBy(() => calls[call]({ trial: undefined }));
      expect((thrown as Error).message).toMatch(new RegExp(`^${call}: "trial" is not an option`));
    },
  );

  it.each([1, 'true', null])('refuses concurrent: %j before declaration', (concurrent) => {
    expect(() =>
      createTestSuite('concurrent option', { task, concurrent } as never, () => {
        throw new Error('declaration should not run');
      }),
    ).toThrow(`describeEval: concurrent must be true or false, got ${JSON.stringify(concurrent)}`);
  });

  it.each([
    ['startRun', () => startRun(definition, null as unknown as StartRunOptions)],
    ['runEval', () => runEval(definition, null as unknown as RunOptions)],
    ['evalSuite', () => createSuite(definition, 5 as unknown as SuiteOptions)],
  ] as const)('%s refuses options that are not an object, and names itself', async (name, call) => {
    const thrown = await rejectedBy(call);
    expect(thrown).toBeInstanceOf(TypeError);
    expect((thrown as Error).message).toMatch(
      new RegExp(`^${name}: options must be an object, got `),
    );
  });

  it('takes every option of each call', async () => {
    expect(
      createTestSuite(
        'all options',
        {
          task,
          trials: 1,
          verdict: 'all',
          earlyStop: true,
          errorRetries: 0,
          checks: [],
          name: 'suite',
          reporters: [],
          trialTimeoutMs: 1000,
          labels: {},
          config: { model: 'm' },
          filter: () => true,
          partialChecks: 'skip',
          tokenBudget: 10,
        },
        (evalIt) => evalIt('a', () => {}),
      ).name,
    ).toBe('suite');
    const runOptions = {
      reporters: [],
      trialTimeoutMs: 1000,
      labels: {},
      config: { model: 'm' },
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

type RunOption = (typeof RUN_OPTIONS)[number];

/** What the suite of one eval with the cases `a` and `b` recorded. */
interface Played {
  events: TrialkitEvent[];
  cases: Map<string, CaseCompleted>;
  checks: CheckCompleted[];
  /** The message of the error of `close()`, or `undefined` when it resolved. */
  closed: string | undefined;
}

/** A run option, and what it changes in a suite. */
interface Row {
  options: Partial<Pick<StartRunOptions, RunOption>>;
  /** The task: it gets the case id as its input. Default: it returns `right`. */
  task?: (input: string, ctx: TrialContext) => unknown;
  checks?: SetCheck[];
  /** The tests of the cases that the runner runs. Default: both. */
  run?: readonly string[];
  check(played: Played): void;
}

// The rows that time out wait for a real timer of 20 ms: the limit is what the row tests.
const hang = () => new Promise<never>(() => {});

/** One row for each option of a run, so that an option that a suite drops fails its row. */
const rows: Record<RunOption, Row> = {
  reporters: { options: {}, check: ({ events }) => expect(events[0]?.type).toBe('RunStarted') },
  redact: {
    options: {
      redact: (record) =>
        record.type === 'AttachmentAdded' && record.name === 'run'
          ? { ...record, value: { output: 'redacted' } }
          : record,
    },
    check: ({ events }) =>
      expect(events.filter((event) => event.type === 'AttachmentAdded')).toMatchObject([
        { caseId: 'a', value: { output: 'redacted' } },
        { caseId: 'b', value: { output: 'redacted' } },
      ]),
  },
  trialTimeoutMs: {
    options: { trialTimeoutMs: 20 },
    task: hang,
    run: ['a'],
    check: ({ cases }) =>
      expect(cases.get('a')?.reason).toBe('TimeoutError: trial timed out after 20 ms'),
  },
  runTimeoutMs: {
    options: { runTimeoutMs: 20 },
    task: hang,
    run: ['a'],
    check: ({ closed }) => expect(closed).toContain('run stopped early by runTimeout'),
  },
  maxErrors: {
    options: { maxErrors: 1 },
    task: () => {
      throw infrastructureError('the service is down');
    },
    check: ({ cases }) => expect(cases.get('b')?.reason).toBe('error limit of 1 reached'),
  },
  labels: {
    options: { labels: { model: 'm' } },
    check: ({ events }) => expect(events[0]).toMatchObject({ labels: { model: 'm' } }),
  },
  config: {
    options: { config: { effort: 'low' } },
    check: ({ events }) => expect(events[0]).toMatchObject({ config: { effort: 'low' } }),
  },
  filter: {
    options: { filter: (evalCase) => evalCase.id === 'a' },
    check: ({ cases }) => expect(cases.get('b')?.reason).toBe('filtered out'),
  },
  sample: {
    options: { sample: { cases: 1, seed: 'pr' } },
    check: ({ cases }) => expect([...cases.keys()]).toEqual(['a']),
  },
  partialChecks: {
    options: { partialChecks: 'fail' },
    checks: [rate({ name: 'pass rate' }).atLeast(0.5)],
    run: ['a'],
    check: ({ checks }) => expect(checks[0]?.outcome).toBe('fail'),
  },
  tokenBudget: {
    options: { tokenBudget: 1 },
    task: (input, ctx) => {
      ctx.addUsage({ inputTokens: 5, outputTokens: 0 });
      return input;
    },
    check: ({ cases }) => expect(cases.get('b')?.reason).toBe('token budget of 1 reached'),
  },
};

/** A reporter that keeps the events of the run. */
type Memory = Reporter & { events: TrialkitEvent[] };

const forms = {
  definition: (name: string, row: Row, reporter: Memory): Suite =>
    createSuite(
      {
        name,
        dataset: { cases: ['a', 'b'].map((id) => ({ id, input: id })) },
        task: row.task ?? (() => 'right'),
        scorers: [{ name: 'done', version: '1', score: () => ({ value: 1, pass: true }) }],
        ...(row.checks && { checks: row.checks }),
      },
      { reporters: [reporter], ...row.options },
    ),
  test: (name: string, row: Row, reporter: Memory): Suite =>
    createTestSuite(
      name,
      {
        task: row.task ?? (() => 'right'),
        reporters: [reporter],
        ...row.options,
        ...(row.checks && { checks: row.checks }),
      },
      (evalIt) => {
        for (const id of ['a', 'b']) {
          evalIt(id, async ({ run }) => {
            await run(id);
          });
        }
      },
    ),
};

async function play(suite: Suite, reporter: Memory, row: Row) {
  const run = row.run ?? ['a', 'b'];
  for (const test of isolatedTests(suite)) {
    if (test.name === 'set checks' || run.includes(test.name)) await test.run();
  }
  let closed: string | undefined;
  await suite.close().catch((error: Error) => {
    closed = error.message;
  });
  const { events } = reporter;
  return {
    events,
    cases: new Map(
      events.flatMap((event) => (event.type === 'CaseCompleted' ? [[event.caseId, event]] : [])),
    ),
    checks: events.filter((event) => event.type === 'CheckCompleted'),
    closed,
  } satisfies Played;
}

describe('each option of a run reaches the run of each suite', () => {
  it('has a row for each option', () => {
    expect(Object.keys(rows).sort()).toEqual([...RUN_OPTIONS].sort());
  });

  for (const [form, declare] of Object.entries(forms)) {
    it.each(Object.entries(rows))(`${form}: %s`, async (option, row) => {
      const reporter = memoryReporter();
      row.check(await play(declare(`${form} ${option}`, row, reporter), reporter, row));
    });
  }
});

describe('the option tables of the README', () => {
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8').split('\n');

  /** The names in the first column of the table whose header starts with `header`. */
  function tableNames(header: string): string[] {
    const start = readme.findIndex((line) => line.startsWith(`| ${header}`));
    expect(start).toBeGreaterThan(-1);
    const names: string[] = [];
    for (const line of readme.slice(start + 2)) {
      if (!line.startsWith('|')) break;
      names.push(line.split('|')[1]?.trim().replace(/^`|`$/g, '') ?? '');
    }
    return names.sort();
  }

  it('lists each option of a run, and only those', () => {
    expect(tableNames('`StartRunOptions` / `RunOptions` field')).toEqual(
      [...RUN_OPTIONS, 'signal', 'concurrency'].sort(),
    );
    // SuiteOptions inherits the run table (except `signal`) and lists only the fields it adds.
    expect(tableNames('`SuiteOptions` field')).toEqual(['concurrency', 'name']);
    expect(readme.join('\n')).toContain(
      '`SuiteOptions` inherits all [`StartRunOptions`](#running-and-options) fields except `signal`',
    );
  });
});

it('explains an AbortController and a single reporter instead of printing only {}', async () => {
  await expect(calls.runEval({ signal: new AbortController() })).rejects.toThrow(
    'signal must be an AbortSignal, got an AbortController; pass controller.signal',
  );
  await expect(calls.runEval({ reporters: { onEvent() {} } })).rejects.toThrow(
    'pass an array, such as [reporter]',
  );
});
