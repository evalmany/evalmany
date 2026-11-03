const { evalSuite } = require('@trialkit/jest');
const { suites } = require('../definitions.ts');

suites.runGuard(evalSuite);
