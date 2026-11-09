import type { EvalCase, Scorer, ScoreValue, TrialContext } from '@trialkit/core';

export const ctx: TrialContext = {
  caseId: 'case-1',
  trial: 1,
  signal: new AbortController().signal,
  attach() {},
  log() {},
  span() {},
  spans: [],
  addUsage() {},
  metric() {},
  skip(reason: string): never {
    throw new Error(reason);
  },
};

/** Builds a case. The expected key is left out when `expected` is `undefined`. */
export function caseOf<I = unknown, E = unknown>(expected?: E, id = 'case-1'): EvalCase<I, E> {
  return expected === undefined ? { id, input: 'in' as I } : { id, input: 'in' as I, expected };
}

/** Runs a scorer on one output and one case. */
export async function scoreCase<I, O, E>(
  scorer: Scorer<I, O, E>,
  output: O,
  evalCase: EvalCase<I, E>,
): Promise<ScoreValue> {
  return scorer.score({ evalCase, output, ctx });
}

/** Runs a scorer on one output and one expected value. */
export async function scoreOf<O, E>(
  scorer: Scorer<unknown, O, E>,
  output: O,
  expected?: E,
): Promise<ScoreValue> {
  return scoreCase(scorer, output, caseOf<unknown, E>(expected));
}
