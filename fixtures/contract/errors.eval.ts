import { evalSuite } from '@trialkit/vitest';
import { errors, invalid, reporters } from './definitions.js';

evalSuite(errors, { reporters: reporters(), errorOutcome: 'skip' });
evalSuite(invalid, { reporters: reporters() });
