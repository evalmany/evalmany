import { evalSuite } from '@trialkit/vitest';
import { partialChecks, passingChecks, reporters } from './definitions.js';

evalSuite(passingChecks, { reporters: reporters() });
evalSuite(partialChecks, { reporters: reporters() });
