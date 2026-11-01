const { evalSuite } = require('@trialkit/jest');
const { suites } = require('../definitions.ts');

suites.edges(evalSuite);
