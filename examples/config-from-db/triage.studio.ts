// The studio file: `pnpm studio` serves a page to edit the row `candidate` and the table `tickets`,
// run the eval on your changes, and compare them with the saved row. A save writes `db.json`, and never
// the row `production`: a promotion stays with `pnpm promote candidate`.
import { studio } from '@trialkit/studio';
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

// The studio starts a child process for each action, and the child imports this file again. So each
// action reads the table anew, and a code edit applies to the next action.
const dataset = await ticketsDataset();

export default studio({
  // A run replaces the cases of the dataset with the cases that the page selects.
  eval: (config: Config) => triageEval(clientFor('live').client, config, dataset),
  // The studio records the config of each run itself, so take the labels only.
  runOptions: (config) => ({
    labels: runOptions('live', CANDIDATE, config).labels,
    concurrency: 4,
  }),
  config: {
    load: () => readConfig(CANDIDATE),
    save: (next, { loaded }) => writeCandidate(next, { expect: loaded }),
  },
  cases: {
    load: async () => (await queryTickets()).rows,
    save: (next, { loaded }) => writeTickets(next, { expect: loaded }),
  },
});
