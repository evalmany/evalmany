import { evalSuite } from '@trialkit/vitest';
import { suites } from '../../definitions.js';

// A test cannot cancel a Vitest run. The subject prints this line instead, and the reporter of the
// harness (../reporter.mjs) cancels the run when it sees it. Vitest then aborts the signal of the
// running test, as it does when a person presses Ctrl+C.
suites.abort(evalSuite, () => console.log('trialkit-contract: cancel the run'));
