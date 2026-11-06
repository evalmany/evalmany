// Declares the Vitest suite for one service. Call it at the top level of a test file. The setup
// test throws the health-check reason: the default reporter of Vitest does not print a skip reason.
// The cases are `describeEval` tests. `expect` is the quality check: a wrong route fails the case,
// and a bad HTTP response is an error of the task (`infrastructureError` in `callRoute`).
import { describeEval } from '@trialkit/vitest';
import { expect, test } from 'vitest';
import { checks, httpTask, notes, runOptions, type Service } from './blackbox.ts';

export function declareBlackbox(service: Service, labels: { target: string }): void {
  test(`setup: ${labels.target} is ready`, async () => {
    const problem = await service.ready();
    if (problem) throw new Error(problem);
  });
  describeEval(
    'note-router',
    {
      task: httpTask(service),
      trials: 1,
      verdict: 'all',
      checks,
      ...runOptions,
      labels,
    },
    (it) => {
      for (const evalCase of notes.cases) {
        const tags = evalCase.tags;
        if (tags === undefined) {
          it(evalCase.id, async ({ run }) => {
            expect(await run(evalCase.input)).toEqual(evalCase.expected);
          });
        } else {
          it(evalCase.id, { tags: [...tags] }, async ({ run }) => {
            expect(await run(evalCase.input)).toEqual(evalCase.expected);
          });
        }
      }
    },
  );
}
