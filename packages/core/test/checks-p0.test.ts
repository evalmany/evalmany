import { expect, it } from 'vitest';
import { createSuite } from '../src/adapter.js';
import { rate } from '../src/index.js';
import { execute, partialLine } from './adapter-support.js';
import { memoryReporter, readSpec, type Step, scriptedEval } from './helpers.js';

const sampling = readSpec<{
  trials: number;
  closeProblem: string;
  caseCoverage: { other: string; reason: string; runtimeReason: string };
  rows: { steps: Step[]; errorRetries: number; complete: boolean }[];
}>('fixtures/trial-rate-completeness.json');

const suiteRows = sampling.rows.flatMap((row) =>
  (['all', 'unselected', 'runtime skip'] as const).flatMap((coverage) =>
    [false, true].flatMap((checksStarted) =>
      (['skip', 'fail'] as const).map((partialChecks) => ({
        ...row,
        coverage,
        checksStarted,
        partialChecks,
      })),
    ),
  ),
);

function expectClose(problem: string | undefined, row: (typeof suiteRows)[number]): void {
  const { complete, coverage, checksStarted, partialChecks } = row;
  if (partialChecks === 'fail') {
    if (!checksStarted && (!complete || coverage !== 'all')) {
      expect(problem).toContain('absolute: fail');
    } else {
      expect(problem).toBeUndefined();
    }
    return;
  }
  const { other, runtimeReason } = sampling.caseCoverage;
  const lines: string[] = [];
  if (!complete) lines.push(sampling.closeProblem);
  if (coverage === 'runtime skip') {
    lines.push(partialLine('1 of 2', `"${other}" (${runtimeReason})`));
  }
  expect(problem).toBe(lines.join('\n') || undefined);
}

it.each(suiteRows)(
  'reports $steps, coverage $coverage, checks selected $checksStarted, partialChecks $partialChecks',
  async (row) => {
    const { coverage, checksStarted, partialChecks } = row;
    const reporter = memoryReporter();
    const { other, reason } = sampling.caseCoverage;
    const casePartial = coverage !== 'all';
    const cases = casePartial ? { a: row.steps, [other]: ['skip' as const] } : { a: row.steps };
    const checkPartial = casePartial || !row.complete;
    const suite = createSuite(
      scriptedEval(cases, {
        trials: sampling.trials,
        verdict: { atLeast: 1 },
        earlyStop: false,
        errorRetries: row.errorRetries,
        checks: [rate({ name: 'absolute', over: 'trials' }).atLeast(1)],
      }),
      { partialChecks, reporters: [reporter] },
    );
    expect((await execute(suite, 'a')).report?.status).toBe('pass');
    if (coverage === 'runtime skip') {
      expect((await execute(suite, other)).report?.status).toBe('skip');
    }
    if (checksStarted) {
      const report = await execute(suite, 'set checks');
      expect(report.report?.status ?? 'fail').toBe(checkPartial ? partialChecks : 'pass');
    }
    const problem = await suite.close().then(
      () => undefined,
      (error: Error) => error.message,
    );
    expectClose(problem, row);
    if (casePartial) {
      const check = reporter.events.find((event) => event.type === 'CheckCompleted');
      expect(check?.reason).toBe(reason);
      expect(check?.data).toBeUndefined();
    }
    const completed = reporter.events.find((event) => event.type === 'RunCompleted');
    const ok =
      row.complete && coverage !== 'runtime skip' && !(casePartial && partialChecks === 'fail');
    expect(completed?.summary.ok).toBe(ok);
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
