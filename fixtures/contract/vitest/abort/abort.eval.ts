import { evalSuite } from '@evalmany/vitest';
import { suites } from '../../definitions.js';

// A test cannot cancel a Vitest run. The task prints this line instead, and the reporter of the
// harness (../reporter.mjs) cancels the run when it sees it. Vitest then aborts the signal of the
// running test, as it does when a person presses Ctrl+C.
suites.abort(evalSuite, () => console.log('evalmany-contract: cancel the run'));
