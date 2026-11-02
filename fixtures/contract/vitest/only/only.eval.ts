import { describeEval } from '@trialkit/vitest';
import { expect } from 'vitest';
import { suites } from '../../definitions.js';

// The only file with a focused test, so the driver runs it apart (../harness.mjs), with the option
// `allowOnly`: Vitest refuses a focused test in CI otherwise. The other files do not scan this
// directory.
suites.only(describeEval, expect);
