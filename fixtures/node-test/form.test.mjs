import { describeEval } from '@evalmany/node-test';
import { assertExpect, suites } from '../contract/definitions.ts';

// node:test has no `expect`: the evals assert with `node:assert`.
suites.form(describeEval, assertExpect);
