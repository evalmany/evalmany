import { describe } from 'node:test';
import { evalSuite } from '@trialkit/node-test';
import { suites } from '../contract/definitions.ts';

// node:test aborts the signal of a test when it cancels the test, and it cancels the tests of a
// suite when the signal of the suite aborts. So the subject aborts the suite that wraps the eval.
// The name of this file does not end in `.test.mjs`: the harness runs it apart from the other files.
const controller = new AbortController();
describe('wrapper', { signal: controller.signal }, () => {
  suites.abort(evalSuite, () => controller.abort());
});
