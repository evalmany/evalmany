const { evalSuite } = require('@evalmany/jest');
const { suites } = require('../definitions.ts');

suites.checks(evalSuite);
