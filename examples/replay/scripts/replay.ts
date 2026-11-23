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

function isNotFound(error: unknown, text: string): boolean {
  return (
    error instanceof OpenAI.NotFoundError &&
    error.status === 404 &&
    error.message.includes(text) &&
    error.message.includes(HINT)
  );
}

function same(expected: readonly string[], actual: readonly string[]): boolean {
  return (
    expected.length === actual.length && expected.every((item, index) => item === actual[index])
  );
}

function messageOf(error: unknown, call: string): string {
  return error instanceof Error ? error.message : `The ${call} did not throw.`;
}

function report(
  cycle: string[],
  other: string[],
  usedUp: unknown,
  missing: unknown,
  saved: boolean,
): void {
  console.log(`cycle: ${cycle.join(' | ')}`);
  console.log(`other: ${other.join(' | ')}`);
  console.log(`used up: ${messageOf(usedUp, 'third call')}`);
  console.log(`missing: ${messageOf(missing, 'missing prompt')}`);
  if (saved) console.log('saved cassettes/chat.json');
  const repliesOk = same(CYCLE_REPLIES, cycle) && same(OTHER_REPLIES, other);
  const errorsOk = isNotFound(usedUp, 'used up') && isNotFound(missing, 'No recording matches');
  if (!(repliesOk && errorsOk)) process.exitCode = 1;
}

const shouldSave = readSave();
const backend = await startBackend();
const cassette = await recorded(backend.origin, shouldSave).finally(() => backend.close());
const client = replayClient(cassette);
const cycleAnswers = [await ask(client, CYCLE_PROMPT), await ask(client, CYCLE_PROMPT)];
const otherAnswers = [await ask(client, OTHER_PROMPT), await ask(client, OTHER_PROMPT)];
const usedUpError = await ask(client, CYCLE_PROMPT).catch((thrown: unknown) => thrown);
const missingError = await ask(client, MISSING_PROMPT).catch((thrown: unknown) => thrown);
report(cycleAnswers, otherAnswers, usedUpError, missingError, shouldSave);
