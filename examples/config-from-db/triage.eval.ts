// The eval definition: importing it runs nothing. The test, the script and the studio file use it.
import { casesFromRows, defineEval, type EvalCase } from '@trialkit/core';
import { exact } from '@trialkit/scorers';
import type OpenAI from 'openai';
import type { Mode } from './openrouter.ts';
import { classify, type Reply } from './src/classify.ts';
import { type Config, queryTickets } from './src/db.ts';

/** The tickets of one run: the cases of the table `tickets`, and an id that names its revision. */
export type Dataset = { id: string; cases: EvalCase<string, string>[] };

/**
 * Reads the table `tickets` and checks its rows with `casesFromRows`. The id says which revision of
 * the table the cases came from, so that a run whose dataset hash differs shows why. The tag is the
 * kind of the ticket: `trialkit compare` shows a pass rate for each tag, and its gate fails when a
 * case tagged `regression` goes from pass to fail.
 */
export async function ticketsDataset(): Promise<Dataset> {
  const { revision, rows } = await queryTickets();
  return {
    id: `tickets-r${revision}`,
    // The columns of the table are text, so each input and each expected value is a string.
    cases: casesFromRows(rows, { source: 'tickets table' }) as EvalCase<string, string>[],
  };
}

/**
 * The eval of one config. Give each call the same `dataset`: the scorer and the trial policy do not
 * differ either, so a difference between two runs comes from the config.
 */
export function triageEval(client: OpenAI, config: Config, dataset: Dataset) {
  return defineEval({
    name: 'ticket-category',
    dataset,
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
