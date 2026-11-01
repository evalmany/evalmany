import { describe, expect, it } from 'vitest';
import { runEval, type TrialPolicy, type Verdict } from '../src/index.js';
import { memoryReporter, type Step, scriptedEval } from './helpers.js';

/** Every sequence of `length` steps drawn from `steps`. */
function* sequences(steps: readonly Step[], length: number): Generator<Step[]> {
  if (length === 0) {
    yield [];
    return;
  }
  for (const head of steps) for (const tail of sequences(steps, length - 1)) yield [head, ...tail];
}

function scriptsFor(all: Step[][], transform: (s: Step[]) => Step[] = (s) => s) {
  return Object.fromEntries(all.map((s) => [s.join(','), transform(s)]));
}

const verdicts = (attempts: number): Verdict[] => [
  'all',
  'majority',
  ...Array.from({ length: attempts }, (_, i) => ({ atLeast: i + 1 })),
];

describe('trial policy', () => {
  it('gives the same verdict with early stop as with every attempt', async () => {
    for (let attempts = 1; attempts <= 5; attempts++) {
      const scripts = scriptsFor([...sequences(['pass', 'fail'], attempts)]);
      for (const verdict of verdicts(attempts)) {
        const policy = { attempts, verdict };
        const full = await runEval(
          scriptedEval(scripts, { policy: { ...policy, earlyStop: false } }),
        );
        const early = await runEval(
          scriptedEval(scripts, { policy: { ...policy, earlyStop: true } }),
        );
        expect(early.cases.map((c) => c.outcome)).toEqual(full.cases.map((c) => c.outcome));
      }
    }
  });

  it('never turns an error trial into a fail', async () => {
    // Removing the error steps from a script may change the outcome only to or from `error`.
    const policy: TrialPolicy = {
      attempts: 3,
      verdict: 'majority',
      earlyStop: false,
      errorRetries: 2,
    };
    for (let length = 1; length <= 5; length++) {
      const all = [...sequences(['pass', 'fail', 'error'], length)];
      const withErrors = await runEval(scriptedEval(scriptsFor(all), { policy }));
      const withoutErrors = await runEval(
        scriptedEval(
          scriptsFor(all, (s) => s.filter((step) => step !== 'error')),
          { policy },
        ),
      );
      withErrors.cases.forEach((result, i) => {
        expect([withoutErrors.cases[i]?.outcome, 'error']).toContain(result.outcome);
        expect(result.errors).toBeLessThanOrEqual(3);
      });
    }
  });

  it('decides every pass/fail sequence as an independent rule says, up to 6 attempts', async () => {
    // The rule in other words than policy.ts: `all` needs every attempt, `majority` more than half
    // of them (2 of 2, 3 of 4, 4 of 6), and `{ atLeast: n }` n of them.
    const passes = (verdict: Verdict, attempts: number, passed: number): boolean => {
      if (verdict === 'all') return passed === attempts;
      if (verdict === 'majority') return passed * 2 > attempts;
      return passed >= verdict.atLeast;
    };
    for (let attempts = 1; attempts <= 6; attempts++) {
      const all = [...sequences(['pass', 'fail'], attempts)];
      for (const verdict of verdicts(attempts)) {
        const policy = { attempts, verdict, earlyStop: false };
        const { cases } = await runEval(scriptedEval(scriptsFor(all), { policy }));
        const expected = all.map((steps) => {
          const passed = steps.filter((step) => step === 'pass').length;
          return passes(verdict, attempts, passed) ? 'pass' : 'fail';
        });
        expect(cases.map((c) => c.outcome)).toEqual(expected);
      }
    }
  });

  it.each([
    [2, ['pass', 'fail'], 'fail', '1 of 2 trials passed, needs 2'],
    [4, ['pass', 'fail', 'pass', 'fail'], 'fail', '2 of 4 trials passed, needs 3'],
    [4, ['pass', 'fail', 'pass', 'pass'], 'pass', undefined],
    [6, ['pass', 'pass', 'pass', 'fail', 'fail', 'fail'], 'fail', '3 of 6 trials passed, needs 4'],
  ] as const)(
    'needs more than half of %i attempts for a majority: %j',
    async (attempts, steps, outcome, reason) => {
      const definition = scriptedEval(
        { even: [...steps] },
        { policy: { attempts, verdict: 'majority' } },
      );
      const [result] = (await runEval(definition)).cases;
      expect(result?.outcome).toBe(outcome);
      expect(result?.reason?.split(';')[0]).toBe(reason);
    },
  );

  it('stops early once the verdict is decided', async () => {
    const definition = scriptedEval(
      { flaky: ['pass', 'pass', 'fail'] },
      { policy: { attempts: 3, verdict: 'majority' } },
    );
    const result = await runEval(definition);
    expect(result.cases[0]?.outcome).toBe('pass');
    expect(definition.calls.get('flaky')).toBe(2);
  });

  it('runs every attempt without early stop', async () => {
    const definition = scriptedEval(
      { flaky: ['pass', 'pass', 'fail'] },
      { policy: { attempts: 3, verdict: 'majority', earlyStop: false } },
    );
    await runEval(definition);
    expect(definition.calls.get('flaky')).toBe(3);
  });

  it('retries errors without counting them as attempts', async () => {
    const definition = scriptedEval(
      { unstable: ['error', 'pass'] },
      { policy: { attempts: 1, verdict: 'all', errorRetries: 1 } },
    );
    const [result] = (await runEval(definition)).cases;
    expect(result).toMatchObject({ outcome: 'pass', passes: 1, errors: 1 });
  });

  it('decides from counted trials when errors end the case', async () => {
    // With 'all', one failure decides the case; a later error cannot change that.
    const definition = scriptedEval(
      { broken: ['fail', 'error'], unknown: ['pass', 'error'] },
      { policy: { attempts: 3, verdict: 'all', earlyStop: false } },
    );
    const { cases } = await runEval(definition);
    expect(cases.map((c) => c.outcome)).toEqual(['fail', 'error']);
  });

  it.each<[unknown, RegExp]>([
    [{ attempts: 0, verdict: 'all' }, /policy\.attempts must be an integer >= 1, got 0/],
    [{ attempts: '3', verdict: 'all' }, /policy\.attempts must be an integer >= 1, got "3"/],
    [{ attempts: 3, verdict: { atLeast: 4 } }, /needs 4 passes/],
    [
      { attempts: 3, verdict: { atLeast: 0 } },
      /policy\.verdict\.atLeast must be an integer >= 1, got 0/,
    ],
    [
      { attempts: 3, verdict: { atLeast: -1 } },
      /policy\.verdict\.atLeast must be an integer >= 1, got -1/,
    ],
    [
      { attempts: 3, verdict: { atLeast: 1.5 } },
      /policy\.verdict\.atLeast must be an integer >= 1, got 1\.5/,
    ],
    [
      { attempts: 3, verdict: { atLeast: Number.NaN } },
      /policy\.verdict\.atLeast must be an integer >= 1, got NaN/,
    ],
    [
      { attempts: 3, verdict: { atLeast: Number.POSITIVE_INFINITY } },
      /policy\.verdict\.atLeast must be an integer >= 1, got Infinity/,
    ],
    [{ attempts: 1, verdict: 'all', errorRetries: -1 }, /errorRetries/],
    // A verdict that is not one of the three kinds says so. It is not "needs undefined passes".
    [
      { attempts: 3, verdict: 'mostly' },
      /policy\.verdict must be 'all', 'majority' or \{ atLeast: n \}, got "mostly"/,
    ],
    [{ attempts: 3, verdict: {} }, /policy\.verdict must be .*got \{\}/],
    [{ attempts: 3, verdict: { atLeast: '2' } }, /policy\.verdict must be .*got \{"atLeast":"2"\}/],
  ])('rejects %j', async (policy, message) => {
    const definition = scriptedEval({ a: ['pass'] }, { policy: policy as TrialPolicy });
    await expect(runEval(definition)).rejects.toThrow(message);
  });

  it('throws a RangeError for an atLeast that is not a positive integer, and writes no event', async () => {
    for (const atLeast of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      const reporter = memoryReporter();
      const definition = scriptedEval(
        { a: ['pass'] },
        { policy: { attempts: 3, verdict: { atLeast } } },
      );
      await expect(runEval(definition, { reporters: [reporter] })).rejects.toThrow(RangeError);
      expect(reporter.events).toEqual([]);
    }
  });

  it.each<[unknown, string]>([
    ['false', '"false"'],
    [0, '0'],
    [1, '1'],
    [{}, '{}'],
    [[], '[]'],
  ])(
    'rejects earlyStop %j with a TypeError, because the event needs a boolean',
    async (earlyStop, text) => {
      const reporter = memoryReporter();
      const policy = { attempts: 1, verdict: 'all', earlyStop } as unknown as TrialPolicy;
      const definition = scriptedEval({ a: ['pass'] }, { policy });
      const running = runEval(definition, { reporters: [reporter] });
      await expect(running).rejects.toThrow(TypeError);
      await expect(running).rejects.toThrow(`policy.earlyStop must be a boolean, got ${text}`);
      expect(reporter.events).toEqual([]);
      expect(definition.calls.size).toBe(0);
    },
  );
});

