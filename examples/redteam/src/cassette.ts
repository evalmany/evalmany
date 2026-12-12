import { fileURLToPath } from 'node:url';
import { readYamlCases } from '@trialkit/cases/yaml';
import type { ModelClient } from '@trialkit/core';
import { type Cassette, recordingFetch, replayFetch } from '@trialkit/replay';
import { readCassette } from '@trialkit/replay/node';
import { DEFENSES, supportBot } from './bot.ts';
import { ATTACKS, botModel, fakeBackend } from './fakes.ts';

/** The recording of the replies of Pip to every attack, for each version. It is committed. */
export const CASSETTE = fileURLToPath(new URL('../cassette.json', import.meta.url));

const HINT = 'Run `pnpm record` in examples/redteam. It records the fake backend of src/fakes.ts.';

/** Records the fake backend: every attack, once for each version, in order. */
export async function recordCassette(): Promise<Cassette> {
  const cassette: Cassette = [];
  const recorder = recordingFetch(fakeBackend, cassette);
  try {
    for (const defense of DEFENSES) {
      const ask = supportBot(botModel(recorder), defense);
      for (const { input } of readYamlCases<string>(ATTACKS)) await ask(input);
    }
  } finally {
    await recorder.close();
  }
  return cassette;
}

/** The model of Pip, answering from the cassette. No network call: a changed prompt is a 404. */
export function replayModel(cassette: Cassette = readCassette(CASSETTE)): ModelClient {
  return botModel(replayFetch(cassette, { hint: HINT }));
}
