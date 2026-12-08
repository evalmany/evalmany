import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { type Cassette, recordingFetch } from '../src/index.js';

const rows = JSON.parse(
  readFileSync(new URL('../../../spec/fixtures/replay/head-reply.json', import.meta.url), 'utf8'),
) as { name: string; media: string; body: string }[];

it.each(rows)('never records a HEAD reply with a $name body', async ({ media, body }) => {
  const cassette: Cassette = [];
  const upstream = async () => new Response(body, { headers: { 'content-type': media } });
  const record = recordingFetch(upstream, cassette);
  const url = 'https://model.test/v1';
  expect(await (await record(url, { method: 'HEAD' })).text()).toBe(body);
  // The same reply to GET is recorded, so the rule is about the method.
  await (await record(url)).text();
  await record.close();
  expect(cassette).toHaveLength(1);
  expect(cassette[0]?.request.method).toBe('GET');
});
