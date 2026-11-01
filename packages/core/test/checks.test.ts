import { describe, expect, it } from 'vitest';
import { type EvalDefinition, rate, runEval, startRun, tag } from '../src/index.js';
import { type Step, scriptedEval } from './helpers.js';

function taggedEval(
  scripts: Record<string, Step[]>,
  tags: Record<string, string[]>,
  overrides: Partial<EvalDefinition<string, string, string>> = {},
) {
  const definition = scriptedEval(scripts, overrides);
  const cases = definition.dataset.cases.map((c) => ({ ...c, tags: tags[c.id] ?? [] }));
  return { ...definition, dataset: { id: 'tagged', cases } };
}

const regressions = rate({ name: 'regressions', where: tag('regression') });

describe('set checks', () => {
  it('passes or fails on the rate of the covered cases', async () => {
    const definition = taggedEval(
      { a: ['pass'], b: ['pass'], c: ['fail'] },
      { a: ['regression'], b: ['regression'], c: ['other'] },
      { checks: [regressions.atLeast(1), rate({ name: 'all' }).atLeast(0.9)] },
    );
    const { checks } = await runEval(definition);
    expect(checks.map((c) => [c.name, c.outcome])).toEqual([
      ['regressions', 'pass'],
      ['all', 'fail'],
    ]);
    expect(checks[1]?.reason).toBe('2/3 cases passed (66.7%, 95% CI 20.8%–93.9%); needs ≥ 90.0%');
  });

  it('skips a check when some covered cases did not run, or fails it with partialChecks', async () => {
    const definition = taggedEval(
      { a: ['pass'], b: ['pass'] },
      {},
      { checks: [rate({ name: 'all' }).atLeast(1)] },
    );
    const filter = (c: { id: string }) => c.id === 'a';
    const skipped = await runEval(definition, { filter });
    expect(skipped.checks[0]).toMatchObject({
      outcome: 'skip',
      reason: 'partial: 1 of 2 cases ran',
    });
    const failed = await runEval(definition, { filter, partialChecks: 'fail' });
    expect(failed.checks[0]).toMatchObject({
      outcome: 'fail',
      reason: 'partial: 1 of 2 cases ran',
    });
  });

  it('skips a check when a runner ran only some cases', async () => {
    const definition = taggedEval(
      { a: ['pass'], b: ['pass'] },
      {},
      { checks: [rate({ name: 'all' }).atLeast(1)] },
    );
    const run = await startRun(definition);
    const [first] = definition.dataset.cases;
    if (first) await run.runCase(first);
    expect((await run.finish()).checks[0]?.outcome).toBe('skip');
  });

  it('ends in error when a covered case errored or no case matches', async () => {
    const definition = taggedEval(
      { a: ['pass'], b: ['error'] },
      {},
      {
        checks: [
          rate({ name: 'all' }).atLeast(0.5),
          rate({ name: 'none', where: tag('missing') }).atLeast(1),
        ],
      },
    );
    const { checks } = await runEval(definition);
    expect(checks.map((c) => [c.outcome, c.reason])).toEqual([
      ['error', '1 of 2 cases errored'],
      ['error', 'no cases match'],
    ]);
  });

  it('skips a check whose covered cases are all xfail or xpass', async () => {
    const definition = scriptedEval(
      { known: ['fail'], fixed: ['pass'] },
      { checks: [rate({ name: 'all' }).atLeast(1)] },
    );
    const cases = definition.dataset.cases.map((c) => ({ ...c, xfail: 'bug 7' }));
    const { checks } = await runEval({ ...definition, dataset: { id: 'x', cases } });
    expect(checks[0]).toMatchObject({
      outcome: 'skip',
      reason: 'every covered case is xfail or xpass',
    });
  });

  it('leaves xfail and xpass cases out of the rate', async () => {
    const definition = scriptedEval(
      { a: ['pass'], b: ['fail'] },
      { checks: [rate({ name: 'all' }).atLeast(1)] },
    );
    const cases = definition.dataset.cases.map((c) =>
      c.id === 'b' ? { ...c, xfail: 'known' } : c,
    );
    const { checks } = await runEval({ ...definition, dataset: { id: 'x', cases } });
    expect(checks[0]).toMatchObject({ outcome: 'pass', value: 1 });
  });

  it('can rate trials instead of cases', async () => {
    const definition = scriptedEval(
      { a: ['pass', 'fail', 'pass'] },
      {
        policy: { attempts: 3, verdict: 'majority', earlyStop: false },
        checks: [rate({ name: 'trials', over: 'trials' }).atLeast(0.6)],
      },
    );
    const { checks } = await runEval(definition);
    expect(checks[0]).toMatchObject({ outcome: 'pass', data: { passes: 2, n: 3 } });
  });

  it('rejects a threshold outside 0..1', () => {
    expect(() => rate({ name: 'x' }).atLeast(95)).toThrow(RangeError);
  });
});
