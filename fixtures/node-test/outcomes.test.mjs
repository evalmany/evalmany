import { evalSuite } from '@evalmany/node-test';
import { suites } from '../contract/definitions.ts';

suites.outcomes(evalSuite);
