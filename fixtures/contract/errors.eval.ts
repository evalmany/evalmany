import { evalSuite } from '@trialkit/vitest';
import { errors, failingReporter, invalid, reporterErrors, reporters } from './definitions.js';

evalSuite(errors, { reporters: reporters(), errorOutcome: 'skip' });
evalSuite(invalid, { reporters: reporters() });
evalSuite(reporterErrors, { reporters: [...reporters(), failingReporter] });
