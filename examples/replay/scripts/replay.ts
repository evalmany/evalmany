// Records the local server through the OpenAI client, closes the server, and replays.
// No hosted model and no API key. `--save` writes cassettes/chat.json.
// Needs Node.js 22.23.4 or later: it runs TypeScript directly.
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { writeCassette } from '@trialkit/replay/node';
import OpenAI from 'openai';
import { startBackend } from '../src/backend.ts';
import {
  CYCLE_PROMPT,
  CYCLE_REPLIES,
  MISSING_PROMPT,
  OTHER_PROMPT,
  OTHER_REPLIES,
} from '../src/replies.ts';
import { ask, HINT, recordCalls, replayClient } from '../src/session.ts';

const CASSETTE = fileURLToPath(new URL('../cassettes/chat.json', import.meta.url));
const USAGE = 'usage: node scripts/replay.ts [--save]';

function readSave(): boolean {
  try {
    const parsed = parseArgs({ options: { save: { type: 'boolean', default: false } } });
    return parsed.values.save === true;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    console.error(USAGE);
    process.exit(2);
  }
}

function recorded(origin: string, save: boolean) {
  if (!save) return recordCalls(origin);
  return recordCalls(origin, (next) => {
    writeCassette(CASSETTE, next);
  });
}

function isReplayMiss(missing: unknown): boolean {
  return (
    missing instanceof OpenAI.NotFoundError &&
    missing.status === 404 &&
    missing.message.includes('No recording matches') &&
    missing.message.includes(HINT)
  );
}

function same(expected: readonly string[], actual: readonly string[]): boolean {
  return (
    expected.length === actual.length && expected.every((item, index) => item === actual[index])
  );
}

function report(cycle: string[], other: string[], missing: unknown, saved: boolean): void {
  console.log(`cycle: ${cycle.join(' | ')}`);
  console.log(`other: ${other.join(' | ')}`);
  const message = missing instanceof Error ? missing.message : 'The missing prompt did not throw.';
  console.log(`missing: ${message}`);
  if (saved) console.log('saved cassettes/chat.json');
  const cycleOk = same([CYCLE_REPLIES[0], CYCLE_REPLIES[1], CYCLE_REPLIES[0]], cycle);
  const otherOk = same([OTHER_REPLIES[0], OTHER_REPLIES[1], OTHER_REPLIES[0]], other);
  if (!(cycleOk && otherOk && isReplayMiss(missing))) process.exitCode = 1;
}

const shouldSave = readSave();
const backend = await startBackend();
const cassette = await recorded(backend.origin, shouldSave).finally(() => backend.close());
const client = replayClient(cassette);
const cycleAnswers = [
  await ask(client, CYCLE_PROMPT),
  await ask(client, CYCLE_PROMPT),
  await ask(client, CYCLE_PROMPT),
];
const otherAnswers = [
  await ask(client, OTHER_PROMPT),
  await ask(client, OTHER_PROMPT),
  await ask(client, OTHER_PROMPT),
];
const missingError = await ask(client, MISSING_PROMPT).catch((thrown: unknown) => thrown);
report(cycleAnswers, otherAnswers, missingError, shouldSave);
