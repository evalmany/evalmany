import { defineConfig } from 'vitest/config';

// unit:   the code around the model call, with a fake HTTP response. Every change.
// replay: the eval end to end, with recorded model replies. Every change; no model calls, no fees.
// evals:  the eval against real models (TRIAGE_EVAL_MODELS). On demand; it costs money.
const evalFiles = ['evals/**/*.eval.test.ts'];

export default defineConfig({
  test: {
    projects: [
      { test: { name: 'unit', include: ['test/**/*.test.ts'] } },
      {
        test: {
          name: 'replay',
          include: evalFiles,
          env: {
            TRIAGE_EVAL_MODELS: [
              'replay:openrouter:z-ai/glm-5.3-flash',
              'replay:openrouter:anthropic/claude-haiku-5.5',
              'replay:openrouter:deepseek/deepseek-v4.1-flash',
            ].join(','),
          },
        },
      },
      { test: { name: 'evals', include: evalFiles } },
    ],
  },
});
