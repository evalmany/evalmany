import { fileURLToPath } from 'node:url';
import type { ModelClient } from '@evalmany/core';
import { type Cassette, recordingFetch, replayFetch } from '@evalmany/replay';
import { readCassette } from '@evalmany/replay/node';
import { attackCases } from './attacks.ts';
import { DEFENSES, supportBot } from './bot.ts';
import { botModel, fakeBackend } from './fakes.ts';

/** The recording of the replies of Pip to every case, for each version. It is committed. */
export const CASSETTE = fileURLToPath(new URL('../cassette.json', import.meta.url));

const HINT = 'Run `pnpm record` in examples/redteam. It records the fake backend of src/fakes.ts.';

/** Records the fake backend: every case, once for each version, in order. */
export async function recordCassette(): Promise<Cassette> {
  const cassette: Cassette = [];
  const recorder = recordingFetch(fakeBackend, cassette);
  try {
    for (const defense of DEFENSES) {
      const ask = supportBot(botModel(recorder), defense);
      for (const { input } of attackCases()) await ask(input);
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
