// Runs an eval on each of its models. The script (`scripts/compare.ts`) and the test use it.
import { fileURLToPath } from 'node:url';
import {
  forConfigs,
  type Reporter,
  type RunOptions,
  type RunResult,
  runEval,
  type TrialCompleted,
} from '@trialkit/core';
import type OpenAI from 'openai';
import { classifyEval } from './classify.eval.ts';
import { clientFor, type Mode } from './openrouter.ts';
import { routingEval } from './routing.eval.ts';

interface ModelSet {
  /** The models under test. Their prices are in the README. */
  models: string[];
  run(client: OpenAI, model: string, options: RunOptions): Promise<RunResult>;
}

/** The comparisons. The name of a set is the name of its eval. `pnpm compare` runs `DEFAULT_SET`. */
export const SETS = {
  'compare-classify': {
    models: ['z-ai/glm-5.3-flash', 'inclusionai/ling-3.0-flash'],
    run: (client, model, options) => runEval(classifyEval(client, model), options),
  },
  routing: {
    models: ['typesafe/jev-router', 'z-ai/glm-5.3-flash'],
    run: (client, model, options) => runEval(routingEval(client, model), options),
  },
} satisfies Record<string, ModelSet>;

export type SetName = keyof typeof SETS;

export const DEFAULT_SET: SetName = 'compare-classify';

export const isSetName = (name: string): name is SetName => Object.hasOwn(SETS, name);

/**
 * The cassette or the history folder of a model in a set: `z-ai/glm-5.3-flash` in `routing` has
 * `routing/z-ai-glm-5.3-flash`.
 */
function modelPath(
  folder: 'cassettes' | 'history',
  set: SetName,
  model: string,
  extension = '',
): string {
  const name = model.replaceAll('/', '-');
  return fileURLToPath(new URL(`${folder}/${set}/${name}${extension}`, import.meta.url));
}

/** The JSON Lines file of each recorded run of a model, in `history/<set>/<model>/`. */
export const historyDir = (set: SetName, model: string) => modelPath('history', set, model);

type TrialError = NonNullable<TrialCompleted['error']>;

/** An error as the history keeps it: the name, the message and the cause, not the stack. */
function withoutStack({ name, message, cause }: TrialError): TrialError {
  return { name, message, ...(cause && { cause: withoutStack(cause) }) };
}

/**
 * Wraps the reporter of a history that goes into git. The stack of an error lists the folders of the
 * machine that ran the eval, with the name of its user, so the copy has no stack, in a cause too.
 * The same helper is in examples/config-from-db/promote.ts: each example stays copyable on its own,
 * so a fix goes into both.
 */
export function withoutStacks(reporter: Reporter): Reporter {
  return {
    onEvent: (event, signal) =>
      reporter.onEvent(
        event.type === 'TrialCompleted' && event.error
          ? { ...event, error: withoutStack(event.error) }
          : event,
        signal,
      ),
    close: () => reporter.close?.(),
  };
}

/** Runs the eval of a set for each of its models, four cases at a time, and returns each result. */
export async function compareModels(
  set: SetName,
  mode: Mode,
  reporters: (model: string) => Reporter[] = () => [],
): Promise<Record<string, RunResult>> {
  const { models, run } = SETS[set];
  const { CI } = process.env;
  const configs = models.map((model) => ({
    model,
    labels: {
      // A replayed run says so, so that a report never mixes it with a real run.
      model: mode === 'replay' ? `replay:${model}` : model,
      env: CI ? 'ci' : 'local',
    },
  }));
  const results = await Promise.all(
    forConfigs(configs, async ({ model }, options) => {
      const { client, closeRecording } = clientFor(
        mode,
        modelPath('cassettes', set, model, '.json'),
        set,
      );
      const result = await run(client, model, {
        ...options,
        concurrency: 4,
        reporters: reporters(model),
      });
      await closeRecording?.();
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
