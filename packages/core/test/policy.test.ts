import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  type EvalDefinition,
  type RunStarted,
  runEval,
  type TrialPolicy,
  type Verdict,
} from '../src/index.js';
import { memoryReporter, rejectedBy, type Step, scriptedEval } from './helpers.js';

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

const verdicts = (trials: number): Verdict[] => [
  'all',
  'majority',
  ...Array.from({ length: trials }, (_, i) => ({ atLeast: i + 1 })),
];

/** The definition with fields that its type refuses, as JavaScript or a cast can give them. */
function withFields(fields: Record<string, unknown>): EvalDefinition<string, string, string> {
  // Two steps: the policies of these tests run up to two trials.
  return scriptedEval(
    { a: ['pass', 'pass'] },
    fields as Partial<EvalDefinition<string, string, string>>,
  );
}

describe('trial policy', () => {
  // The tests that run every sequence take one number of trials each, so that no test holds the
  // whole enumeration.
  it.each([1, 2, 3, 4, 5])(
    'gives the same verdict with early stop as with every trial, also with skip steps (trials: %i)',
    async (trials) => {
      // A skip after the counted trials decided the verdict keeps the verdict, and a skip while
      // the verdict is open ends the case in `skip`, so early stop changes no outcome.
      const scripts = scriptsFor([...sequences(['pass', 'fail', 'skip'], trials)]);
      for (const verdict of verdicts(trials)) {
        const full = await runEval(scriptedEval(scripts, { trials, verdict, earlyStop: false }));
        const early = await runEval(scriptedEval(scripts, { trials, verdict, earlyStop: true }));
        expect(early.cases.map((c) => [c.caseId, c.outcome])).toEqual(
          full.cases.map((c) => [c.caseId, c.outcome]),
        );
      }
    },
  );

  it.each([1, 2, 3, 4, 5])(
    'never turns an error trial into a fail (script length: %i)',
    async (length) => {
      // Removing the error steps from a script may change the outcome only to or from `error`. The
      // trials after the last step of the script end in `error` too: each script ends with errors.
      const policy: TrialPolicy = {
        trials: 3,
        verdict: 'majority',
        earlyStop: false,
        errorRetries: 2,
      };
      const padded = (steps: Step[]): Step[] => [...steps, ...Array<Step>(8).fill('error')];
      const all = [...sequences(['pass', 'fail', 'error'], length)];
      const withErrors = await runEval(scriptedEval(scriptsFor(all, padded), policy));
      const withoutErrors = await runEval(
        scriptedEval(
          scriptsFor(all, (s) => padded(s.filter((step) => step !== 'error'))),
          policy,
        ),
      );
      withErrors.cases.forEach((result, i) => {
        expect([withoutErrors.cases[i]?.outcome, 'error']).toContain(result.outcome);
        expect(result.errors).toBeLessThanOrEqual(3);
      });
    },
  );

  it.each([1, 2, 3, 4, 5, 6])(
    'decides every pass/fail sequence as an independent rule says (trials: %i)',
    async (trials) => {
      // The rule in other words than policy.ts: `all` needs every trial, `majority` more than half
      // of them (2 of 2, 3 of 4, 4 of 6), and `{ atLeast: n }` n of them.
      const passes = (verdict: Verdict, passed: number): boolean => {
        if (verdict === 'all') return passed === trials;
        if (verdict === 'majority') return passed * 2 > trials;
        return passed >= verdict.atLeast;
      };
      const all = [...sequences(['pass', 'fail'], trials)];
      for (const verdict of verdicts(trials)) {
        const definition = scriptedEval(scriptsFor(all), { trials, verdict, earlyStop: false });
        const { cases } = await runEval(definition);
        const expected = all.map((steps) => {
          const passed = steps.filter((step) => step === 'pass').length;
          return passes(verdict, passed) ? 'pass' : 'fail';
        });
        expect(cases.map((c) => c.outcome)).toEqual(expected);
      }
    },
  );

  it.each([
    [2, ['pass', 'fail'], 'fail', '1 of 2 trials passed, needs 2'],
    [4, ['pass', 'fail', 'pass', 'fail'], 'fail', '2 of 4 trials passed, needs 3'],
    [4, ['pass', 'fail', 'pass', 'pass'], 'pass', undefined],
    [6, ['pass', 'pass', 'pass', 'fail', 'fail', 'fail'], 'fail', '3 of 6 trials passed, needs 4'],
  ] as const)(
    'needs more than half of %i trials for a majority: %j',
    async (trials, steps, outcome, reason) => {
      const definition = scriptedEval({ even: [...steps] }, { trials, verdict: 'majority' });
      const [result] = (await runEval(definition)).cases;
      expect(result?.outcome).toBe(outcome);
      expect(result?.reason?.split(';')[0]).toBe(reason);
    },
  );

  it('stops early once the verdict is decided', async () => {
    const definition = scriptedEval(
      { flaky: ['pass', 'pass', 'fail'] },
      { trials: 3, verdict: 'majority' },
    );
    const result = await runEval(definition);
    expect(result.cases[0]?.outcome).toBe('pass');
    expect(definition.calls.get('flaky')).toBe(2);
  });

  it('runs every trial without early stop', async () => {
    const definition = scriptedEval(
      { flaky: ['pass', 'pass', 'fail'] },
      { trials: 3, verdict: 'majority', earlyStop: false },
    );
    await runEval(definition);
    expect(definition.calls.get('flaky')).toBe(3);
  });

  it('retries errors without counting them toward trials', async () => {
    const definition = scriptedEval(
      { unstable: ['error', 'pass'] },
      { trials: 1, verdict: 'all', errorRetries: 1 },
    );
    const [result] = (await runEval(definition)).cases;
    expect(result).toMatchObject({ outcome: 'pass', passes: 1, errors: 1 });
  });

  it('does not retry a value that the task throws and that is not about infrastructure: it is a fail', async () => {
    const definition = scriptedEval(
      { parse: ['throw', 'pass'] },
      { trials: 1, verdict: 'all', errorRetries: 1 },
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
      { trials: 3, verdict: 'all', earlyStop: false },
    );
    const { cases } = await runEval(definition);
    expect(cases.map((c) => c.outcome)).toEqual(['fail', 'error']);
  });

  it.each<[Record<string, unknown>, RegExp]>([
    [{ trials: 0, verdict: 'all' }, /^trials must be an integer >= 1, got 0$/],
    [{ trials: '3', verdict: 'all' }, /^trials must be an integer >= 1, got "3"$/],
    [{ trials: 3, verdict: { atLeast: 4 } }, /^verdict needs 4 passes, but there are 3 trials$/],
    [{ trials: 3, verdict: { atLeast: 0 } }, /^verdict\.atLeast must be an integer >= 1, got 0$/],
    [{ trials: 3, verdict: { atLeast: -1 } }, /^verdict\.atLeast must be an integer >= 1, got -1$/],
    [
      { trials: 3, verdict: { atLeast: 1.5 } },
      /^verdict\.atLeast must be an integer >= 1, got 1\.5$/,
    ],
    [
      { trials: 3, verdict: { atLeast: Number.NaN } },
      /^verdict\.atLeast must be an integer >= 1, got NaN$/,
    ],
    [
      { trials: 3, verdict: { atLeast: Number.POSITIVE_INFINITY } },
      /^verdict\.atLeast must be an integer >= 1, got Infinity$/,
    ],
    [{ trials: 1, verdict: 'all', errorRetries: -1 }, /^errorRetries must be an integer >= 0/],
    // A verdict that is not one of the three kinds says so. It is not "needs undefined passes".
    [
      { trials: 3, verdict: 'mostly' },
      /^verdict must be 'all', 'majority' or \{ atLeast: n \}, got "mostly"$/,
    ],
    [{ trials: 3, verdict: {} }, /^verdict must be .*got \{\}$/],
    [{ trials: 3, verdict: { atLeast: '2' } }, /^verdict must be .*got \{"atLeast":"2"\}$/],
  ])('rejects %j', async (fields, message) => {
    await expect(runEval(withFields(fields))).rejects.toThrow(message);
  });

  it('throws a RangeError for an atLeast that is not a positive integer, and writes no event', async () => {
    for (const atLeast of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      const reporter = memoryReporter();
      const definition = scriptedEval({ a: ['pass'] }, { trials: 3, verdict: { atLeast } });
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
        trials: 1,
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

describe('a verdict of 16 passes in 20 trials', () => {
  const needs16 = { trials: 20, verdict: { atLeast: 16 } } as const;
  const passesFirst = (passes: number): Step[] =>
    Array.from({ length: 20 }, (_, i) => (i < passes ? 'pass' : 'fail'));
  const failsFirst = (fails: number): Step[] =>
    Array.from({ length: 20 }, (_, i) => (i < fails ? 'fail' : 'pass'));

  /** One case of this script, alone in its eval: its result, and how many trials its task ran. */
  async function runAlone(script: Step[], fields: Partial<TrialPolicy> = {}) {
    const definition = scriptedEval({ a: script }, { ...needs16, ...fields });
    const [result] = (await runEval(definition)).cases;
    return { result, calls: definition.calls.get('a') };
  }

  /** With early stop: the outcome, the trials that run, the passes and the failures among them. */
  const rows = [
    {
      title: 'passes every trial stops at its 16th pass',
      script: passesFirst(20),
      outcome: 'pass',
      ran: 16,
      passes: 16,
    },
    {
      title: 'fails every trial stops at its 5th failure, which makes 16 passes impossible',
      script: failsFirst(20),
      outcome: 'fail',
      ran: 5,
      passes: 0,
      reason: '0 of 5 trials passed, needs 16',
    },
    {
      title: 'passes 15 trials and then fails 5 runs all 20 trials and fails',
      script: passesFirst(15),
      outcome: 'fail',
      ran: 20,
      passes: 15,
      reason: '15 of 20 trials passed, needs 16',
    },
    {
      title: 'passes 16 trials and then fails stops at its 16th pass',
      script: passesFirst(16),
      outcome: 'pass',
      ran: 16,
      passes: 16,
    },
    {
      title: 'fails 4 trials and then passes reaches its 16th pass at the last trial',
      script: failsFirst(4),
      outcome: 'pass',
      ran: 20,
      passes: 16,
    },
    {
      title: 'fails 5 trials and then passes stops at its 5th failure',
      script: failsFirst(5),
      outcome: 'fail',
      ran: 5,
      passes: 0,
      reason: '0 of 5 trials passed, needs 16',
    },
  ] as const satisfies readonly {
    title: string;
    script: Step[];
    outcome: 'pass' | 'fail';
    ran: number;
    passes: number;
    reason?: string;
  }[];

  it.each(rows)('with early stop, a case that $title', async (row) => {
    const { result, calls } = await runAlone(row.script);

    expect(result).toMatchObject({
      outcome: row.outcome,
      passes: row.passes,
      failures: row.ran - row.passes,
      errors: 0,
    });
    expect(result?.trials).toHaveLength(row.ran);
    expect(calls).toBe(row.ran);
    expect(result?.reason?.split(';')[0]).toBe('reason' in row ? row.reason : undefined);
  });

  it.each(rows)('without early stop, a case that $title runs all 20 trials', async (row) => {
    const { result, calls } = await runAlone(row.script, { earlyStop: false });

    expect(calls).toBe(20);
    expect(result?.trials).toHaveLength(20);
    expect(result?.outcome).toBe(row.outcome);
    expect(result?.passes).toBe(row.script.filter((step) => step === 'pass').length);
  });
});

describe('a policy field that is undefined', () => {
  // Explicit undefined takes the default and the emitted policy has no undefined fields.
  const given: Required<TrialPolicy> = {
    trials: 2,
    verdict: { atLeast: 1 },
    earlyStop: false,
    errorRetries: 1,
  };
  const defaults: Required<TrialPolicy> = {
    trials: 1,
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

  it('accepts undefined policy options without weakening recorded policy types', () => {
    const options: TrialPolicy = {
      trials: undefined,
      verdict: undefined,
      earlyStop: undefined,
      errorRetries: undefined,
    };
    expect(options.trials).toBeUndefined();
    expectTypeOf<RunStarted['policy']['trials']>().toEqualTypeOf<number>();
    expectTypeOf<RunStarted['policy']['verdict']>().toEqualTypeOf<Verdict>();
    expectTypeOf<RunStarted['policy']['earlyStop']>().toEqualTypeOf<boolean>();
    expectTypeOf<RunStarted['policy']['errorRetries']>().toEqualTypeOf<number>();
  });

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
    ['all undefined', { trials: undefined, verdict: undefined, errorRetries: undefined }],
    ['all null', { trials: null, verdict: null, earlyStop: null, errorRetries: null }],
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
    const fields = { trials: 3, verdict: 'all', earlyStop: undefined };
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
    ['an object', { trials: 3 }],
    ['an empty object', {}],
    ['undefined', undefined],
    ['null', null],
  ])(
    'refuses policy, whatever its value (%s), as a key that is no field of a definition',
    async (_, policy) => {
      const thrown = await rejectedBy(() => runEval(withFields({ policy })));
      expect(thrown).toBeInstanceOf(TypeError);
      expect((thrown as Error).message).toBe(
        'definition: "policy" is not a field of an eval definition',
      );
    },
  );

  it.each([
    [{ note: 'x' }, '"note"', ''],
    [{ earlystop: false }, '"earlystop"', 'earlyStop'],
    [{ trial: 3 }, '"trial"', 'trials'],
    [{ errorRetry: 1 }, '"errorRetry"', 'errorRetries'],
  ])('refuses a key that is not a field of a definition: %j', async (fields, key, near) => {
    const hint = near === '' ? '' : `; did you mean "${near}"?`;
    const thrown = await rejectedBy(() => runEval(withFields(fields)));
    expect(thrown).toBeInstanceOf(TypeError);
    expect((thrown as Error).message).toBe(
      `definition: ${key} is not a field of an eval definition${hint}`,
    );
  });
});
