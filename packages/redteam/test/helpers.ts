import { readFileSync } from 'node:fs';
import {
  defineEval,
  type EvalCase,
  runEval,
  type Scorer,
  type Span,
  type TrialResult,
} from '@trialkit/core';

/** The shared fixture `spec/fixtures/redteam/<name>`, parsed. The caller states its shape. */
export function readFixture<T>(name: string): T {
  const file = new URL(`../../../spec/fixtures/redteam/${name}`, import.meta.url);
  return JSON.parse(readFileSync(file, 'utf8')) as T;
}

/** The message of the `TypeError` that the call throws. Fails when the call does not throw. */
export function messageOf(call: () => unknown): string {
  try {
    call();
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    return error.message;
  }
  throw new Error('expected the call to throw');
}

/**
 * One trial of a one-case eval, as a run makes it: the task records `spans` and returns `output`,
 * and the scorer scores it. The result shows a verdict, or the class of an error.
 */
export async function trialOf(
  scorer: Scorer<unknown, unknown>,
  evalCase: EvalCase<string>,
  output: unknown,
  spans: readonly Span[] = [],
): Promise<TrialResult> {
  const result = await runEval(
    defineEval({
      name: 'one-trial',
      dataset: { cases: [evalCase] },
      task: (_input, ctx) => {
        for (const span of spans) ctx.span(span);
        return output;
      },
      scorers: [scorer],
    }),
  );
  const trial = result.cases[0]?.trials[0];
  if (trial === undefined) throw new Error('the run has no trial');
  return trial;
}
