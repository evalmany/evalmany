import { evalSuite } from '@trialkit/vitest';
import { errors, failingReporter, invalid, reporterErrors, reporters } from './definitions.js';

evalSuite(errors, { reporters, errorOutcome: 'skip' });
evalSuite(invalid, { reporters });
evalSuite(reporterErrors, { reporters: [...reporters, failingReporter] });
