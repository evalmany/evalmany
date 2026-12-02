import { describe, expect, it, vi } from 'vitest';
import * as suites from '../src/adapter.js';
import type { Reporter, RunResult, SetCheck, TrialkitEvent } from '../src/index.js';
import { startDefinitionRun, startRun } from '../src/run.js';
import { buildSuite } from '../src/suite.js';
import { validate, validateRunOptions } from '../src/validate.js';
import { isolatedTests } from './adapter-support.js';
import { memoryReporter, readSpec, scriptedEval } from './helpers.js';

const forms = ['definition', 'test'] as const;
const outcomes = ['fail', 'error'] as const;
describe('checks whose runner test was filtered out', () => {
  it.each(forms.flatMap((form) => outcomes.map((outcome) => ({ form, outcome }))))(
    '$form reports a check that ended in $outcome when the suite closes',
    async ({ form, outcome }) => {
      const check: SetCheck = {
        name: 'quality floor',
        evaluate: () => {
          if (outcome === 'error') throw Object.assign(new Error('unavailable'), { status: 503 });
          return { value: 0, pass: false, reason: 'below threshold' };
        },
      };
      const suite =
        form === 'definition'
          ? suites.createSuite({ ...scriptedEval({ a: ['pass'] }), checks: [check] })
          : suites.createTestSuite(
              'classify',
              { task: async (input: string) => input, checks: [check] },
              (evalIt) => evalIt('a', () => {}),
            );
      expect(await isolatedTests(suite)[0]?.run()).toMatchObject({ status: 'pass' });
      await expect(suite.close()).rejects.toThrow(`quality floor: ${outcome}`);
    },
  );

  it('does not report a failing check twice when its runner test already reported it', async () => {
    const suite = suites.createSuite({
      ...scriptedEval({ a: ['pass'] }),
      checks: [{ name: 'floor', evaluate: () => ({ value: 0, pass: false }) }],
    });
    const tests = isolatedTests(suite);
    await tests[0]?.run();
    expect(await tests[1]?.run()).toMatchObject({ status: 'fail' });
    await expect(suite.close()).resolves.toBeUndefined();
  });
});

it.each(forms.flatMap((form) => [true, false].map((abort) => ({ form, abort }))))(
  '$form leaves the check failure to close when the waiter is interrupted (signal: $abort)',
  async ({ form, abort }) => {
    const seen = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const memory = memoryReporter();
    const reporter: Reporter = {
      async onEvent(event) {
        await memory.onEvent(event);
        if (event.type === 'CheckCompleted') {
          seen.resolve();
          await release.promise;
        }
      },
    };
    const checks = [
      { name: 'floor', evaluate: () => ({ value: 0, pass: false, reason: 'below threshold' }) },
    ];
    const suite =
      form === 'definition'
        ? suites.createSuite(
            { ...scriptedEval({ a: ['pass'] }), checks },
            { reporters: [reporter] },
          )
        : suites.createTestSuite(
            'classify',
            { task: async (input: string) => input, checks, reporters: [reporter] },
            (evalIt) => evalIt('a', () => {}),
          );
    const stop = new AbortController();
    const tests = isolatedTests(suite);
    expect(await tests[0]?.run()).toMatchObject({ status: 'pass' });
    const checking = tests[1]?.run(stop.signal);
    await seen.promise;
    const closing = abort ? undefined : suite.close();
    if (abort) stop.abort();
    release.resolve();
    await Promise.all([
      expect(checking).resolves.toMatchObject({ status: 'skip' }),
      closing === undefined
        ? Promise.resolve()
        : expect(closing).rejects.toThrow(/^✗ floor: fail — below threshold$/),
    ]);
    if (abort) await expect(suite.close()).rejects.toThrow(/^✗ floor: fail — below threshold$/);
    expect(memory.events.filter(({ type }) => type === 'RunCompleted')).toHaveLength(1);
  },
);

it.each(['case', 'checks'])('skips a fresh %s test when the suite is closed', async (kind) => {
  const reporter = memoryReporter();
  const definition = scriptedEval(
    { a: ['pass'] },
    { checks: [{ name: 'floor', evaluate: () => ({ value: 1, pass: true }) }] },
  );
  const suite = suites.createSuite(definition, { reporters: [reporter] });
  await suite.close();
  try {
    expect(await isolatedTests(suite)[kind === 'case' ? 0 : 1]?.run()).toMatchObject({
      status: 'skip',
    });
    expect(definition.calls.size).toBe(0);
    expect(reporter.events).toEqual([]);
  } finally {
    await suite.close();
  }
});

