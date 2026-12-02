import { expect, it } from 'vitest';
import { createSuite } from '../src/adapter.js';
import { datasetHash } from '../src/hash.js';
import type { EvalCase, EvalDefinition, Scorer, SetCheck } from '../src/index.js';
import { rate, runEval } from '../src/index.js';
import { startRun } from '../src/run.js';
import { isolatedTests } from './adapter-support.js';
import { memoryReporter, readSpec } from './helpers.js';

const identity = readSpec<{
  original: EvalCase<string, string>;
  replacements: EvalCase<string, string>[];
  membership: {
    cases: [EvalCase<string, string>, EvalCase<string, string>];
    appended: EvalCase<string, string>;
    mutations: ('remove' | 'append' | 'reorder')[];
    outcomes: string[];
    counts: Record<string, number>;
  };
  execution: {
    case: EvalCase<string, string>;
    lists: ('scorers' | 'checks')[];
    outcome: 'fail';
  };
}>('fixtures/registered-case.json');

it.each(identity.replacements)(
  'uses the registered case for replacement %j',
  async (replacement) => {
    const inputs: string[] = [];
    const run = await startRun({
      name: 'registered case',
      dataset: { cases: [identity.original] },
      task: (input) => {
        inputs.push(input);
        return 'right';
      },
      scorers: [
        {
          name: 'equals',
          version: '1',
          score: ({ output, evalCase }) => ({
            value: Number(output === evalCase.expected),
            pass: output === evalCase.expected,
          }),
        },
      ],
    });
    const result = await run.runCase(replacement);
    const finished = await run.finish();
    expect(result.outcome).toBe('fail');
    expect(inputs).toEqual(['input']);
    expect(finished.summary.ok).toBe(false);
  },
);

it.each(identity.membership.mutations)(
  'snapshots run membership before caller %s',
  async (mutation) => {
    for (const afterExecution of [false, true]) {
      const cases = [...identity.membership.cases];
      const registered = [...cases];
      const reporter = memoryReporter();
      const run = await startRun(
        {
          name: 'registered membership',
          dataset: { cases },
          task: (input) => input,
          scorers: [
            {
              name: 'equals',
              version: '1',
              score: ({ output, evalCase }) => ({
                value: Number(output === evalCase.expected),
                pass: output === evalCase.expected,
              }),
            },
          ],
          checks: [rate({ name: 'all pass' }).atLeast(1)],
        },
        { reporters: [reporter] },
      );
      if (afterExecution) for (const row of registered) await run.runCase(row);
      if (mutation === 'remove') cases.shift();
      else if (mutation === 'append') cases.push(identity.membership.appended);
      else cases.reverse();
      if (!afterExecution) for (const row of registered) await run.runCase(row);
      await expect(run.runCase(identity.membership.appended)).rejects.toThrow('not in the dataset');
      const result = await run.finish();
      const events = reporter.events.filter((event) => event.type === 'CaseCompleted');
      expect(result.cases.map((row) => row.caseId)).toEqual(registered.map((row) => row.id));
      expect(result.cases.map((row) => row.outcome)).toEqual(identity.membership.outcomes);
      expect(events.map((event) => event.outcome)).toEqual(identity.membership.outcomes);
      expect(result.summary.cases).toEqual(identity.membership.counts);
      expect(result.checks[0]?.outcome).toBe('fail');
      expect(result.summary.ok).toBe(false);
    }
  },
);

it.each(
  [...identity.execution.lists, 'task' as const].flatMap((edit) =>
    ['run', 'suite'].map((mode) => ({ edit, mode })),
  ),
)('uses the original $edit after $mode registration', async ({ edit, mode }) => {
  const evalCase = identity.execution.case;
  const scorers: Scorer<string, string, string>[] = [
    {
      name: 'equals',
      version: '1',
      score: ({ output, evalCase: row }) => ({ value: 0, pass: output === row.expected }),
    },
  ];
  const checks: SetCheck[] = [{ name: 'floor', evaluate: () => ({ value: 0, pass: false }) }];
  const definition: EvalDefinition<string, string, string> = {
    name: 'execution plan',
    dataset: { cases: [evalCase] },
    task: (input) => input,
    scorers,
    checks,
  };
  const reporter = memoryReporter();
  const editDefinition = () => {
    if (edit === 'task') definition.task = () => 'right';
    else if (edit === 'scorers') scorers.length = 0;
    else checks.length = 0;
  };
  if (mode === 'run') {
    const run = await startRun(definition, { reporters: [reporter] });
    editDefinition();
    await run.runCase(evalCase);
    await run.finish();
  } else {
    const suite = createSuite(definition, { reporters: [reporter] });
    try {
      editDefinition();
      for (const test of isolatedTests(suite)) await test.run();
    } finally {
      await suite.close();
    }
  }
  expect(reporter.events.find((event) => event.type === 'CaseCompleted')?.outcome).toBe(
    identity.execution.outcome,
  );
  const trial = reporter.events.find((event) => event.type === 'TrialCompleted');
  expect(trial?.scores[0]).toMatchObject({
    name: 'equals',
    pass: false,
  });
  expect(reporter.events.find((event) => event.type === 'CheckCompleted')).toMatchObject({
    name: 'floor',
    outcome: identity.execution.outcome,
  });
  expect(reporter.events.find((event) => event.type === 'RunCompleted')?.summary.ok).toBe(false);
});

