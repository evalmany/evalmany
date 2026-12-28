import { describe, expect, it } from 'vitest';
import type { EvalTestBody, TrialHooks } from '../src/adapter.js';
import { isInfrastructureError, type Scorer } from '../src/index.js';
import { assertion, errorOfReport, execute, nextTurn, suiteOf } from './test-form-support.js';

describe('createTestSuite: a run or score call that the body did not await', () => {
  let bodyVariant = 0;
  /** The test error of the one test of a suite with this body. */
  async function errorOfBody(
    body: EvalTestBody<string, string>,
    hooks?: TrialHooks,
  ): Promise<Error> {
    const suite = suiteOf((evalIt) => evalIt('case', body), {
      labels: { body: String(++bodyVariant) },
    });
    return errorOfReport(await execute(suite, 'case', hooks));
  }

  it.each<[string, EvalTestBody<string, string>]>([
    // `expect(run(x)).toBeTruthy()`: a promise is truthy, so the body passed without an output.
    [
      'a promise that the body used as a value',
      ({ run }) => {
        if (!run('I was charged twice.')) throw assertion('expected a truthy value');
      },
    ],
    // `expect(run(x)).toBe('billing')`: the body compared a promise. Not a quality `fail`.
    [
      'a promise that an assertion then compared',
      ({ run }) => {
        const output: unknown = run('I was charged twice.');
        if (output !== 'billing') throw assertion('expected Promise{} to be "billing"');
      },
    ],
    [
      'a bare call',
      ({ run }) => {
        void run('I was charged twice.');
      },
    ],
    [
      'a promise assigned but not consumed',
      ({ run }) => {
        const pending = run('I was charged twice.');
        void pending;
      },
    ],
  ])('ends the trial in error for %s, with the frames of the call', async (_, body) => {
    const error = await errorOfBody(body);
    expect(error).toBeInstanceOf(TypeError);
    expect(isInfrastructureError(error)).toBe(false);
    expect(error.message).toBe(
      '0/0 trials passed, 1 error, needs 1; TypeError: run() was not awaited',
    );
    // The first frame is the call of run in this file.
    expect(error.stack?.split('\n')[1]).toMatch(/test-form-async\.test\.ts/);
  });

  it('ends the trial in error for a score that the body did not await, also for a scorer that settles at once', async () => {
    const exact: Scorer<string, string> = {
      name: 'exact',
      version: '1',
      score: () => ({ value: 1, pass: true }),
    };
    const error = await errorOfBody(async ({ run, score }) => {
      void score(exact, await run('I was charged twice.'));
    });
    expect(error).toBeInstanceOf(TypeError);
    expect(error.message).toBe(
      '0/0 trials passed, 1 error, needs 1; TypeError: score() was not awaited',
    );
  });

  it('passes when the body awaits each call in any way', async () => {
    const suite = suiteOf((evalIt) => {
      evalIt('await', async ({ run }) => void (await run('a')));
      evalIt('Promise.all', async ({ run }) => void (await Promise.all([run('a'), run('b')])));
      evalIt('then', async ({ run }) => run('a').then((output) => output.length));
      // A body that returns the promise, without `async`: the runner awaits what it returns.
      evalIt('returned', ({ run }) => run('a'));
      evalIt('catch', async ({ run }) => void (await run('').catch(() => 'refused')));
    });
    for (const name of ['await', 'Promise.all', 'then', 'returned', 'catch']) {
      expect(await execute(suite, name)).toMatchObject({ status: 'pass' });
    }
  });

  it.each(['run', 'score'] as const)(
    'does not track work downstream of a settled %s promise',
    async (name) => {
      const exact: Scorer<string, string> = {
        name: 'exact',
        version: '1',
        score: () => ({ value: 1, pass: true }),
      };
      const suite = suiteOf((evalIt) => {
        evalIt('case', async ({ run, score }) => {
          const entered = Promise.withResolvers<void>();
          const downstream = Promise.withResolvers<void>();
          const call = name === 'run' ? run('a') : score(exact, 'a');
          void call.then(() => {
            entered.resolve();
            return downstream.promise;
          });
          await entered.promise;
        });
      });
      expect(await execute(suite, 'case')).toMatchObject({ status: 'pass' });
    },
  );

  it('leaves no unhandled rejection for a call that the body did not await and that failed', async () => {
    const unhandled: unknown[] = [];
    const listener = (reason: unknown) => void unhandled.push(reason);
    process.on('unhandledRejection', listener);
    try {
      // The task throws for an empty ticket.
      const error = await errorOfBody(({ run }) => {
        void run('');
      });
      expect(error.message).toBe(
        '0/0 trials passed, 1 error, needs 1; TypeError: run() was not awaited',
      );
      await nextTurn();
    } finally {
      process.off('unhandledRejection', listener);
    }
    expect(unhandled).toEqual([]);
  });

  it('ends the trial in error for a bare call that settled before the body ended', async () => {
    const error = await errorOfBody(async ({ run }) => {
      void run('I was charged twice.');
      // The call settles while the body goes on, and nobody awaits it.
      await nextTurn();
    });
    expect(error.message).toBe(
      '0/0 trials passed, 1 error, needs 1; TypeError: run() was not awaited',
    );
  });

  it.each<[string, TrialHooks | undefined]>([
    ['directly', undefined],
    ['inside an adapter context', { withinTrial: (_matcher, work) => work() }],
  ])('rejects an unawaited then call %s', async (_label, hooks) => {
    const error = await errorOfBody(({ run }) => {
      void run('I was charged twice.').then(() => undefined);
    }, hooks);
    expect(error.message).toBe(
      '0/0 trials passed, 1 error, needs 1; TypeError: run() was not awaited',
    );
  });

  it('names the call that the body did not await, also when core refused the call', async () => {
    const refusedInput = await errorOfBody(({ run }) => {
      void run(1n as unknown as string);
    });
    expect(refusedInput.message).toBe(
      '0/0 trials passed, 1 error, needs 1; TypeError: run() was not awaited',
    );
    const refusedScorer = await errorOfBody(async ({ run, score }) => {
      const scorer = { name: '', version: '1', score: () => 1 };
      void score(scorer as unknown as Scorer<string, string>, await run('I was charged twice.'));
    });
    expect(refusedScorer.message).toBe(
      '0/0 trials passed, 1 error, needs 1; TypeError: score() was not awaited',
    );
    // The second trial calls run with another input than the first one.
    const suite = suiteOf(
      (evalIt) =>
        evalIt('case', async ({ run, trial }) => {
          if (trial === 1) await run('I was charged twice.');
          else void run('The app crashed.');
        }),
      { trials: 2 },
    );
    expect(errorOfReport(await execute(suite, 'case')).message).toBe(
      '1/1 trials passed, 1 error, needs 2; TypeError: run() was not awaited',
    );
  });

  it('ends the trial in error for an input that is not JSON, also when the body catches the refusal', async () => {
    const error = await errorOfBody(async ({ run }) => {
      try {
        await run(1n as unknown as string);
      } catch {
        // The body swallows the refusal.
      }
    });
    expect(error).toBeInstanceOf(TypeError);
    expect(error.message).toBe(
      '0/0 trials passed, 1 error, needs 1; TypeError: run: the input must be JSON: a bigint is not a JSON value',
    );
  });

  it.each<[string, unknown, string]>([
    [
      'an empty name',
      { name: '', version: '1', score: () => 1 },
      'name must be a non-empty string, got ""',
    ],
    [
      'a name that is not text',
      { name: 5, version: '1', score: () => 1 },
      'name must be a non-empty string, got 5',
    ],
    [
      'a version that is not text',
      { name: 'n', version: 3, score: () => 1 },
      'version must be a non-empty string, got 3',
    ],
    [
      'an empty version',
      { name: 'n', version: '', score: () => 1 },
      'version must be a non-empty string, got ""',
    ],
    [
      'a score that is not a function',
      { name: 'n', version: '1', score: 'x' },
      'score must be a function, got "x"',
    ],
  ])('ends the trial in error for a scorer with %s', async (_, scorer, problem) => {
    const error = await errorOfBody(async ({ run, score }) => {
      await score(scorer as Scorer<string, string>, await run('I was charged twice.'));
    });
    expect(error).toBeInstanceOf(TypeError);
    expect(error.message).toBe(
      `0/0 trials passed, 1 error, needs 1; TypeError: score: scorer.${problem}`,
    );
  });

  it('lets the body go on when it catches the skip signal of a scorer: the trial passes', async () => {
    const skipping: Scorer<string, string> = {
      name: 'skipping',
      version: '1',
      score: ({ ctx }) => ctx.skip('no account'),
    };
    const suite = suiteOf((evalIt) =>
      evalIt('case', async ({ run, score }) => {
        const output = await run('I was charged twice.');
        try {
          await score(skipping, output);
        } catch {
          // The body goes on.
        }
      }),
    );
    expect(await execute(suite, 'case')).toMatchObject({ status: 'pass' });
  });
});
