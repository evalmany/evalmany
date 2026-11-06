import { defineConfig } from 'vitest/config';

// local:  the service in this process, on a free loopback port, and the regression tests.
//         `pnpm test`. No network but the loopback interface.
// remote: the same eval against BLACKBOX_URL. `pnpm blackbox`. Not part of `pnpm test`.
//
// Safety nets for a test or a hook that hangs, not bounds on speed. The eval's own limits are the
// setup check (10s) and `trialTimeoutMs` (20s). The same nets as the root config: a busy machine
// stopped a fast test on the 5s default. Projects inherit these.
const shared = {
  pool: 'forks' as const,
  reporters: ['verbose' as const],
  testTimeout: 60_000,
  hookTimeout: 120_000,
};

export default defineConfig({
  test: {
    ...shared,
    projects: [
      {
        test: {
          ...shared,
          name: 'local',
          include: ['evals/**/*.local.test.ts', 'test/**/*.test.ts'],
          // A URL in the shell must not send this project to another machine.
          env: { BLACKBOX_URL: '' },
          setupFiles: ['./test/no-network.ts'],
        },
      },
      {
        test: {
          ...shared,
          name: 'remote',
          include: ['evals/**/*.remote.test.ts'],
        },
      },
    ],
  },
});
