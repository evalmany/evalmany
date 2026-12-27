import { evalSuite } from '@evalmany/vitest';
import { suites } from '../definitions.js';

suites.runGuard(evalSuite);
