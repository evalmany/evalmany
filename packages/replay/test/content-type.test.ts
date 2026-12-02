import { expect, it } from 'vitest';
import { type Cassette, recordingFetch, replayFetch } from '../src/index.js';

it('matches inferred content types across URL/init and native Request inputs', async () => {
  const rows: Cassette = [];
  const record = recordingFetch(
    async (input, init) => {
      const request = new Request(input, init);
      return Response.json(request.headers.get('content-type'));
    },
    rows,
    { matchHeaders: ['content-type'] },
  );
  const url = 'https://model.test/';
  const plain = 'text/plain;charset=UTF-8';
  const form = 'application/x-www-form-urlencoded;charset=UTF-8';
  expect(await (await record(url, { method: 'POST', body: 'x=1' })).json()).toBe(plain);
  expect(
    await (await record(url, { method: 'POST', body: new URLSearchParams('x=1') })).json(),
  ).toBe(form);
  await record.close();
  expect(rows).toHaveLength(2);
  for (const native of [false, true]) {
    const replay = replayFetch(rows, { matchHeaders: ['content-type'] });
    for (const [body, expected] of [
      [new URLSearchParams('x=1'), form],
      ['x=1', plain],
    ] as const) {
      const init = { method: 'POST', body };
      const response = native ? await replay(new Request(url, init)) : await replay(url, init);
      expect(await response.json()).toBe(expected);
    }
  }
});

it('keeps explicit content types and leaves byte bodies untyped', async () => {
  const rows: Cassette = [];
  const record = recordingFetch(
    async (input, init) => Response.json(new Request(input, init).headers.get('content-type')),
    rows,
    { matchHeaders: ['content-type'] },
  );
  expect(
    await (
      await record('https://model.test/', {
        method: 'POST',
        body: new URLSearchParams('x=1'),
        headers: { 'content-type': 'custom/type' },
      })
    ).json(),
  ).toBe('custom/type');
  expect(
    await (
      await record('https://model.test/', { method: 'POST', body: new TextEncoder().encode('x=1') })
    ).json(),
  ).toBeNull();
  await record.close();
  expect(rows[0]?.request.headers).toEqual({ 'content-type': 'custom/type' });
  expect(rows[1]?.request.headers).toBeUndefined();
});
