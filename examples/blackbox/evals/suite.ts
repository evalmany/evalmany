// Declares the Vitest suite for one service. Call it at the top level of a test file. The suite is
// `blackboxEval(service)`, the same definition that `test/blackbox.test.ts` runs: a wrong queue,
// urgency, or title fails a scorer, and a bad HTTP response is an error of the task
// (`infrastructureError` in `callRoute`). The setup test throws the health-check reason: the default
// reporter of Vitest does not print a skip reason.
import { evalSuite } from '@trialkit/vitest';
import { test } from 'vitest';
import { blackboxEval, runOptions, type Service } from './blackbox.ts';

export function declareBlackbox(service: Service, labels: { target: string }): void {
  test(`setup: ${labels.target} is ready`, async () => {
    const problem = await service.ready();
    if (problem) throw new Error(problem);
  });
  evalSuite(blackboxEval(service), { ...runOptions, labels });
}
