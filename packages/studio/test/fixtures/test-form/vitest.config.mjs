import { fileURLToPath } from 'node:url';

export default {
  root: fileURLToPath(new URL('../../../../..', import.meta.url)),
  test: {
    include: ['packages/studio/test/fixtures/test-form/vitest.test.mjs'],
    pool: 'forks',
    maxWorkers: 1,
  },
};
