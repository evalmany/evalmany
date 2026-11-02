import { describe, expect, it } from 'vitest';
import { type EvalDefinition, runEval, type TrialPolicy, type Verdict } from '../src/index.js';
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

/** The definition with fields that its type refuses, as JavaScript or a cast can give them. */
function withFields(fields: Record<string, unknown>): EvalDefinition<string, string, string> {
  return scriptedEval({ a: ['pass'] }, fields as Partial<EvalDefinition<string, string, string>>);
}

/** What the run threw, or `undefined`. */
async function thrownBy(definition: EvalDefinition<string, string, string>): Promise<unknown> {
  return runEval(definition).then(
    () => undefined,
    (error: unknown) => error,
  );
}

describe('trial policy', () => {
  it('gives the same verdict with early stop as with every attempt', async () => {
    for (let attempts = 1; attempts <= 5; attempts++) {
      const scripts = scriptsFor([...sequences(['pass', 'fail'], attempts)]);
      for (const verdict of verdicts(attempts)) {
        const full = await runEval(scriptedEval(scripts, { attempts, verdict, earlyStop: false }));
        const early = await runEval(scriptedEval(scripts, { attempts, verdict, earlyStop: true }));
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
      const withErrors = await runEval(scriptedEval(scriptsFor(all), policy));
      const withoutErrors = await runEval(
        scriptedEval(
          scriptsFor(all, (s) => s.filter((step) => step !== 'error')),
          policy,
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
        const definition = scriptedEval(scriptsFor(all), { attempts, verdict, earlyStop: false });
        const { cases } = await runEval(definition);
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
      const definition = scriptedEval({ even: [...steps] }, { attempts, verdict: 'majority' });
      const [result] = (await runEval(definition)).cases;
      expect(result?.outcome).toBe(outcome);
      expect(result?.reason?.split(';')[0]).toBe(reason);
    },
  );

  it('stops early once the verdict is decided', async () => {
    const definition = scriptedEval(
      { flaky: ['pass', 'pass', 'fail'] },
      { attempts: 3, verdict: 'majority' },
    );
    const result = await runEval(definition);
    expect(result.cases[0]?.outcome).toBe('pass');
    expect(definition.calls.get('flaky')).toBe(2);
  });

  it('runs every attempt without early stop', async () => {
    const definition = scriptedEval(
      { flaky: ['pass', 'pass', 'fail'] },
      { attempts: 3, verdict: 'majority', earlyStop: false },
    );
    await runEval(definition);
    expect(definition.calls.get('flaky')).toBe(3);
  });

  it('retries errors without counting them as attempts', async () => {
    const definition = scriptedEval(
      { unstable: ['error', 'pass'] },
      { attempts: 1, verdict: 'all', errorRetries: 1 },
    );
    const [result] = (await runEval(definition)).cases;
    expect(result).toMatchObject({ outcome: 'pass', passes: 1, errors: 1 });
  });

  it('does not retry a value that the task throws and that is not about infrastructure: it is a fail', async () => {
    const definition = scriptedEval(
      { parse: ['throw', 'pass'] },
      { attempts: 1, verdict: 'all', errorRetries: 1 },
    );
    const [result] = (await runEval(definition)).cases;
    expect(result).toMatchObject({
      outcome: 'fail',
      reason: '0 of 1 trials passed, needs 1; TypeError: scripted throw in parse trial 1',
      passes: 0,
      failures: 1,
      errors: 0,
    });
    expect(definition.calls.get('parse')).toBe(1);
  });

  it('decides from counted trials when errors end the case', async () => {
    // With 'all', one failure decides the case; a later error cannot change that.
    const definition = scriptedEval(
      { broken: ['fail', 'error'], unknown: ['pass', 'error'] },
      { attempts: 3, verdict: 'all', earlyStop: false },
    );
    const { cases } = await runEval(definition);
    expect(cases.map((c) => c.outcome)).toEqual(['fail', 'error']);
  });

  it.each<[Record<string, unknown>, RegExp]>([
    [{ attempts: 0, verdict: 'all' }, /^attempts must be an integer >= 1, got 0$/],
    [{ attempts: '3', verdict: 'all' }, /^attempts must be an integer >= 1, got "3"$/],
    [
      { attempts: 3, verdict: { atLeast: 4 } },
      /^verdict needs 4 passes, but there are 3 attempts$/,
    ],
    [{ attempts: 3, verdict: { atLeast: 0 } }, /^verdict\.atLeast must be an integer >= 1, got 0$/],
    [
      { attempts: 3, verdict: { atLeast: -1 } },
      /^verdict\.atLeast must be an integer >= 1, got -1$/,
    ],
    [
      { attempts: 3, verdict: { atLeast: 1.5 } },
      /^verdict\.atLeast must be an integer >= 1, got 1\.5$/,
    ],
    [
      { attempts: 3, verdict: { atLeast: Number.NaN } },
      /^verdict\.atLeast must be an integer >= 1, got NaN$/,
    ],
    [
      { attempts: 3, verdict: { atLeast: Number.POSITIVE_INFINITY } },
      /^verdict\.atLeast must be an integer >= 1, got Infinity$/,
    ],
    [{ attempts: 1, verdict: 'all', errorRetries: -1 }, /^errorRetries must be an integer >= 0/],
    // A verdict that is not one of the three kinds says so. It is not "needs undefined passes".
    [
      { attempts: 3, verdict: 'mostly' },
      /^verdict must be 'all', 'majority' or \{ atLeast: n \}, got "mostly"$/,
    ],
    [{ attempts: 3, verdict: {} }, /^verdict must be .*got \{\}$/],
    [{ attempts: 3, verdict: { atLeast: '2' } }, /^verdict must be .*got \{"atLeast":"2"\}$/],
  ])('rejects %j', async (fields, message) => {
    await expect(runEval(withFields(fields))).rejects.toThrow(message);
  });

  it('throws a RangeError for an atLeast that is not a positive integer, and writes no event', async () => {
    for (const atLeast of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      const reporter = memoryReporter();
      const definition = scriptedEval({ a: ['pass'] }, { attempts: 3, verdict: { atLeast } });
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
      const definition = scriptedEval({ a: ['pass'] }, {
        attempts: 1,
        verdict: 'all',
        earlyStop,
      } as Partial<EvalDefinition<string, string, string>>);
      const running = runEval(definition, { reporters: [reporter] });
      await expect(running).rejects.toThrow(TypeError);
      await expect(running).rejects.toThrow(`earlyStop must be a boolean, got ${text}`);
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

  async function startedPolicy(fields: Record<string, unknown>) {
    const reporter = memoryReporter(); // It checks each event against the schema.
    const result = await runEval(withFields(fields), { reporters: [reporter] });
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
    ['missing', {}],
    ['all undefined', { attempts: undefined, verdict: undefined, errorRetries: undefined }],
    ['all null', { attempts: null, verdict: null, earlyStop: null, errorRetries: null }],
  ])('takes every default when the fields are %s', async (_, fields) => {
    expect(await startedPolicy(fields)).toHaveProperty('policy', defaults);
  });

  it('takes some fields only: each field of the policy is optional', async () => {
    // No cast: the type has no required field, as Python's definition has a default for each one.
    const definition = scriptedEval({ a: ['pass'] }, { verdict: 'majority' });
    const reporter = memoryReporter();
    await runEval(definition, { reporters: [reporter] });
    expect(reporter.events[0]).toHaveProperty('policy', { ...defaults, verdict: 'majority' });
  });

  it('keeps early stop on when earlyStop is undefined, so a failing case runs once', async () => {
    const fields = { attempts: 3, verdict: 'all', earlyStop: undefined };
    const definition = scriptedEval(
      { bad: ['fail', 'fail', 'fail'] },
      fields as unknown as Partial<EvalDefinition<string, string, string>>,
    );
    await runEval(definition);
    expect(definition.calls.get('bad')).toBe(1);
  });
});

describe('the fields of a definition', () => {
  it.each([
    ['an object', { attempts: 3 }],
    ['an empty object', {}],
    ['undefined', undefined],
    ['null', null],
  ])(
    'refuses policy, whatever its value (%s): the fields are at the top level',
    async (_, policy) => {
      const thrown = await thrownBy(withFields({ policy }));
      expect(thrown).toBeInstanceOf(TypeError);
      expect((thrown as Error).message).toBe('policy was removed: put attempts at the top level');
    },
  );

  it.each([
    [{ note: 'x' }, '"note"', ''],
    [{ earlystop: false }, '"earlystop"', 'earlyStop'],
    [{ attempt: 3 }, '"attempt"', 'attempts'],
    [{ errorRetry: 1 }, '"errorRetry"', 'errorRetries'],
  ])('refuses a key that is not a field of a definition: %j', async (fields, key, near) => {
    const hint = near === '' ? '' : `; did you mean "${near}"?`;
    const thrown = await thrownBy(withFields(fields));
    expect(thrown).toBeInstanceOf(TypeError);
    expect((thrown as Error).message).toBe(
      `definition: ${key} is not a field of an eval definition${hint}`,
    );
  });
});
