import { describe, expect, it } from 'vitest';
import { createSuite, createTestSuite } from '../src/adapter.js';
import { isMisuse } from '../src/errors.js';
import {
  type CaseResult,
  mean,
  rate,
  runEval,
  type Scorer,
  type SetCheck,
  tag,
} from '../src/index.js';
import { readSpec, type Step, scriptedEval } from './helpers.js';

interface Trial {
  outcome: 'pass' | 'fail' | 'error';
  scores: { name: string; value: number }[];
}

interface Case {
  outcome: 'pass' | 'fail';
  trials: Trial[];
}

const fixture = readSpec<{
  name: string;
  rows: {
    why: string;
    scorer: string;
    threshold: number;
    cases: Case[];
    expected: { pass: boolean; value: number; reason: string; data: unknown };
  }[];
  errors: { why: string; scorer: string; cases: Case[]; message: string }[];
  runs: {
    why: string;
    scripts: Record<string, Step[]>;
    tags: Record<string, string[]>;
    xfail: string[];
    where: string;
    partialChecks: ('skip' | 'fail')[];
    filter?: string[];
    expected: { outcome: string; reason: string; ok?: boolean };
  }[];
}>('fixtures/mean-check.json');

function resultsOf(cases: Case[]): CaseResult[] {
  return cases.map(({ outcome, trials }, index) => ({
    caseId: `c${index}`,
    tags: [],
    outcome,
    trials: trials.map((trial, at) => ({
      trial: at + 1,
      outcome: trial.outcome,
      scores: trial.scores.map((score) => ({ ...score, version: '1', pass: true })),
      durationMs: 0,
      attachments: [],
    })),
    passes: trials.filter((trial) => trial.outcome === 'pass').length,
    failures: trials.filter((trial) => trial.outcome === 'fail').length,
    errors: trials.filter((trial) => trial.outcome === 'error').length,
  }));
}

/** A scorer whose value is 1 for a right answer and 0.5 for a wrong one. */
const quality: Scorer<string, string, string> = {
  name: 'quality',
  version: '1',
  score: ({ output }) => ({ value: output === 'right' ? 1 : 0.5, pass: true }),
};

const fixedTrials = { scorers: [quality], trials: 2, earlyStop: false } as const;

