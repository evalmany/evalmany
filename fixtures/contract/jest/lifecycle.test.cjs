const { beforeEach, expect } = require('@jest/globals');
const { describeEval } = require('@trialkit/jest');
const { suites } = require('../definitions.ts');

suites.lifecycle(describeEval, expect, beforeEach);
