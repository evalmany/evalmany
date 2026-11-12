import { AsyncLocalStorage } from 'node:async_hooks';
import type { MatcherContext, TrialHooks } from '../suite.js';

/**
 * Makes a matcher and its trial binding for one adapter copy. The async store keeps a late
 * continuation of one trial from scoring a later trial.
 */
export function createEvalMatchers() {
  const active = new AsyncLocalStorage<MatcherContext>();
  const withinTrial: NonNullable<TrialHooks['withinTrial']> = (matcher, body) =>
    active.run(matcher, body);
  return {
    withinTrial,
    evalMatchers: {
      async toPass(
        this: { isNot?: boolean },
        received: unknown,
        scorer: unknown,
        expected?: unknown,
      ): Promise<{ pass: boolean; message(): string }> {
        const matcher = active.getStore();
        if (matcher === undefined) {
          throw new TypeError('toPass: call it inside a running trial of describeEval');
        }
        if (this.isNot) {
          return matcher.reject(
            'expect(...).not.toPass() does not work in an eval test; toPass records a score that must pass',
          );
        }
        await matcher.score(scorer, received, expected);
        return { pass: true, message: () => 'the scorer passed' };
      },
    },
  };
}
