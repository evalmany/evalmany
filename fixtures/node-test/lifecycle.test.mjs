import { after, afterEach, beforeEach } from 'node:test';
import { describeEval } from '@evalmany/node-test';
import { assertExpect, suites } from '../contract/definitions.ts';

suites.lifecycle(describeEval, assertExpect, beforeEach, afterEach, after);
