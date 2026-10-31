import { evalSuite } from '@trialkit/vitest';
import { reporters, slowClose, slowReporter, testTimeout, trialTimeout } from './definitions.js';

// No testTimeoutMs: the adapter turns off the Vitest timeouts of the eval's tests and of the hook
// that closes the reporters. The contract config sets both to 100 ms.
evalSuite(testTimeout, { reporters });
evalSuite(slowClose, { reporters: [...reporters, slowReporter] });
// The subject never answers, and the trial timeout ends the case in `error`.
evalSuite(trialTimeout, { reporters, trialTimeoutMs: 50 });
