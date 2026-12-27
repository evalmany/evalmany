const { expect } = require('@jest/globals');
const { describeEval } = require('@evalmany/jest');
const { suites } = require('../../definitions.ts');

// The only file with a focused test. The config does not match this directory: the harness runs it
// apart from the other files (../harness.mjs), because a focused test leaves out every other test
// of its file.
suites.only(describeEval, expect);
