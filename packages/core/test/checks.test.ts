import { describe, expect, it } from 'vitest';
import { createSuite, createTestSuite, startRun } from '../src/adapter.js';
import {
  type CasePredicate,
  type EvalDefinition,
  type RateOptions,
  rate,
  runEval,
  type ScoreValue,
  type SetCheck,
  tag,
} from '../src/index.js';
import { memoryReporter, type Step, scriptedEval } from './helpers.js';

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
    // A new definition for each run: one run uses up the script of each case.
    const definition = () =>
      taggedEval({ a: ['pass'], b: ['pass'] }, {}, { checks: [rate({ name: 'all' }).atLeast(1)] });
    const filter = (c: { id: string }) => c.id === 'a';
    const skipped = await runEval(definition(), { filter });
    expect(skipped.checks[0]).toMatchObject({
      outcome: 'skip',
      reason: 'partial: 1 of 2 cases ran',
    });
    const failed = await runEval(definition(), { filter, partialChecks: 'fail' });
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
        trials: 3,
        verdict: 'majority',
        earlyStop: false,
        checks: [rate({ name: 'trials', over: 'trials' }).atLeast(0.6)],
      },
    );
    const { checks } = await runEval(definition);
    expect(checks[0]).toMatchObject({ outcome: 'pass', data: { passes: 2, n: 3 } });
  });

  it('compares the current rate with a baseline interval rather than a fixed threshold', async () => {
    const baseline = { passes: 20, n: 20 };
    const run = async (passes: number) => {
      const scripts: Record<string, Step[]> = {};
      for (let index = 0; index < 20; index++) {
        scripts[String(index)] = [index < passes ? 'pass' : 'fail'];
      }
      return runEval(
        scriptedEval(scripts, {
          checks: [rate({ name: 'baseline' }).notWorseThan(baseline)],
        }),
      );
    };
    const near = (await run(18)).checks[0];
    expect(near).toMatchObject({ outcome: 'pass', data: { passes: 18, n: 20, baseline } });
    const collapsed = (await run(0)).checks[0];
    expect(collapsed).toMatchObject({ outcome: 'fail', data: { passes: 0, n: 20, baseline } });
    expect(collapsed?.reason).toContain('change 95% CI');
  });

  it('rejects invalid baseline counts when the check is built', () => {
    for (const baseline of [
      null,
      {},
      { passes: -1, n: 2 },
      { passes: 3, n: 2 },
      { passes: 0, n: 0 },
      { passes: 1.5, n: 2 },
      { passes: NaN, n: 2 },
    ]) {
      expect(() =>
        rate({ name: 'x' }).notWorseThan(baseline as { passes: number; n: number }),
      ).toThrow(/baseline/);
    }
  });

  it('rejects trial-rate checks with multi-trial early stop at declaration', async () => {
    for (const check of [
      rate({ name: 'trials', over: 'trials' }).atLeast(0.5),
      rate({ name: 'trials', over: 'trials' }).notWorseThan({ passes: 1, n: 1 }),
    ]) {
      const definition = scriptedEval({ a: ['pass', 'pass'] }, { trials: 2, checks: [check] });
      await expect(runEval(definition)).rejects.toThrow(/over 'trials'.*earlyStop true.*trials 2/);
      expect(() => createSuite(definition)).toThrow(/over 'trials'.*earlyStop true.*trials 2/);
      expect(() =>
        createTestSuite(
          'x',
          { task: (input: string) => input, trials: 2, checks: [check] },
          () => {},
        ),
      ).toThrow(/over 'trials'.*earlyStop true.*trials 2/);
      const fixed = scriptedEval(
        { a: ['pass', 'pass'] },
        { trials: 2, earlyStop: false, checks: [check] },
      );
      expect((await runEval(fixed)).checks[0]?.outcome).toBe('pass');
      const single = scriptedEval({ a: ['pass'] }, { trials: 1, checks: [check] });
      expect((await runEval(single)).checks[0]?.outcome).toBe('pass');
    }
  });

  it('keeps the early-stop guard when a rate check is copied', async () => {
    const original = rate({ name: 'trials', over: 'trials' }).atLeast(0.5);
    const copied = { ...original, name: 'copied' };
    const definition = scriptedEval({ a: ['pass', 'pass'] }, { trials: 2, checks: [copied] });
    await expect(runEval(definition)).rejects.toThrow(/copied.*over 'trials'.*earlyStop true/);
  });

  it('rejects a threshold outside 0..1, and accepts both ends', () => {
    for (const threshold of [95, 1.1, -0.1, Number.NaN, '0.5']) {
      // TypeScript refuses a string, so cast, as JavaScript would not.
      expect(() => rate({ name: 'x' }).atLeast(threshold as number)).toThrow(RangeError);
    }
    for (const threshold of [0, 1]) {
      expect(rate({ name: 'x' }).atLeast(threshold).name).toBe('x');
    }
  });

  it('says partial before it looks at an errored case, for both values of partialChecks', async () => {
    for (const partialChecks of ['skip', 'fail'] as const) {
      // A new definition each time: the script of each case is used up by one run.
      const definition = taggedEval(
        { a: ['pass'], b: ['error'], c: ['pass'] },
        {},
        { checks: [rate({ name: 'all' }).atLeast(1)] },
      );
      const { checks } = await runEval(definition, {
        partialChecks,
        filter: ({ id }) => id !== 'c',
      });
      expect(checks[0]).toMatchObject({
        outcome: partialChecks,
        reason: 'partial: 2 of 3 cases ran',
      });
    }
  });

  it('never calls where for a case with a skip mark', async () => {
    const asked: string[] = [];
    const where: CasePredicate = ({ id }) => {
      asked.push(id);
      return true;
    };
    const definition = scriptedEval(
      { ran: ['pass'], marked: ['pass'] },
      { checks: [rate({ name: 'all', where }).atLeast(1)] },
    );
    const cases = definition.dataset.cases.map((c) =>
      c.id === 'marked' ? { ...c, skip: 'later' } : c,
    );
    const { checks } = await runEval({ ...definition, dataset: { id: 'x', cases } });
    expect(asked).toEqual(['ran']);
    expect(checks[0]?.outcome).toBe('pass');
  });

  it.each([
    ['trial', '"trial"'],
    ['', '""'],
    [null, 'null'],
    [1, '1'],
    [{}, '{}'],
  ])('rejects over %j when rate() is called, with a RangeError', (over, text) => {
    // TypeScript forbids these values, so cast: JavaScript code can pass anything.
    const options = { name: 'x', over } as unknown as RateOptions;
    expect(() => rate(options)).toThrow(RangeError);
    expect(() => rate(options)).toThrow(`rate "x": over must be 'cases' or 'trials', got ${text}`);
  });

  it('takes the default for an over that is undefined', async () => {
    const options = { name: 'x', over: undefined } as unknown as RateOptions;
    const definition = scriptedEval({ a: ['pass'] }, { checks: [rate(options).atLeast(1)] });
    const { checks } = await runEval(definition);
    expect(checks[0]).toMatchObject({ outcome: 'pass', data: { passes: 1, n: 1 } });
    expect(checks[0]?.reason).toContain('1/1 cases passed');
  });

  it('uses the result of `where` as a boolean', async () => {
    // A JavaScript predicate may return undefined instead of false. TypeScript forbids it, so cast.
    const where = ((c: { tags?: readonly string[] }) =>
      c.tags?.includes('x') ? true : undefined) as unknown as CasePredicate;
    const definition = taggedEval(
      { a: ['pass'], b: ['fail'] },
      { a: ['x'], b: [] },
      { checks: [rate({ name: 'x', where }).atLeast(1)] },
    );
    const { checks } = await runEval(definition);
    expect(checks[0]).toMatchObject({ outcome: 'pass', data: { passes: 1, n: 1 } });
  });
});

