import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { evalSuite } from '@trialkit/vitest';
import { beforeAll } from 'vitest';
import { suites } from '../definitions.js';
import workers from '../parallel-workers.cjs';

beforeAll(
  () => workers.parallelWorker(basename(fileURLToPath(import.meta.url)), 'lifecycle.eval.ts'),
  30_000,
);

suites.concurrency(evalSuite);
