// The eval definition: importing it runs nothing. The test and the script use it.
import { defineEval } from '@trialkit/core';
import { exact } from '@trialkit/scorers';
import type OpenAI from 'openai';
import type { Mode } from './openrouter.ts';
import { classify, type Reply } from './src/classify.ts';
import type { Config } from './src/db.ts';
import { tickets } from './tickets.ts';

/**
 * The eval of one config. The config is the only thing that differs between two calls: the tickets,
 * the scorer and the trial policy do not, so a difference between two runs comes from the config.
 */
export function triageEval(client: OpenAI, config: Config) {
  return defineEval({
    name: 'ticket-category',
    dataset: { cases: tickets },
    task: (ticket: string, { signal }) => classify(client, config, ticket, signal),
    // A category is a class, so no judge is needed.
    scorers: [exact({ name: 'category', output: ({ category }: Reply) => category })],
    trials: 3,
    verdict: 'majority',
    // Every case runs all its trials, so two configs count the same trials.
    earlyStop: false,
  });
}

/**
 * The options that say which config a run ran. The run records `config` as it is, with its hash, so
 * that a report can group the runs by config. The label `configName` is the name that the database
 * gives the config. A replayed run says so in its `model` label, so that a report never mixes it
 * with a real run.
 */
export function runOptions(mode: Mode, name: string, config: Config) {
  return {
    config,
    labels: {
      model: mode === 'replay' ? `replay:${config.model}` : config.model,
      configName: name,
    },
  };
}