describe('the result of a set check', () => {
  // TypeScript forbids these results, so cast: JavaScript code can return anything.
  const returning = (result: unknown): SetCheck => ({
    name: 'custom',
    evaluate: () => result as ScoreValue,
  });
  const run = (check: SetCheck, reporter = memoryReporter()) =>
    runEval(scriptedEval({ a: ['pass'] }, { checks: [check] }), { reporters: [reporter] });

  it.each([
    [{ value: Number.NaN, pass: true }, 'value NaN; it must be a finite number'],
    [{ value: Number.POSITIVE_INFINITY, pass: true }, 'value Infinity; it must be a finite number'],
    [{ value: '1', pass: true }, 'value "1"; it must be a finite number'],
    [{ pass: true }, 'value undefined; it must be a finite number'],
    [{ value: 1, pass: 'yes' }, 'pass "yes"; it must be a boolean'],
    [{ value: 7, pass: 'yes', reason: 5 }, 'pass "yes"; it must be a boolean'],
    [{ value: 1, pass: true, reason: 5 }, 'reason 5; it must be a string'],
    [undefined, 'undefined; it must be an object with value and pass'],
    [3, '3; it must be an object with value and pass'],
  ])('ends in error for %j, and the reason names the check', async (result, problem) => {
    const reporter = memoryReporter(); // The event must still match the schema.
    const { checks, reporterErrors, summary } = await run(returning(result), reporter);
    expect(checks).toEqual([
      {
        name: 'custom',
        outcome: 'error',
        errorClass: 'misuse',
        reason: `check "custom" returned ${problem}`,
      },
    ]);
    expect(reporterErrors).toEqual([]);
    expect(summary.ok).toBe(false);
  });

  it('treats null optional score fields as absent', async () => {
    const { checks } = await run(returning({ value: 1, pass: false, reason: null, data: null }));
    expect(checks).toEqual([{ name: 'custom', outcome: 'fail', value: 1 }]);
  });

  it('accepts a value outside 0 to 1, because the schema asks only for a number', async () => {
    const { checks } = await run(returning({ value: 450, pass: true, reason: 'p95 in ms' }));
    expect(checks[0]).toEqual({ name: 'custom', outcome: 'pass', value: 450, reason: 'p95 in ms' });
  });

  it('records the check under its own name and outcome, with value, reason and data only', async () => {
    const result = { value: 1, pass: false, data: { n: 2 }, name: 'other', outcome: 'pass', x: 1 };
    const { checks } = await run(returning(result));
    expect(checks).toEqual([{ name: 'custom', outcome: 'fail', value: 1, data: { n: 2 } }]);
  });

  it('fails when evaluate throws an error that is not about infrastructure, with its message', async () => {
    const throwing: SetCheck = {
      name: 'custom',
      evaluate: (results) => {
        // A bug in the check, as in app code: reading a field that the result does not have.
        throw new TypeError(`no latency on ${results.length} case`);
      },
    };
    const { checks, summary } = await run(throwing);
    expect(checks).toEqual([{ name: 'custom', outcome: 'fail', reason: 'no latency on 1 case' }]);
    expect(summary.ok).toBe(false);
  });

  it('ends in error when evaluate throws an error about infrastructure', async () => {
    const throwing: SetCheck = {
      name: 'custom',
      evaluate: () => {
        throw Object.assign(new Error('metrics store returned 503'), { status: 503 });
      },
    };
    const { checks } = await run(throwing);
    expect(checks).toEqual([
      {
        name: 'custom',
        outcome: 'error',
        errorClass: 'infrastructure',
        reason: 'the check threw: metrics store returned 503',
      },
    ]);
  });

  it('ends in error when where throws, whatever it throws: the check cannot know its cases', async () => {
    const check: SetCheck = {
      name: 'custom',
      where: () => {
        throw new TypeError('no such tag');
      },
      evaluate: () => ({ value: 1, pass: true }),
    };
    const { checks } = await run(check);
    expect(checks).toEqual([
      {
        name: 'custom',
        outcome: 'error',
        errorClass: 'misuse',
        reason: 'the check threw: no such tag',
      },
    ]);
  });
});
