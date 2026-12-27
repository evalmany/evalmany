import { defineConfig } from 'vitest/config';

// `unit` and `replay` run on every change and call no model. `evals`, `blackbox`, and `record` do.
// `record` writes `evals/cassettes/`. The black-box eval replays those cassettes.
const evalFiles = ['evals/**/*.eval.test.ts'];
const blackboxFiles = ['evals/**/*.blackbox.test.ts'];
const calibrationFiles = ['evals/**/*.calibration.test.ts'];

// The models and the judge that the cassettes hold. `replay` serves them; `record` writes them.
const cassetteEnv = {
  TRIAGE_EVAL_MODELS: [
    'openrouter:z-ai/glm-5.3-flash',
    'openrouter:anthropic/claude-haiku-5.5',
    'openrouter:deepseek/deepseek-v4.1-flash',
  ].join(','),
  TRIAGE_JUDGE_MODEL: 'openrouter:anthropic/claude-haiku-5.5',
};

// Both projects without a network call replace the global `fetch` with one that fails. Only the
// loopback interface stays open: the black-box eval calls the service in the test process.
const noNetwork = ['./test/no-network.ts'];

export default defineConfig({
  test: {
    // Vitest's default pool, written down so that a change of the default cannot change how the
    // tests of this repository run. The projects below inherit it.
    pool: 'forks',
    projects: [
      { test: { name: 'unit', include: ['test/**/*.test.ts'], setupFiles: noNetwork } },
      {
        test: {
          name: 'replay',
          include: [...evalFiles, ...blackboxFiles, ...calibrationFiles],
          // The black-box eval replays the model of the service in this process, never a real service.
          env: { ...cassetteEnv, EVALMANY_CASSETTES: 'replay', TRIAGE_URL: '' },
          setupFiles: noNetwork,
        },
      },
      { test: { name: 'evals', include: evalFiles } },
      // Always live, whatever `EVALMANY_CASSETTES` says in your shell: a service that this process does not start cannot replay.
      { test: { name: 'blackbox', include: blackboxFiles, env: { EVALMANY_CASSETTES: '' } } },
      {
        test: {
          name: 'record',
          include: [...evalFiles, ...calibrationFiles],
          env: { ...cassetteEnv, EVALMANY_CASSETTES: 'record' },
        },
      },
    ],
  },
});