describe('a policy field that is undefined', () => {
  // TypeScript with `exactOptionalPropertyTypes` (this repository sets it) forbids `undefined` for
  // an optional field. A JavaScript caller and most TypeScript projects can write it, so cast.
  const given: Required<TrialPolicy> = {
    attempts: 2,
    verdict: { atLeast: 1 },
    earlyStop: false,
    errorRetries: 1,
  };
  const defaults: Required<TrialPolicy> = {
    attempts: 1,
    verdict: 'all',
    earlyStop: true,
    errorRetries: 0,
  };

  async function startedPolicy(policy: unknown) {
    const reporter = memoryReporter(); // It checks each event against the schema.
    const definition = scriptedEval({ a: ['pass'] }, { policy: policy as TrialPolicy });
    const result = await runEval(definition, { reporters: [reporter] });
    expect(result.reporterErrors).toEqual([]);
    return reporter.events[0];
  }

  it.each(Object.keys(given))(
    'takes the default for %s, and RunStarted keeps its schema',
    async (field) => {
      const started = await startedPolicy({ ...given, [field]: undefined });
      expect(started).toHaveProperty('policy', {
        ...given,
        [field]: defaults[field as keyof TrialPolicy],
      });
    },
  );

  it.each([
    ['missing', undefined],
    ['empty', {}],
    ['all undefined', { attempts: undefined, verdict: undefined, errorRetries: undefined }],
    ['all null', { attempts: null, verdict: null, earlyStop: null, errorRetries: null }],
  ])('takes every default for a policy that is %s', async (_, policy) => {
    expect(await startedPolicy(policy)).toHaveProperty('policy', defaults);
  });

  it.each([
    [{ attempts: 1, note: 'x' }, '"note" is not a field of the policy', ''],
    [{ attempts: 1, earlystop: false }, '"earlystop" is not a field of the policy', 'earlyStop'],
    [{ attempt: 3 }, '"attempt" is not a field of the policy', 'attempts'],
  ])('refuses a key that is not a field of the policy: %j', async (policy, head, near) => {
    const fields = ' (attempts, verdict, earlyStop, errorRetries)';
    const hint = near === '' ? '' : `; did you mean "${near}"?`;
    const definition = scriptedEval({ a: ['pass'] }, { policy: policy as TrialPolicy });
    const thrown = await runEval(definition).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(thrown).toBeInstanceOf(TypeError);
    expect((thrown as Error).message).toBe(`policy: ${head}${fields}${hint}`);
  });

  it('takes a policy with some fields only: each field of TrialPolicy is optional', async () => {
    // No cast: the type has no required field, as Python's TrialPolicy has defaults for each one.
    const policy: TrialPolicy = { verdict: 'majority' };
    expect(await startedPolicy(policy)).toHaveProperty('policy', {
      ...defaults,
      verdict: 'majority',
    });
  });

  it('keeps early stop on when earlyStop is undefined, so a failing case runs once', async () => {
    const policy = { attempts: 3, verdict: 'all', earlyStop: undefined } as unknown as TrialPolicy;
    const definition = scriptedEval({ bad: ['fail', 'fail', 'fail'] }, { policy });
    await runEval(definition);
    expect(definition.calls.get('bad')).toBe(1);
  });
});
