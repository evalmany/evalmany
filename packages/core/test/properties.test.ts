import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { type CaseResult, runEval, type Verdict } from '../src/index.js';
import { type Step, scriptedEval } from './helpers.js';

// Rules of the trial policy that hold for every policy and every script of trials, checked on
// generated ones. The enumerations of policy.test.ts stop at 5 or 6 trials. These go to 8 trials,
// 3 error retries and every kind of step. The seed and the number of runs are fixed, so each
// machine sees the same cases, and a failure prints the seed and the smallest case that it found.
const SEED = 20261102;
const RUNS = 150;

interface Policy {
  trials: number;
  verdict: Verdict;
  errorRetries: number;
}

/** A script for each case of an eval, by case id. */
type Scripts = Record<string, Step[]>;

/** A policy that `runEval` accepts: a verdict never needs more passes than there are trials. */
const policies = fc.integer({ min: 1, max: 8 }).chain((trials) =>
  fc.record({
    trials: fc.constant(trials),
    verdict: fc.oneof(
      fc.constantFrom<Verdict>('all', 'majority'),
      fc.integer({ min: 1, max: trials }).map((atLeast): Verdict => ({ atLeast })),
    ),
    errorRetries: fc.integer({ min: 0, max: 3 }),
  }),
);

const passOrFail = fc.constantFrom<Step>('pass', 'fail');
// The weights are in the list: most trials count, a few end in an error, a throw or a skip.
const anyStep = fc.constantFrom<Step>(
  ...(['pass', 'pass', 'pass', 'fail', 'fail', 'fail', 'error', 'error', 'throw', 'skip'] as const),
);

const stepsOf = (steps: fc.Arbitrary<Step>, length: number) =>
  fc.array(steps, { minLength: length, maxLength: length });

/**
 * A policy and the scripts of 1 to 4 cases. A script is long enough for every trial that the policy
 * can start: the counted ones, the retries of the errors, and the error that ends the retries.
 */
const policyAndScripts = policies.chain((policy) =>
  fc.record({
    policy: fc.constant(policy),
    scripts: fc
      .array(stepsOf(anyStep, policy.trials + policy.errorRetries + 1), {
        minLength: 1,
        maxLength: 4,
      })
      .map((list) =>
        Object.fromEntries(list.map((steps, index): [string, Step[]] => [`case-${index}`, steps])),
      ),
  }),
);

/** How many passes the verdict needs, in other words than `policy.ts`. */
function needed({ trials, verdict }: Policy): number {
  if (verdict === 'all') return trials;
  if (verdict === 'majority') return Math.floor(trials / 2) + 1;
  return verdict.atLeast;
}

/** True when no further trial can change the verdict: it has enough passes, or cannot get them. */
function decided(passes: number, counted: number, policy: Policy): boolean {
  const required = needed(policy);
  return passes >= required || passes + (policy.trials - counted) < required;
}

/** The results of the cases of an eval that follows the scripts, and the trials that each ran. */
async function runScripts(scripts: Scripts, policy: Policy, earlyStop: boolean) {
  const definition = scriptedEval(scripts, { ...policy, earlyStop });
  const { cases } = await runEval(definition);
  return { cases, calls: definition.calls };
}

/** The result of the case of that id. */
function resultOf(cases: readonly CaseResult[], caseId: string): CaseResult {
  const found = cases.find((result) => result.caseId === caseId);
  if (!found) throw new Error(`no result for ${caseId}`);
  return found;
}

const outcomesOf = ({ trials }: CaseResult) => trials.map(({ outcome }) => outcome);

describe('early stop', () => {
  it('never changes the outcome of a case, and ends a case at the trial that decides it', async () => {
    await fc.assert(
      fc.asyncProperty(policyAndScripts, async ({ policy, scripts }) => {
        const full = await runScripts(scripts, policy, false);
        const early = await runScripts(scripts, policy, true);
        for (const caseId of Object.keys(scripts)) {
          const [withStop, without] = [resultOf(early.cases, caseId), resultOf(full.cases, caseId)];
          expect(withStop.outcome).toBe(without.outcome);
          // The same script gives the same trials, so the early run has the first of them only.
          const kept = outcomesOf(withStop);
          expect(outcomesOf(without).slice(0, kept.length)).toEqual(kept);
          expect(early.calls.get(caseId)).toBeLessThanOrEqual(full.calls.get(caseId) ?? 0);
          // A trial that started found the verdict open. A run that ended before the last trial of
          // the full run found it decided.
          let [passes, counted] = [0, 0];
          for (const outcome of kept) {
            expect(decided(passes, counted, policy)).toBe(false);
            passes += Number(outcome === 'pass');
            counted += Number(outcome !== 'error');
          }
          if (kept.length < outcomesOf(without).length) {
            expect(decided(passes, counted, policy)).toBe(true);
          }
        }
      }),
      { seed: SEED, numRuns: RUNS },
    );
  });
});