const reentrantClose = ['filter', 'task'].flatMap((entry) =>
  [0, 1].map((requested) => ({ entry, requested })),
);
it.each(reentrantClose)(
  'stops look-ahead on $entry close for test $requested',
  async ({ entry, requested }) => {
    const filters: string[] = [];
    const tasks: string[] = [];
    let closing: Promise<void> | undefined;
    const suite = suites.createSuite(
      {
        ...scriptedEval({ a: ['pass'], b: ['pass'], c: ['pass'] }),
        task(input: string) {
          tasks.push(input);
          if (entry === 'task') closing = suite.close();
          return input;
        },
      },
      {
        concurrency: 3,
        filter(row) {
          filters.push(row.id);
          if (entry === 'filter') closing = suite.close();
          return true;
        },
      },
    );
    const tests = isolatedTests(suite);
    const report = await tests[requested]?.run();
    if (requested === 1) expect(report).toMatchObject({ status: 'skip' });
    expect(closing).toBeDefined();
    if (entry === 'filter') await expect(closing).rejects.toThrow('no case ran to a verdict');
    else if (requested === 0) {
      expect(report).toMatchObject({ status: 'fail' });
      await expect(closing).resolves.toBeUndefined();
    } else {
      await expect(closing).rejects.toThrow(/a: .*the suite ended/);
      expect(await tests[0]?.run()).toMatchObject({ status: 'skip' });
    }
    expect(filters).toEqual(['a']);
    expect(tasks).toEqual(entry === 'task' ? ['a'] : []);
    expect(await tests[2]?.run()).toMatchObject({ status: 'skip' });
  },
);

it.each(forms.flatMap((form) => [true, false].map((included) => ({ form, included }))))(
  'fails the serial $form case when its filter closes the suite (filter: $included)',
  async ({ form, included }) => {
    const reporter = memoryReporter();
    const task = vi.fn(() => 'a');
    const body = vi.fn();
    const filter = vi.fn(() => {
      closing = suite.close();
      return included;
    });
    let closing: Promise<void> | undefined;
    const suite =
      form === 'definition'
        ? suites.createSuite(
            { ...scriptedEval({ a: ['pass'] }), task },
            { filter, reporters: [reporter] },
          )
        : suites.createTestSuite(
            'serial close',
            { task, filter, reporters: [reporter] },
            (evalIt) => evalIt('a', body),
          );
    const report = await isolatedTests(suite)[0]?.run();
    expect(closing).toBeDefined();
    await expect(closing).resolves.toBeUndefined();
    expect(task).not.toHaveBeenCalled();
    expect(body).not.toHaveBeenCalled();
    expect(filter).toHaveBeenCalledOnce();
    expect(report).toMatchObject({
      status: 'fail',
      case: { outcome: 'error' },
      error: { message: '0/0 trials passed, needs 1; the suite ended' },
    });
    expect(reporter.events.map(({ type }) => type)).toEqual(['RunStarted', 'RunCompleted']);
    const completed = reporter.events.at(-1);
    if (completed?.type !== 'RunCompleted') throw new Error('missing run completion');
    expect(completed.summary.ok).toBe(false);
    expect(completed.summary.stoppedBy).toBeUndefined();
  },
);

it('reports a rejected look-ahead case that closes the suite before its test runs', async () => {
  let closing: Promise<void> | undefined;
  const suite = suites.createSuite(scriptedEval({ a: ['pass'], b: ['pass'] }), {
    concurrency: 2,
    filter() {
      closing = suite.close();
      throw new Error('filter failed during close');
    },
  });
  const tests = isolatedTests(suite);
  expect(await tests[1]?.run()).toMatchObject({ status: 'skip' });
  expect(closing).toBeDefined();
  await expect(closing).rejects.toThrow('a: filter failed during close');
  expect(await tests[0]?.run()).toMatchObject({ status: 'skip' });
});

it('admits a requested case outside the look-ahead window only once', async () => {
  const suite = suites.createSuite(
    scriptedEval({ a: ['pass'], b: ['pass'], c: ['pass'], d: ['pass'] }),
    {
      concurrency: 2,
      filter: (row) => row.id !== 'd',
    },
  );
  const tests = isolatedTests(suite);
  for (const i of [2, 0, 1]) expect(await tests[i]?.run()).toMatchObject({ status: 'pass' });
  expect(await tests[3]?.run()).toMatchObject({ status: 'skip', message: 'filtered out' });
  await expect(suite.close()).resolves.toBeUndefined();
});

