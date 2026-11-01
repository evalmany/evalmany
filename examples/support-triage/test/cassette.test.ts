// The cassette: record the responses of a real server, replay them with no network.
// The "real server" here is a fake `fetch`, so these tests cost nothing and need no key.
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { recordingFetch, replayFetch, requestKey } from '../evals/cassette.ts';
import { type Fetch, modelFromEnv } from '../src/model.ts';
import { triageTicket } from '../src/triage.ts';
import { fakeFetch } from './fake-openai.ts';

const dir = mkdtempSync(join(tmpdir(), 'trialkit-cassette-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const ENV = { OPENROUTER_API_KEY: 'key' };
const CHAT_URL = 'http://fake.invalid/v1/chat/completions';

/** A response with status 200 and a JSON body. */
function jsonReply(payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

/** A server that gives a different summary on each call, so the order of the replies shows. */
function numberedServer() {
  let calls = 0;
  return fakeFetch(() => ({
    content: JSON.stringify({ category: 'bug', priority: 3, summary: `reply ${++calls}` }),
    usage: { inputTokens: 10, outputTokens: 4 },
  }));
}

async function summaries(path: string, tickets: string[]) {
  const target = modelFromEnv('openrouter:m', ENV, { fetch: replayFetch(path) });
  const replies: string[] = [];
  for (const ticket of tickets) replies.push((await triageTicket(ticket, target)).triage.summary);
  return replies;
}

describe('requestKey', () => {
  it('does not depend on the order of keys or on white space', async () => {
    const a = await requestKey('{"model":"m","messages":[{"role":"user","content":"hi"}],"n":1}');
    const b = await requestKey(
      ' { "n": 1, "messages": [ { "content": "hi", "role": "user" } ], "model": "m" } ',
    );
    expect(a).toBe(b);
    expect(a).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it('changes with any value in the request', async () => {
    expect(await requestKey('{"messages":[{"content":"hi"}]}')).not.toBe(
      await requestKey('{"messages":[{"content":"ho"}]}'),
    );
  });

  // The recordings in evals/cassettes are keyed this way. A change here makes every replay a 404.
  it('is the SHA-256 of the body with sorted keys and no white space', async () => {
    const canonical =
      '{"messages":[{"content":"héllo \\"q\\"","role":"user"}],"model":"m","n":1,"nested":{"a":[1,2.5,null,true],"b":{}}}';
    const body =
      ' {"n":1,"nested":{"b":{},"a":[1,2.5,null,true]},"model":"m","messages":[{"role":"user","content":"héllo \\"q\\""}]} ';
    const digest = createHash('sha256').update(canonical).digest('hex');
    expect(await requestKey(body)).toBe(`sha256:${digest}`);
  });
});

describe('recordingFetch and replayFetch', () => {
  it('replays what the SDK got from the server, in the order of the calls, then cycles', async () => {
    const path = join(dir, 'order.json');
    const live = modelFromEnv('openrouter:m', ENV, {
      fetch: recordingFetch(path, numberedServer()),
    });
    const first = await triageTicket('ticket A', live);
    await triageTicket('ticket A', live);
    await triageTicket('ticket B', live);
    expect(first.usage).toEqual({ inputTokens: 10, outputTokens: 4 });

    expect(await summaries(path, ['ticket A', 'ticket A', 'ticket A', 'ticket B'])).toEqual([
      'reply 1',
      'reply 2',
      'reply 1',
      'reply 3',
    ]);
  });

  it('keeps, per request, the model and the last user message for a reader', async () => {
    const path = join(dir, 'readable.json');
    const live = modelFromEnv('openrouter:z-ai/glm-5.3-flash', ENV, {
      fetch: recordingFetch(path, numberedServer()),
    });
    await triageTicket('search is slow', live);
    const entries = Object.values(JSON.parse(readFileSync(path, 'utf8'))) as {
      model: string;
      lastUserMessage: string;
      responses: { choices: { message: { content: string } }[] }[];
    }[];
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      model: 'z-ai/glm-5.3-flash',
      lastUserMessage: 'search is slow',
    });
    expect(entries[0]?.responses[0]?.choices[0]?.message.content).toContain('reply 1');
  });

  it('records a new file from scratch: it holds only the requests of the latest recording', async () => {
    const path = join(dir, 'fresh.json');
    const first = modelFromEnv('openrouter:m', ENV, {
      fetch: recordingFetch(path, numberedServer()),
    });
    await triageTicket('old ticket', first);
    const second = modelFromEnv('openrouter:m', ENV, {
      fetch: recordingFetch(path, numberedServer()),
    });
    await triageTicket('new ticket', second);

    await expect(summaries(path, ['old ticket'])).rejects.toThrow(/404/);
    expect(await summaries(path, ['new ticket'])).toEqual(['reply 1']);
  });

  it('does not record a response that is not 2xx, and passes it on', async () => {
    const path = join(dir, 'errors.json');
    const body = JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'x' }] });
    const overloaded = recordingFetch(
      path,
      fakeFetch(() => ({ status: 503, content: 'overloaded' })),
    );

    const response = await overloaded('http://fake.invalid/v1/chat/completions', {
      method: 'POST',
      body,
    });
    expect(response.status).toBe(503);
    await expect(summaries(path, ['x'])).rejects.toThrow(/does not exist/);
  });

  // Some servers answer an error with status 200. Recorded, it would replay for ever.
  it('does not record a 2xx response whose body has an error field, and passes it on', async () => {
    const path = join(dir, 'error-body.json');
    const body = JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'x' }] });
    const errorWithStatus200: Fetch = async () =>
      jsonReply({ error: { message: 'upstream failed' } });

    const response = await recordingFetch(path, errorWithStatus200)(CHAT_URL, {
      method: 'POST',
      body,
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ error: { message: 'upstream failed' } });
    expect(existsSync(path)).toBe(false);
  });

  it('records a 2xx response whose error field is null', async () => {
    const path = join(dir, 'null-error.json');
    const body = JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'x' }] });
    const noError: Fetch = async () => jsonReply({ error: null, choices: [] });

    await recordingFetch(path, noError)(CHAT_URL, { method: 'POST', body });
    expect(existsSync(path)).toBe(true);
  });

  it('answers a request that it does not hold with 404, names the cassette and says to record again', async () => {
    const path = join(dir, 'known.json');
    const live = modelFromEnv('openrouter:m', ENV, {
      fetch: recordingFetch(path, numberedServer()),
    });
    await triageTicket('known ticket', live);

    const replay = modelFromEnv('openrouter:m', ENV, { fetch: replayFetch(path) });
    const error = await triageTicket('a ticket nobody recorded', replay).catch((e: unknown) => e);
    expect(error).toMatchObject({ status: 404 });
    expect(String(error)).toContain('known.json');
    expect(String(error)).toMatch(/Record again/i);
    expect(String(error)).toContain('a ticket nobody recorded');
  });

  it('answers 404 when the cassette does not exist, and says to record it', async () => {
    const replay = modelFromEnv('openrouter:m', ENV, {
      fetch: replayFetch(join(dir, 'nope.json')),
    });
    const error = await triageTicket('x', replay).catch((e: unknown) => e);
    expect(error).toMatchObject({ status: 404 });
    expect(String(error)).toContain('nope.json');
    expect(String(error)).toMatch(/does not exist.*Record again/is);
  });

  it('never calls the network: the global fetch fails in this project, and a replay still works', async () => {
    await expect(fetch('https://openrouter.ai/api/v1/models')).rejects.toThrow('network is off');

    const path = join(dir, 'offline.json');
    const live = modelFromEnv('openrouter:m', ENV, {
      fetch: recordingFetch(path, numberedServer()),
    });
    await triageTicket('offline ticket', live);
    expect(await summaries(path, ['offline ticket'])).toEqual(['reply 1']);
  });
});
