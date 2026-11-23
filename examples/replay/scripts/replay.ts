// Replays cassettes/chat.json through the OpenAI client. No server runs: `pnpm record` wrote the file
// from the local server, and replay answers without it. No hosted model and no API key.
// Needs Node.js 22.23.4 or later: it runs TypeScript directly.
import { readCassette } from '@trialkit/replay/node';
import OpenAI from 'openai';
import {
  CYCLE_PROMPT,
  CYCLE_REPLIES,
  MISSING_PROMPT,
  OTHER_PROMPT,
  OTHER_REPLIES,
} from '../src/replies.ts';
import { ask, CASSETTE, HINT, replayClient } from '../src/session.ts';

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

const client = replayClient(readCassette(CASSETTE));
const cycle = [await ask(client, CYCLE_PROMPT), await ask(client, CYCLE_PROMPT)];
const other = [await ask(client, OTHER_PROMPT), await ask(client, OTHER_PROMPT)];
const usedUp = await ask(client, CYCLE_PROMPT).catch((thrown: unknown) => thrown);
const missing = await ask(client, MISSING_PROMPT).catch((thrown: unknown) => thrown);
console.log(`cycle: ${cycle.join(' | ')}`);
console.log(`other: ${other.join(' | ')}`);
console.log(`used up: ${messageOf(usedUp, 'third call')}`);
console.log(`missing: ${messageOf(missing, 'missing prompt')}`);
const repliesOk = same(CYCLE_REPLIES, cycle) && same(OTHER_REPLIES, other);
const errorsOk = isNotFound(usedUp, 'used up') && isNotFound(missing, 'No recording matches');
if (!(repliesOk && errorsOk)) process.exitCode = 1;
