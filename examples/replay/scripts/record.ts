// Records the local server through the OpenAI client, closes the server, and writes
// cassettes/chat.json. `pnpm replay` reads that file. No hosted model and no API key.
// Needs Node.js 22.23.4 or later: it runs TypeScript directly.
import { writeCassette } from '@trialkit/replay/node';
import { startBackend } from '../src/backend.ts';
import { CASSETTE, recordCalls } from '../src/session.ts';

const backend = await startBackend();
await recordCalls(backend.origin, (cassette) => {
  writeCassette(CASSETTE, cassette);
}).finally(() => backend.close());
console.log('saved cassettes/chat.json');
