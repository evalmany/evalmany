import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describeEval } from '@evalmany/vitest';
import { afterAll, afterEach, beforeAll, beforeEach, expect } from 'vitest';
import { suites } from '../definitions.js';
import workers from '../parallel-workers.cjs';

beforeAll(
  () => workers.parallelWorker(basename(fileURLToPath(import.meta.url)), 'concurrency.eval.ts'),
  30_000,
);

suites.lifecycle(describeEval, expect, beforeEach, afterEach, afterAll);
