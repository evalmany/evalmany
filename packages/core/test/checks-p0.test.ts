import { expect, it } from 'vitest';
import { rate } from '../src/index.js';
import { createSuite, execute } from './adapter-support.js';
import { memoryReporter, readSpec, type Step, scriptedEval } from './helpers.js';

const sampling = readSpec<{
  trials: number;
  closeProblem: string;
  rows: { steps: Step[]; errorRetries: number; complete: boolean }[];
}>('fixtures/trial-rate-completeness.json');

const suiteRows = sampling.rows.flatMap((row) =>
  [false, true].flatMap((checksStarted) =>
    (['skip', 'fail'] as const).map((partialChecks) => ({ ...row, checksStarted, partialChecks })),
  ),
);

it.each(suiteRows)(
  'reports incomplete samples: $steps, checks selected $checksStarted, partialChecks $partialChecks',
  async ({ checksStarted, partialChecks, ...row }) => {
    const reporter = memoryReporter();
    const suite = createSuite(
      scriptedEval(
        { a: row.steps },
        {
          trials: sampling.trials,
          verdict: { atLeast: 1 },
          earlyStop: false,
          errorRetries: row.errorRetries,
          checks: [rate({ name: 'absolute', over: 'trials' }).atLeast(1)],
        },
      ),
      { partialChecks, reporters: [reporter] },
    );
    expect((await execute(suite, 'a')).report?.status).toBe('pass');
    if (checksStarted) {
      const report = await execute(suite, 'set checks');
      expect(report.report?.status ?? 'fail').toBe(row.complete ? 'pass' : partialChecks);
    }
    const problem = await suite.close().then(
      () => undefined,
      (error: Error) => error.message,
    );
    if (row.complete || (checksStarted && partialChecks === 'fail')) {
      expect(problem).toBeUndefined();
    } else {
      expect(problem).toContain(
        partialChecks === 'skip' ? sampling.closeProblem : 'absolute: fail',
      );
    }
    const completed = reporter.events.find((event) => event.type === 'RunCompleted');
    expect(completed?.type === 'RunCompleted' && completed.summary.ok).toBe(row.complete);
  },
);

it('does not diagnose an incomplete trial sample when the case test was not selected', async () => {
  const suite = createSuite(
    scriptedEval(
      { a: ['pass', 'skip'] },
      {
        trials: sampling.trials,
        verdict: { atLeast: 1 },
        earlyStop: false,
        checks: [rate({ name: 'absolute', over: 'trials' }).atLeast(1)],
      },
    ),
  );
  expect((await execute(suite, 'set checks')).report?.status).toBe('skip');
  await expect(suite.close()).resolves.toBeUndefined();
});
