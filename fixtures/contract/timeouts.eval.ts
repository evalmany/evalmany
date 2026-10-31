import { evalSuite } from '@trialkit/vitest';
import { reporters, testTimeout } from './definitions.js';

// No testTimeoutMs: the adapter turns off the Vitest timeout for the tests of the eval.
evalSuite(testTimeout, { reporters: reporters() });
