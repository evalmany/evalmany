import { describeEval } from '@trialkit/vitest';
import { expect } from 'vitest';
import { matchers, suites } from '../definitions.js';

expect.extend(matchers);
suites.form(describeEval, expect);
// Vitest has `expect.soft` and `expect.assertions`, which the adapter refuses.
suites.refusals(describeEval, expect);
