import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { type Cassette, recordingFetch, replayFetch } from '../src/index.js';
import { readCassette } from '../src/node/index.js';

// This repository-owned fixture is exercised through every request, factory, and file boundary.
const urls = JSON.parse(
  readFileSync(new URL('../../../spec/fixtures/replay/urls.json', import.meta.url), 'utf8'),
) as { invalidReasons: { name: string; url: string; reason: string }[] };
const invalidReasons = urls.invalidReasons;

it('does not echo malformed URL credentials in request, factory or file errors', async () => {
  const marker = 'private-url-marker';
  const url = `https://user:${marker}@model.test:bad/?token=${marker}`;
  const cassette: Cassette = [
    { request: { method: 'GET', url }, responses: [{ status: 200, body: 'ok' }] },
  ];
  const root = mkdtempSync(join(tmpdir(), 'replay-url-'));
  const path = join(root, 'cassette.json');
  writeFileSync(path, JSON.stringify({ version: 1, entries: cassette }));
  const operations = [
    () => replayFetch([], { redactQuery: ['token'] })(url),
    () => replayFetch(cassette),
    () => recordingFetch(globalThis.fetch, cassette),
    () => readCassette(path),
  ];
  try {
    for (const operation of operations) {
      let error: unknown;
      try {
        await operation();
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(TypeError);
      expect((error as Error).message).not.toContain(marker);
      expect((error as Error).message).toMatch(/URL|url/);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it.each(invalidReasons)('names the failed URL rule without values: $name', async (row) => {
  const cassette: Cassette = [
    { request: { method: 'GET', url: row.url }, responses: [{ status: 200, body: 'ok' }] },
  ];
  const root = mkdtempSync(join(tmpdir(), 'replay-url-reason-'));
  const path = join(root, 'cassette.json');
  writeFileSync(path, JSON.stringify({ version: 1, entries: cassette }));
  const unused: typeof fetch = async () => {
    throw new Error('invalid URL reached upstream');
  };
  const operations = [
    {
      call: () => replayFetch([], { redactQuery: ['token'] })(row.url),
      prefix: 'replayFetch: the request URL ',
    },
    {
      call: () => recordingFetch(unused, [], { redactQuery: ['token'] })(row.url),
      prefix: 'recordingFetch: the request URL ',
    },
    { call: () => replayFetch(cassette), prefix: 'replayFetch: cassette[0].request.url ' },
    {
      call: () => recordingFetch(unused, cassette),
      prefix: 'recordingFetch: cassette[0].request.url ',
    },
    { call: () => readCassette(path), prefix: `readCassette: ${path}: cassette[0].request.url ` },
  ];
  try {
    for (const { call, prefix } of operations) {
      let error: unknown;
      try {
        await call();
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(TypeError);
      expect((error as Error).message).toBe(prefix + row.reason);
      expect((error as Error).message).not.toContain('private-url-marker');
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
