// Runs the eval on each model. The script (`scripts/compare.ts`) and the test use it.
import { fileURLToPath } from 'node:url';
import { type Reporter, type RunResult, runEval } from '@trialkit/core';
import { classifyEval } from './classify.eval.ts';
import { clientFor, type Mode } from './openrouter.ts';

/** The models under test. Their prices are in the README. */
export const MODELS = ['z-ai/glm-5.3-flash', 'inclusionai/ling-3.0-flash'];

/** The cassette or the history folder of a model: `z-ai/glm-5.3-flash` has `z-ai-glm-5.3-flash`. */
function modelPath(folder: string, model: string, extension = ''): string {
  const name = model.replaceAll('/', '-');
  return fileURLToPath(new URL(`${folder}/${name}${extension}`, import.meta.url));
}

/** The JSON Lines file of each recorded run of a model, in `history/<model>/`. */
export const historyDir = (model: string) => modelPath('history', model);

/** Runs the eval for each model, four cases at a time, and returns the result of each model. */
export async function compareModels(
  mode: Mode,
  reporters: (model: string) => Reporter[] = () => [],
): Promise<Record<string, RunResult>> {
  const results = await Promise.all(
    MODELS.map(async (model) => {
      const client = clientFor(mode, modelPath('cassettes', model, '.json'));
      const result = await runEval(classifyEval(client, model), {
        concurrency: 4,
        reporters: reporters(model),
        labels: {
          // A replayed run says so, so that a report never mixes it with a real run.
          model: mode === 'replay' ? `replay:${model}` : model,
          env: process.env.CI ? 'ci' : 'local',
        },
      });
      return [model, result] as const;
    }),
  );
  return Object.fromEntries(results);
}

/**
 * The cases that got no verdict, for example after an HTTP error. A wrong answer is not one: it is
 * a result of the comparison.
 */
export function withoutVerdict(result: RunResult): string[] {
  return result.cases
    .filter(({ outcome }) => outcome !== 'pass' && outcome !== 'fail')
    .map(({ caseId, outcome, reason }) => `${caseId}: ${outcome}${reason ? `, ${reason}` : ''}`);
}
