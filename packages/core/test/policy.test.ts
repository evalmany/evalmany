import { describe, expect, it } from 'vitest';
import { runEval, type TrialPolicy, type Verdict } from '../src/index.js';
import { type Step, scriptedEval } from './helpers.js';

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

  it.each<[TrialPolicy, RegExp]>([
    [{ attempts: 0, verdict: 'all' }, /attempts/],
    [{ attempts: 3, verdict: { atLeast: 4 } }, /needs 4 passes/],
    [{ attempts: 3, verdict: { atLeast: 0 } }, /needs 0 passes/],
    [{ attempts: 1, verdict: 'all', errorRetries: -1 }, /errorRetries/],
  ])('rejects %j', async (policy, message) => {
    await expect(runEval(scriptedEval({ a: ['pass'] }, { policy }))).rejects.toThrow(message);
  });
});