describe('mean', () => {
  it.each(fixture.rows)('$why', ({ scorer, threshold, cases, expected }) => {
    const check = mean({ name: fixture.name, scorer }).atLeast(threshold);
    expect(check.evaluate(resultsOf(cases))).toEqual(expected);
  });

  it.each(fixture.errors)('ends in a misuse error when $why', ({ scorer, cases, message }) => {
    const check = mean({ name: fixture.name, scorer }).atLeast(0.5);
    let thrown: unknown;
    try {
      check.evaluate(resultsOf(cases));
    } catch (error) {
      thrown = error;
    }
    expect((thrown as Error).message).toBe(message);
    expect(isMisuse(thrown)).toBe(true);
  });

  it.each(
    fixture.runs.flatMap((run) =>
      run.partialChecks.map((partialChecks) => ({ ...run, partialChecks })),
    ),
  )(
    'ends as the shared run says when $why (partialChecks $partialChecks)',
    async ({ scripts, tags, xfail, where, filter, partialChecks, expected }) => {
      const definition = scriptedEval(scripts, {
        scorers: [quality],
        checks: [mean({ name: fixture.name, scorer: 'quality', where: tag(where) }).atLeast(0.5)],
      });
      const cases = definition.dataset.cases.map((c) => ({
        ...c,
        tags: tags[c.id] ?? [],
        ...(xfail.includes(c.id) && { xfail: 'known' }),
      }));
      const result = await runEval(
        { ...definition, dataset: { id: 'tagged', cases } },
        { partialChecks, ...(filter && { filter: (c: { id: string }) => filter.includes(c.id) }) },
      );
      expect(result.checks[0]).toMatchObject({
        outcome: expected.outcome,
        reason: expected.reason,
      });
      if (expected.ok !== undefined) expect(result.summary.ok).toBe(expected.ok);
    },
  );

  it('gates the mean of a scorer in a run, over the cases that where selects', async () => {
    const definition = scriptedEval(
      { a: ['pass', 'fail'], b: ['pass', 'pass'], c: ['fail', 'fail'] },
      {
        ...fixedTrials,
        verdict: { atLeast: 1 },
        checks: [
          mean({ name: 'ab', scorer: 'quality', where: (c) => c.id !== 'c' }).atLeast(0.875),
          mean({ name: 'all', scorer: 'quality' }).atLeast(0.875),
        ],
      },
    );
    const { checks } = await runEval(definition);
    expect(checks.map(({ name, outcome }) => [name, outcome])).toEqual([
      ['ab', 'pass'],
      ['all', 'fail'],
    ]);
    expect(checks[0]).toMatchObject({
      value: 0.875,
      reason: 'mean quality 87.5% (n=4); needs ≥ 87.5%',
      data: { mean: 0.875, n: 4, threshold: 0.875 },
    });
    expect(checks[1]?.reason).toBe('mean quality 75.0% (n=6); needs ≥ 87.5%');
  });

  it('ends in error when a trial has no score, because the task threw', async () => {
    const definition = scriptedEval(
      { a: ['pass', 'throw'] },
      {
        ...fixedTrials,
        verdict: { atLeast: 1 },
        checks: [mean({ name: 'm', scorer: 'quality' }).atLeast(0.5)],
      },
    );
    const { checks } = await runEval(definition);
    expect(checks[0]).toMatchObject({ outcome: 'error', errorClass: 'misuse' });
    expect(checks[0]?.reason).toContain(
      '1 of 2 counted trials have no score from scorer "quality"',
    );
  });

  it('ends in error when no case matches', async () => {
    const definition = scriptedEval(
      { a: ['pass'] },
      {
        scorers: [quality],
        checks: [mean({ name: 'm', scorer: 'quality', where: tag('x') }).atLeast(0)],
      },
    );
    expect((await runEval(definition)).checks[0]).toMatchObject({
      outcome: 'error',
      reason: 'no cases match',
    });
  });

  it('is refused at declaration under early stop with more than one trial', async () => {
    const check = mean({ name: 'm', scorer: 'quality' }).atLeast(0.5);
    const definition = scriptedEval(
      { a: ['pass', 'pass'] },
      { scorers: [quality], trials: 2, checks: [check] },
    );
    const refusal = /"m": mean needs fixed trials.*earlyStop true.*trials 2/;
    await expect(runEval(definition)).rejects.toThrow(refusal);
    expect(() => createSuite(definition)).toThrow(refusal);
    expect(() =>
      createTestSuite(
        'x',
        { task: (input: string) => input, trials: 2, checks: [check] },
        () => {},
      ),
    ).toThrow(refusal);
    const fixed = scriptedEval({ a: ['pass', 'pass'] }, { ...fixedTrials, checks: [check] });
    expect((await runEval(fixed)).checks[0]?.outcome).toBe('pass');
  });

  it('keeps the early-stop refusal when a check is copied', async () => {
    const copied = { ...mean({ name: 'm', scorer: 'quality' }).atLeast(0.5), name: 'copied' };
    const definition = scriptedEval(
      { a: ['pass', 'pass'] },
      { scorers: [quality], trials: 2, checks: [copied] },
    );
    await expect(runEval(definition)).rejects.toThrow(/"copied": mean needs fixed trials/);
  });

  it('skips a check over a short trial sample, as a trial rate does', async () => {
    const definition = scriptedEval(
      { a: ['pass', 'error'] },
      {
        ...fixedTrials,
        verdict: { atLeast: 1 },
        checks: [mean({ name: 'm', scorer: 'quality' }).atLeast(0.5)],
      },
    );
    expect((await runEval(definition)).checks[0]).toMatchObject({
      outcome: 'skip',
      reason: 'partial: 1 of 2 trials ran',
    });
  });

  it('refuses a bad option when it is built', () => {
    const build = (options: object): SetCheck => mean(options as never).atLeast(0.5);
    expect(() => build({ name: '', scorer: 'q' })).toThrow(TypeError);
    expect(() => build({ name: 'm' })).toThrow(
      'mean: scorer must be a non-empty string, got undefined',
    );
    expect(() => build({ name: 'm', scorer: '' })).toThrow(TypeError);
    expect(() => build({ name: 'm', scorer: 'q', where: 'x' })).toThrow(TypeError);
    expect(() => build({ name: 'm', scorer: 'q', over: 'trials' })).toThrow(
      'mean: "over" is not an option',
    );
    for (const threshold of [1.1, -0.1, Number.NaN, '0.5']) {
      expect(() => mean({ name: 'm', scorer: 'q' }).atLeast(threshold as number)).toThrow(
        /mean "m": threshold must be from 0 to 1, got/,
      );
    }
    expect(mean({ name: 'm', scorer: 'q' }).atLeast(0).name).toBe('m');
    expect(() => rate({ name: 'r', over: 'trials' }).atLeast(1)).not.toThrow();
  });
});
