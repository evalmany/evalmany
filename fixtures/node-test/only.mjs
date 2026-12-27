import { describeEval } from '@evalmany/node-test';
import { assertExpect, suites } from '../contract/definitions.ts';

// The only file with a focused test. The name does not end in `.test.mjs`: the harness runs it apart
// from the other files, with `--test-only`, which makes node:test run the focused tests alone.
// node:test has no `expect`: the evals assert with `node:assert`.
suites.only(describeEval, assertExpect);
