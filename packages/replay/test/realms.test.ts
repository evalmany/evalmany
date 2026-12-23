import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { type Cassette, recordingFetch, replayFetch } from '../src/index.js';
import { CHAT, json, numberedFetch } from './helpers.js';

// In Jest and in Vitest with `vmThreads`, the test and the app run in another realm than the one that
// made the values they pass in, and `instanceof Array`, `instanceof Uint8Array` and the prototype of
// `{}` differ from ours. Each value below comes from a new realm.

const fromOtherRealm = (code: string): unknown => runInNewContext(code);

describe('values from another realm', () => {
  it('a cassette that was made there is a cassette, for replayFetch and for recordingFetch', async () => {
    const cassette = fromOtherRealm(`[{
      request: { method: 'POST', url: '${CHAT}', headers: { 'x-tenant': 'one' }, body: { question: 'a' } },
      responses: [{ status: 200, body: { answer: ['a1'] } }],
    }]`) as Cassette;
    expect(Object.getPrototypeOf(cassette)).not.toBe(Array.prototype);

    const replay = replayFetch(cassette, { matchHeaders: ['x-tenant'] });
    const response = await replay(CHAT, {
      method: 'POST',
      headers: { 'x-tenant': 'one' },
      body: '{"question":"a"}',
    });
    expect(await response.json()).toEqual({ answer: ['a1'] });

    const recording = recordingFetch(numberedFetch(), cassette, { matchHeaders: ['x-tenant'] });
    const live = await recording(CHAT, {
      method: 'POST',
      headers: { 'x-tenant': 'one' },
      body: '{"question":"a"}',
    });
    await live.text();
    await recording.close();
    expect(cassette[0]?.responses).toEqual([{ status: 200, body: { reply: 1 } }]);
  });

  it('an empty array that was made there records like any other', async () => {
    const cassette = fromOtherRealm('[]') as Cassette;

    const record = recordingFetch(numberedFetch(), cassette);
    await (await record(CHAT)).text();
    await record.close();

    expect(cassette).toHaveLength(1);
  });

  it('options and an init that were made there are read', async () => {
    const options = fromOtherRealm("({ matchHeaders: ['x-tenant'] })") as {
      matchHeaders: string[];
    };
    const init = fromOtherRealm(
      `({ method: 'POST', headers: { 'x-tenant': 'one' }, body: '{"question":"a"}' })`,
    ) as RequestInit;
    const cassette: Cassette = [];
    const record = recordingFetch(numberedFetch(), cassette, options);
    await (await record(CHAT, init)).text();
    await record.close();

    const hit = await replayFetch(cassette, options)(CHAT, init);
    const miss = await replayFetch([], options)(CHAT, init);

    expect(hit.status).toBe(200);
    expect(miss.status).toBe(404);
  });

  it('a redactQuery list that was made there is a list of names', async () => {
    const options = fromOtherRealm("({ redactQuery: ['key'] })") as { redactQuery: string[] };
    const cassette: Cassette = [];

    const record = recordingFetch(numberedFetch(), cassette, options);
    await (await record(`${CHAT}?key=a`)).text();
    await record.close();

    expect(cassette[0]?.request.url).toBe(`${CHAT}?key=REDACTED`);
  });

  it('a body of bytes that was made there is a body', async () => {
    const bytes = fromOtherRealm('new Uint8Array([123, 34, 113, 34, 58, 49, 125])') as Uint8Array;
    const buffer = fromOtherRealm(
      'new Uint8Array([123, 34, 113, 34, 58, 49, 125]).buffer',
    ) as ArrayBuffer;
    expect(bytes instanceof Uint8Array).toBe(false);
    const cassette: Cassette = [];
    const record = recordingFetch(numberedFetch(), cassette);
    await (await record(CHAT, { method: 'POST', body: '{"q":1}' })).text();
    await record.close();

    for (const body of [bytes, buffer]) {
      const response = await replayFetch(cassette)(CHAT, { method: 'POST', body });
      expect(response.status).toBe(200);
    }
  });

  it('a response of another realm is recorded when its body is a plain object there', async () => {
    const body = fromOtherRealm('({ error: null, choices: [{ text: "hi" }] })');
    const cassette: Cassette = [];

    const record = recordingFetch(
      async () =>
        new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } }),
      cassette,
    );
    await (await record(CHAT)).text();
    await record.close();

    const response = cassette[0]?.responses[0];
    expect(response !== undefined && 'body' in response ? response.body : undefined).toEqual({
      error: null,
      choices: [{ text: 'hi' }],
    });
    expect(json(body).status).toBe(200);
  });
});
