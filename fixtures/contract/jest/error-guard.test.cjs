const { evalSuite } = require('@evalmany/jest');
const { suites } = require('../definitions.ts');

suites.errorGuard(evalSuite);
