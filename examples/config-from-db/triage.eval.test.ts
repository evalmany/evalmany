// The gate on the production config: the eval runs on the row `production` of the database, the
// config that the app reads now, and on the cases of its table `tickets`. `pnpm test` replays
// `cassette.json`: no network, no key, no fee. A case that fails turns the test red. So does a change
// to the row, to a prompt, to a ticket or to the code that makes a request which the cassette does
// not hold: the replay answers 404, and the case ends in `error`. README.md shows how to record
// again.
import { evalSuite } from '@evalmany/vitest';
import { expect, it, vi } from 'vitest';
import { clientFor } from './openrouter.ts';
import { PRODUCTION, readConfig } from './src/db.ts';
import { runOptions, ticketsDataset, triageEval } from './triage.eval.ts';

it.each(['', 'test-key'])('refuses a live or record client offline with key %j', (apiKey) => {
  vi.stubEnv('EVALMANY_OFFLINE', '1');
  vi.stubEnv('OPENROUTER_API_KEY', apiKey);
  try {
    expect(() => clientFor('live')).toThrow('EVALMANY_OFFLINE');
    expect(() => clientFor('record')).toThrow('EVALMANY_OFFLINE');
  } finally {
    vi.unstubAllEnvs();
  }
});

const production = readConfig(PRODUCTION);
evalSuite(
  triageEval(clientFor('replay').client, production, await ticketsDataset()),
  runOptions('replay', PRODUCTION, production),
);
