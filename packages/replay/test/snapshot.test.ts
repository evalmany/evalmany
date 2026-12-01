import { expect, it } from 'vitest';
import { type Cassette, recordingFetch, replayFetch } from '../src/index.js';

it('snapshots each mutable URL before matching and forwarding without forwarding redaction', async () => {
  const rows: Cassette = [];
  const seen: string[] = [];
  const upstream: typeof fetch = async (input) => {
    const url = new URL(String(input));
    seen.push(url.pathname);
    expect(url.searchParams.get('token')).toBe('live-secret');
    return Response.json(url.pathname);
  };
  const record = recordingFetch(upstream, rows, { redactQuery: ['token'] });
  const url = new URL('https://model.test/one?token=live-secret');
  const one = record(url);
  url.pathname = '/two';
  const two = record(url);
  expect(await (await one).json()).toBe('/one');
  expect(await (await two).json()).toBe('/two');
  expect(seen).toEqual(['/one', '/two']);
  const replay = replayFetch(rows, { redactQuery: ['token'] });
  expect(await (await replay('https://model.test/one?token=other')).json()).toBe('/one');
  expect(await (await replay('https://model.test/two?token=other')).json()).toBe('/two');
});

it.each(['headers', 'params', 'bytes', 'init'] as const)(
  'snapshots mutable %s for matching and forwarding',
  async (kind) => {
    const rows: Cassette = [];
    const headers = new Headers({ 'x-tenant': 'one' });
    const params = new URLSearchParams('value=one');
    const bytes = new TextEncoder().encode('one');
    const init: RequestInit = { method: 'POST', headers, body: kind === 'params' ? params : bytes };
    const upstream: typeof fetch = async (input, given) => {
      const effective = new Request(input, given);
      return Response.json({
        method: effective.method,
        tenant: effective.headers.get('x-tenant'),
        text: await effective.text(),
      });
    };
    const record = recordingFetch(upstream, rows, { matchHeaders: ['x-tenant'] });
    const pending = record('https://model.test/', init);
    headers.set('x-tenant', 'two');
    params.set('value', 'two');
    bytes.set(new TextEncoder().encode('two'));
    init.method = 'PUT';
    init.body = 'changed';
    const expected = {
      method: 'POST',
      tenant: 'one',
      text: kind === 'params' ? 'value=one' : 'one',
    };
    expect(await (await pending).json()).toEqual(expected);
    const replay = replayFetch(rows, { matchHeaders: ['x-tenant'] });
    expect(
      await (
        await replay('https://model.test/', {
          method: 'POST',
          headers: { 'x-tenant': 'one' },
          body: expected.text,
        })
      ).json(),
    ).toEqual(expected);
  },
);
