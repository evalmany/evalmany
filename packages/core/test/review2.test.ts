import { expect, it } from 'vitest';
import type { EvalCase } from '../src/index.js';
import { rate, runEval } from '../src/index.js';
import { startRun } from '../src/run.js';
import { memoryReporter, readSpec } from './helpers.js';

const identity = readSpec<{
  original: EvalCase<string, string>;
  replacements: EvalCase<string, string>[];
  membership: {
    cases: EvalCase<string, string>[];
    appended: EvalCase<string, string>;
    mutations: ('remove' | 'append' | 'reorder')[];
    outcomes: string[];
    counts: Record<string, number>;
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