describe('error trials', () => {
  /** A policy, a script of passes and fails (one step for each trial), and where errors go in it. */
  const noisy = (errors: (policy: Policy) => { minLength?: number; maxLength: number }) =>
    policies.chain((policy) =>
      fc.record({
        policy: fc.constant(policy),
        base: stepsOf(passOrFail, policy.trials),
        // An index into the script: 0 puts an error first, `trials` puts it last.
        places: fc.array(fc.integer({ min: 0, max: policy.trials }), errors(policy)),
      }),
    );

  /** The script with an error step at each place. */
  function withErrorsAt(base: readonly Step[], places: readonly number[]): Step[] {
    const steps = [...base];
    for (const place of [...places].sort((a, b) => b - a)) steps.splice(place, 0, 'error');
    return steps;
  }

  it('never change the passes, the failures or the outcome while the retries last', async () => {
    await fc.assert(
      fc.asyncProperty(
        noisy(({ errorRetries }) => ({ maxLength: errorRetries })),
        fc.boolean(),
        async ({ policy, base, places }, earlyStop) => {
          const scripts = { plain: base, noisy: withErrorsAt(base, places) };
          const { cases } = await runScripts(scripts, policy, earlyStop);
          const [plain, withErrors] = [resultOf(cases, 'plain'), resultOf(cases, 'noisy')];
          expect(withErrors.outcome).toBe(plain.outcome);
          expect([withErrors.passes, withErrors.failures]).toEqual([plain.passes, plain.failures]);
          // The trials that counted are the same ones, in the same order.
          expect(outcomesOf(withErrors).filter((outcome) => outcome !== 'error')).toEqual(
            outcomesOf(plain),
          );
          expect(withErrors.errors).toBeLessThanOrEqual(places.length);
          expect(withErrors.trials).toHaveLength(
            withErrors.passes + withErrors.failures + withErrors.errors,
          );
        },
      ),
      { seed: SEED, numRuns: RUNS },
    );
  });

  it('end a case in error, or in the verdict that the counted trials had decided, when the retries are used up', async () => {
    await fc.assert(
      fc.asyncProperty(
        noisy(({ errorRetries }) => ({ minLength: errorRetries + 1, maxLength: errorRetries + 3 })),
        fc.boolean(),
        async ({ policy, base, places }, earlyStop) => {
          const scripts = { plain: base, noisy: withErrorsAt(base, places) };
          const { cases } = await runScripts(scripts, policy, earlyStop);
          const [plain, withErrors] = [resultOf(cases, 'plain'), resultOf(cases, 'noisy')];
          expect([plain.outcome, 'error']).toContain(withErrors.outcome);
          // The case has the counts of a first part of the trials of the plain case.
          expect(withErrors.passes).toBeLessThanOrEqual(plain.passes);
          expect(withErrors.failures).toBeLessThanOrEqual(plain.failures);
          expect(withErrors.errors).toBeLessThanOrEqual(policy.errorRetries + 1);
          // An error is the outcome only when the last retry was used and the verdict was open.
          if (withErrors.outcome === 'error') {
            expect(withErrors.errors).toBe(policy.errorRetries + 1);
            expect(
              decided(withErrors.passes, withErrors.passes + withErrors.failures, policy),
            ).toBe(false);
          }
        },
      ),
      { seed: SEED, numRuns: RUNS },
    );
  });
});

describe('the verdict', () => {
  /** A policy, a script of passes and fails, and a shuffle of it. A flag for each step turns a fail into a pass. */
  const scriptsOfOnePolicy = policies.chain((policy) =>
    stepsOf(passOrFail, policy.trials).chain((base) =>
      fc.record({
        policy: fc.constant(policy),
        base: fc.constant(base),
        flips: fc.array(fc.boolean(), { minLength: policy.trials, maxLength: policy.trials }),
        order: fc.shuffledSubarray(base, { minLength: base.length, maxLength: base.length }),
        earlyStop: fc.boolean(),
      }),
    ),
  );

  it('depends on the number of passes, and more passes never lose a pass', async () => {
    await fc.assert(
      fc.asyncProperty(scriptsOfOnePolicy, async ({ policy, base, flips, order, earlyStop }) => {
        const better = base.map((step, index): Step => (flips[index] ? 'pass' : step));
        const scripts = { base, better, shuffled: order };
        const { cases } = await runScripts(scripts, policy, earlyStop);
        const [low, high, shuffled] = Object.keys(scripts).map(
          (caseId) => resultOf(cases, caseId).outcome,
        );
        expect(['pass', 'fail']).toContain(low);
        expect(['pass', 'fail']).toContain(high);
        // The same trials in another order are the same verdict.
        expect(shuffled).toBe(low);
        // A trial that failed becomes a pass: a case that passed still passes.
        if (low === 'pass') expect(high).toBe('pass');
      }),
      { seed: SEED, numRuns: RUNS },
    );
  });

  it('passes at a lower atLeast whenever it passes at a higher one, and all and majority stand on that line', async () => {
    const scripted = fc.integer({ min: 1, max: 8 }).chain((trials) =>
      fc.record({
        trials: fc.constant(trials),
        steps: stepsOf(passOrFail, trials),
        earlyStop: fc.boolean(),
      }),
    );
    await fc.assert(
      fc.asyncProperty(scripted, async ({ trials, steps, earlyStop }) => {
        const outcomeFor = async (verdict: Verdict) => {
          const { cases } = await runScripts(
            { only: steps },
            { trials, verdict, errorRetries: 0 },
            earlyStop,
          );
          return resultOf(cases, 'only').outcome;
        };
        // The outcome of `atLeast: n` is at index n - 1.
        const atLeast = await Promise.all(
          Array.from({ length: trials }, (_, index) => outcomeFor({ atLeast: index + 1 })),
        );
        // A case that needs n passes and has them has the n - 1 that the next one needs.
        for (let index = 1; index < trials; index++) {
          if (atLeast[index] === 'pass') expect(atLeast[index - 1]).toBe('pass');
        }
        expect(await outcomeFor('all')).toBe(atLeast[trials - 1]);
        expect(await outcomeFor('majority')).toBe(atLeast[Math.floor(trials / 2)]);
      }),
      { seed: SEED, numRuns: RUNS },
    );
  });
});
