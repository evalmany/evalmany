import { evalSuite } from '@trialkit/vitest';
import { partialChecks, passingChecks, reporters, runOptions } from './definitions.js';

evalSuite(passingChecks, { reporters });
evalSuite(partialChecks, { reporters });
// The run options reach the run: the filter skips `dropped`, so the check is partial and, with
// partialChecks: 'fail', fails. RunStarted has the labels.
evalSuite(runOptions, {
  reporters,
  filter: (evalCase) => evalCase.id !== 'dropped',
  partialChecks: 'fail',
  labels: { source: 'contract' },
});
