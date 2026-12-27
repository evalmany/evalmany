// The default records a real provider and costs money. --fake records a local scripted server.
import { parseArgs } from 'node:util';
import { runEval } from '@evalmany/core';
import type { Cassette } from '@evalmany/replay';
import { writeCassette } from '@evalmany/replay/node';
import { CASSETTE, recordingClient } from '../src/client.ts';
import { agentEval } from '../src/eval.ts';
import { startFakeServer } from '../src/fake-server.ts';

const { values } = parseArgs({ options: { fake: { type: 'boolean', default: false } } });
const key = values.fake ? 'local-fake' : process.env['OPENROUTER_API_KEY'];
if (!key) throw new Error('OPENROUTER_API_KEY is required for pnpm record.');
const backend = values.fake ? await startFakeServer() : undefined;
const cassette: Cassette = [];
try {
  const { client, closeRecording } = recordingClient(key, cassette, backend?.origin);
  const definition = agentEval(client);
  const result = await runEval(definition);
  await closeRecording();
  if (
    result.summary.stoppedBy !== undefined ||
    result.cases.length !== definition.dataset.cases.length ||
    result.cases.some(
      (item) =>
        item.trials.length !== definition.trials ||
        item.trials.some((trial) => trial.outcome === 'error' || trial.error !== undefined),
    )
  ) {
    throw new Error(`Recording failed: ${JSON.stringify(result.cases)}`);
  }
  if (values.fake && (result.cases[0]?.outcome !== 'pass' || result.cases[1]?.outcome !== 'fail')) {
    throw new Error(`The scripted verdicts changed: ${JSON.stringify(result.cases)}`);
  }
  writeCassette(CASSETTE, cassette);
  console.log(`Saved ${cassette.length} requests to cassette.json.`);
} finally {
  await backend?.close();
}
