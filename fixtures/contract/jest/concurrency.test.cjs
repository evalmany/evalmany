const { basename } = require('node:path');
const { beforeAll } = require('@jest/globals');
const { evalSuite } = require('@trialkit/jest');
const { suites } = require('../definitions.ts');
const { parallelWorker } = require('../parallel-workers.cjs');

beforeAll(() => parallelWorker(basename(__filename), 'lifecycle.test.cjs'), 30_000);

suites.concurrency(evalSuite);
