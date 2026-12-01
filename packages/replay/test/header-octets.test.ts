import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { replayFetch } from '../src/index.js';
import { readCassette } from '../src/node/index.js';

it('reads Python-compatible Latin-1 header octets from the shared cassette', async () => {
  const rows = readCassette(
    fileURLToPath(new URL('../../../spec/fixtures/replay/header-octets.json', import.meta.url)),
  );
  const response = await replayFetch(rows)('https://model.test/stream');
  expect(response.headers.get('content-type')).toBe('text/event-stream; note="\u00e9"');
  expect(await response.text()).toBe('data: ok\n\n');
});
