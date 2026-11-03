import { evalSuite } from '@trialkit/vitest';
import { suites } from '../definitions.js';

suites.errorGuard(evalSuite);
