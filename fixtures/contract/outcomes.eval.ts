import { evalSuite } from '@trialkit/vitest';
import { outcomes, reporters } from './definitions.js';

evalSuite(outcomes, { reporters: reporters() });
