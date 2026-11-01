const { expect } = require('@jest/globals');
const { describeEval } = require('@trialkit/jest');
const { matchers, suites } = require('../definitions.ts');

expect.extend(matchers);
suites.form(describeEval, expect);
// Jest has `expect.assertions`, which the adapter refuses, and no `expect.soft`.
suites.refusals(describeEval, expect);
