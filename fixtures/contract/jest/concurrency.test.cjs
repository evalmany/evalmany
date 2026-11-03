const { evalSuite } = require('@trialkit/jest');
const { suites } = require('../definitions.ts');

suites.concurrency(evalSuite);
