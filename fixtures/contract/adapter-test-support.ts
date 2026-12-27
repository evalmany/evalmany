import { defineEval, rate, type Scorer, type TrialContext } from '@evalmany/core';

export type Step = 'right' | 'wrong' | 'throw' | 'skip';

export const exact: Scorer<Step, string> = {
  name: 'exact',
  version: '1',
  score: ({ output }) => ({
    value: Number(output === 'right'),
    pass: output === 'right',
    reason: `got ${output}`,
  }),
};

export async function task(input: Step, ctx: TrialContext): Promise<string> {
  if (input === 'throw') throw Object.assign(new Error('boom'), { status: 503 });
  if (input === 'skip') ctx.skip('no account');
  ctx.addUsage({ inputTokens: 10 });
  return input;
}

export function outcomesOf(run: typeof task) {
  return defineEval({
    name: 'outcomes',
    dataset: {
      id: 'outcomes',
      cases: [
        { id: 'passes', input: 'right' as Step },
        { id: 'fails', input: 'wrong' as Step },
        { id: 'errors', input: 'throw' as Step },
        { id: 'known-bug', input: 'wrong' as Step, xfail: 'bug 7' },
        { id: 'fixed-bug', input: 'right' as Step, xfail: 'bug 8' },
        { id: 'no-account', input: 'skip' as Step },
      ],
    },
    task: run,
    scorers: [exact],
    checks: [rate({ name: 'all pass' }).atLeast(1)],
  });
}