const closeFixture = readSpec<{
  caseIds: [string, string];
  lookAhead: { reason: string; outcomes: ('fail' | 'error')[] };
}>('fixtures/suite-close.json');
it.each(
  closeFixture.lookAhead.outcomes.flatMap((outcome) =>
    [false, true].map((reported) => ({ outcome, reported })),
  ),
)(
  'reports a completed look-ahead $outcome only once (test reported: $reported)',
  async ({ outcome, reported }) => {
    const {
      caseIds: [first, second],
      lookAhead,
    } = closeFixture;
    const done = Promise.withResolvers<string>();
    const suite = suites.createSuite(
      {
        ...scriptedEval({ [first]: ['pass'], [second]: ['pass'] }),
        task(input) {
          if (input === second && outcome === 'error')
            throw Object.assign(new Error(lookAhead.reason), { status: 503 });
          return input;
        },
        scorers: [
          {
            name: 'one case fails',
            version: '1',
            score: ({ output }) =>
              output === first
                ? { value: 1, pass: true }
                : { value: 0, pass: false, reason: lookAhead.reason },
          },
        ],
      },
      {
        concurrency: 2,
        reporters: [
          {
            onEvent(event) {
              if (event.type === 'CaseCompleted' && event.caseId === second)
                done.resolve(event.outcome);
            },
          },
        ],
      },
    );
    const tests = isolatedTests(suite);
    expect(await tests[0]?.run()).toMatchObject({ status: 'pass' });
    expect(await done.promise).toBe(outcome);
    if (reported) {
      expect(await tests[1]?.run()).toMatchObject({ status: 'fail' });
      await expect(suite.close()).resolves.toBeUndefined();
    } else {
      await expect(suite.close()).rejects.toThrow(lookAhead.reason);
      expect(await tests[1]?.run()).toMatchObject({ status: 'skip' });
    }
  },
);

it('joins the admitted run when the initializer itself closes the suite', async () => {
  const releaseStart = Promise.withResolvers<void>();
  const draining = Promise.withResolvers<void>();
  const releaseClose = Promise.withResolvers<void>();
  const memory = memoryReporter();
  const reporter = {
    onEvent: memory.onEvent,
    close: vi.fn(async () => {
      draining.resolve();
      await releaseClose.promise;
      throw new Error('cannot close file');
    }),
  };
  const definition = scriptedEval({ a: ['pass'] });
  const runCase = vi.fn(async (): Promise<suites.TestReport> => ({ status: 'pass' }));
  let closing: Promise<void> | undefined;
  const suite: suites.Suite = buildSuite({
    name: definition.name,
    evalName: definition.name,
    cases: definition.dataset.cases,
    caseById: (id) => definition.dataset.cases.find((row) => row.id === id),
    hasChecks: false,
    declared: '',
    async start(signal) {
      closing = suite.close();
      void closing.catch(() => {});
      await releaseStart.promise;
      const options = validateRunOptions({ signal, reporters: [reporter] });
      return startDefinitionRun(definition, validate(definition, options));
    },
    runCase,
  });
  const scheduled = isolatedTests(suite)[0]?.run();
  try {
    releaseStart.resolve();
    expect(await scheduled).toMatchObject({ status: 'skip' });
    await draining.promise;
    expect(runCase).not.toHaveBeenCalled();
    releaseClose.resolve();
    await expect(closing).rejects.toThrow(/^reporter error: Error: cannot close file$/);
    expect(reporter.close).toHaveBeenCalledOnce();
    expect(memory.events.map(({ type }) => type)).toEqual(['RunStarted', 'RunCompleted']);
  } finally {
    releaseClose.resolve();
    await suite.close().catch(() => undefined);
  }
});

it('joins the same test reentered by a payload hook during lazy start', async () => {
  let runAgain: (() => Promise<suites.TestReport>) | undefined;
  let reentered: Promise<suites.TestReport> | undefined;
  const input = {
    toJSON() {
      reentered ??= runAgain?.();
      return 'a';
    },
  };
  const task = vi.fn(() => 'ok');
  const suite = suites.createSuite({
    name: 'reentered during hashing',
    dataset: { cases: [{ id: 'a', input }] },
    task,
    scorers: [{ name: 'score', version: '1', score: () => ({ value: 1, pass: true }) }],
  });
  const [test] = isolatedTests(suite);
  if (test === undefined) throw new Error('missing test');
  runAgain = test.run;
  const first = test.run();
  const [outcome, second] = await Promise.allSettled([first, reentered]);
  await suite.close();
  expect(outcome).toMatchObject({ status: 'fulfilled', value: { status: 'pass' } });
  expect(second).toEqual(outcome);
  expect(reentered).toBe(first);
  expect(task).toHaveBeenCalledOnce();
});

it('publishes the finish promise before a check can reenter it', async () => {
  const events: TrialkitEvent['type'][] = [];
  const reporter = {
    onEvent(event: TrialkitEvent) {
      events.push(event.type);
    },
    close: vi.fn(),
  };
  let reentered: Promise<RunResult> | undefined;
  const evaluate = vi.fn(() => {
    if (evaluate.mock.calls.length === 1) reentered = run.finish();
    return { value: 1, pass: true };
  });
  const definition = scriptedEval({ a: ['pass'] }, { checks: [{ name: 'floor', evaluate }] });
  const run = await startRun(definition, { reporters: [reporter] });
  const [a] = definition.dataset.cases;
  if (a === undefined) throw new Error('missing test case');
  await run.runCase(a);
  const first = run.finish();
  await Promise.all([first, reentered]);
  expect(reentered).toBe(first);
  expect(evaluate).toHaveBeenCalledOnce();
  expect(reporter.close).toHaveBeenCalledOnce();
  expect(events.filter((type) => type === 'RunCompleted')).toHaveLength(1);
});
