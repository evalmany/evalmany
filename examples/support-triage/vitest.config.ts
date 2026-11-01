import { defineConfig } from 'vitest/config';

// unit:   the code around the model call, with a fake HTTP response. Every change.
// replay: the eval end to end (three models, the judge, the calibration), with recorded HTTP
//         responses from evals/cassettes. Every change; no network, no model calls, no fees.
// evals:  the eval against real models (TRIAGE_EVAL_MODELS). On demand; it costs money.
// record: the same models, judge and calibration as `replay`, against the real servers. It writes
//         evals/cassettes. A person runs it (`pnpm record`) after a prompt, model or rubric change;
//         it costs money.
const evalFiles = ['evals/**/*.eval.test.ts'];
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

// Both projects without a network call replace the global `fetch` with one that fails.
const noNetwork = ['./test/no-network.ts'];

export default defineConfig({
  test: {
    projects: [
      { test: { name: 'unit', include: ['test/**/*.test.ts'], setupFiles: noNetwork } },
      {
        test: {
          name: 'replay',
          include: [...evalFiles, ...calibrationFiles],
          env: { ...cassetteEnv, TRIALKIT_CASSETTES: 'replay' },
          setupFiles: noNetwork,
        },
      },
      { test: { name: 'evals', include: evalFiles } },
      {
        test: {
          name: 'record',
          include: [...evalFiles, ...calibrationFiles],
          env: { ...cassetteEnv, TRIALKIT_CASSETTES: 'record' },
        },
      },
    ],
  },
});
