// The studio file: `pnpm studio` serves a page to edit the row `candidate` and the table `tickets`,
// run the eval on your changes, and compare them with the saved row. A save writes `db.json`, and never
// the row `production`: a promotion stays with `pnpm promote candidate`.
import { studio } from '@trialkit/studio';
import type OpenAI from 'openai';
import { clientFor } from './openrouter.ts';
import {
  CANDIDATE,
  type Config,
  queryTickets,
  readConfig,
  writeCandidate,
  writeTickets,
} from './src/db.ts';
import { runOptions, ticketsDataset, triageEval } from './triage.eval.ts';

export async function createTriageStudio(createClient: () => OpenAI) {
  const dataset = await ticketsDataset();
  return studio({
    // A run replaces the cases of the dataset with the cases that the page selects.
    eval: (config: Config) => triageEval(createClient(), config, dataset),
    // The studio records the config of each run itself, so take the labels only.
    runOptions: (config) => ({
      labels: runOptions('live', CANDIDATE, config).labels,
      concurrency: 4,
    }),
    config: {
      load: () => readConfig(CANDIDATE),
      // Use the original loaded config as the compare-and-swap precondition.
      save: (next, { loaded }) => writeCandidate(next, { expect: loaded }),
    },
    cases: {
      load: async () => (await queryTickets()).rows,
      save: (next, { loaded }) => writeTickets(next, { expect: loaded }),
    },
  });
}

// Each studio action imports this file in a new process and reads the table anew.
export default await createTriageStudio(() => clientFor('live').client);
