import { evalSuite } from '@trialkit/node-test';
import { suites } from '../contract/definitions.ts';

suites.errors(evalSuite);