it('dispatches the same membership that was snapshotted before asynchronous hashing', async () => {
  const cases = [...identity.membership.cases];
  const reporter = memoryReporter();
  const pending = runEval(
    {
      name: 'hash membership',
      dataset: { cases },
      task: (input) => input,
      scorers: [
        {
          name: 'equals',
          version: '1',
          score: ({ output, evalCase }) => ({
            value: Number(output === evalCase.expected),
            pass: output === evalCase.expected,
          }),
        },
      ],
    },
    { reporters: [reporter] },
  );
  cases.shift();
  const result = await pending;
  expect(result.cases.map((row) => row.outcome)).toEqual(identity.membership.outcomes);
  expect(result.summary.cases).toEqual(identity.membership.counts);
  const started = reporter.events.find((event) => event.type === 'RunStarted');
  expect(started?.type === 'RunStarted' && started.dataset.size).toBe(2);
});

function registeredDefinition(
  cases: EvalCase<string, string>[],
  task: EvalDefinition<string, string, string>['task'] = (input) => input,
): EvalDefinition<string, string, string> {
  return {
    name: 'registered rows',
    dataset: { cases },
    task,
    scorers: [
      {
        name: 'equals',
        version: '1',
        score: ({ output, evalCase }) => ({
          value: Number(output === evalCase.expected),
          pass: output === evalCase.expected,
        }),
      },
    ],
    checks: [rate({ name: 'all pass' }).atLeast(1)],
  };
}

it('keeps a recorded failure when the caller changes its case ID', async () => {
  const bad = { ...identity.membership.cases[0] };
  const good = { ...identity.membership.cases[1] };
  const reporter = memoryReporter();
  const run = await startRun(registeredDefinition([bad, good]), { reporters: [reporter] });
  await run.runCase(bad);
  await run.runCase(good);
  const ids = [bad.id, good.id];
  bad.id = good.id;

  const result = await run.finish();
  const events = reporter.events.filter((event) => event.type === 'CaseCompleted');
  expect(events.map(({ caseId }) => caseId)).toEqual(ids);
  expect(events.map(({ outcome }) => outcome)).toEqual(identity.membership.outcomes);
  expect(result.cases.map(({ caseId }) => caseId)).toEqual(ids);
  expect(result.cases.map(({ outcome }) => outcome)).toEqual(identity.membership.outcomes);
  expect(result.summary.cases).toEqual(identity.membership.counts);
  expect(result.checks[0]?.outcome).toBe('fail');
  expect(result.summary.ok).toBe(false);
});

it('reports a runtime skip at close even if the caller replaces that row', async () => {
  const [bad, good] = identity.membership.cases;
  const cases = [bad, good];
  const reporter = memoryReporter();
  const suite = createSuite(
    registeredDefinition(cases, (input, ctx) => {
      if (input === bad.input) ctx.skip('no test account');
      return input;
    }),
    { reporters: [reporter] },
  );
  const reports = [];
  for (const test of isolatedTests(suite)) reports.push(await test.run());
  expect(reports.map(({ status }) => status)).toEqual(['skip', 'pass', 'skip']);

  cases[0] = { ...bad, skip: 'caller mark' };
  await expect(suite.close()).rejects.toThrow(/1 of 2 cases skipped while they ran: "bad"/u);
  const completed = reporter.events.find((event) => event.type === 'RunCompleted');
  expect(completed?.summary.ok).toBe(false);
});

it('dispatches only declared rows and marks when look-ahead starts', async () => {
  const [bad, good] = identity.membership.cases;
  const tags = ['registered'];
  const metadata = { version: 1 };
  const first = { ...bad, tags, metadata };
  const cases = [first, { ...good }];
  const seen: unknown[] = [];
  const suite = createSuite(registeredDefinition(cases), {
    concurrency: 2,
    filter: (row) => {
      seen.push({ id: row.id, tags: row.tags, metadata: row.metadata });
      return true;
    },
  });
  expect(seen).toEqual([]);
  first.id = 'renamed';
  tags.push('late');
  metadata.version = 2;
  cases.splice(0, cases.length, identity.membership.appended);

  try {
    const reports = [];
    for (const test of isolatedTests(suite)) reports.push(await test.run());
    expect(reports.map(({ status }) => status)).toEqual(['fail', 'pass', 'fail']);
    expect(seen).toEqual([
      { id: bad.id, tags: ['registered'], metadata: { version: 1 } },
      { id: good.id, tags: undefined, metadata: undefined },
    ]);
  } finally {
    await suite.close();
  }
});

it('validates the same ID and raw marks that it registers', async () => {
  let idReads = 0;
  let skipReads = 0;
  const row = {
    input: 'right',
    expected: 'right',
    get id() {
      return ++idReads === 1 ? 'registered' : '';
    },
    get skip() {
      return ++skipReads === 1 ? 'registered skip' : '';
    },
  };
  const reporter = memoryReporter();
  const good = identity.membership.cases[1];
  const suite = createSuite(registeredDefinition([row, good]), {
    concurrency: 2,
    reporters: [reporter],
  });
  suite.select(['registered', good.id, 'set checks']);
  try {
    const tests = isolatedTests(suite);
    expect(tests.map(({ name }) => name)).toEqual(['registered', 'good', 'set checks']);
    const report = await tests[0]?.run();
    expect(report).toMatchObject({ status: 'skip', message: 'registered skip' });
    await tests[1]?.run();
    const started = reporter.events.find((event) => event.type === 'RunStarted');
    expect(started?.dataset.hash).toBe(
      await datasetHash({
        cases: [
          { id: 'registered', input: 'right', expected: 'right', skip: 'registered skip' },
          good,
        ],
      }),
    );
    expect(idReads).toBe(1);
    expect(skipReads).toBe(1);
  } finally {
    await suite.close();
  }
});
