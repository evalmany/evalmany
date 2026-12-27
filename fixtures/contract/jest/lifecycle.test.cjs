const { basename } = require('node:path');
const { afterAll, afterEach, beforeAll, beforeEach, expect } = require('@jest/globals');
const { describeEval } = require('@evalmany/jest');
const { suites } = require('../definitions.ts');
const { parallelWorker } = require('../parallel-workers.cjs');

beforeAll(() => parallelWorker(basename(__filename), 'concurrency.test.cjs'), 30_000);

suites.lifecycle(describeEval, expect, beforeEach, afterEach, afterAll);
