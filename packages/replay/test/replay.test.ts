import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type Cassette, recordingFetch, replayFetch } from '../src/index.js';
import { ask, CHAT, entryOf } from './helpers.js';

const { replayAdvice } = JSON.parse(
  readFileSync(new URL('../../../spec/fixtures/replay/setup.json', import.meta.url), 'utf8'),
) as { replayAdvice: string };

afterEach(() => vi.unstubAllGlobals());

/** The message of the 404 answer, after a check that the answer has the shape that an SDK reads. */
async function missMessage(response: Response): Promise<string> {
  expect(response.status).toBe(404);
  expect(response.headers.get('content-type')).toBe('application/json');
  const body = (await response.json()) as { error: { message: string } };
  expect(body).toEqual({ error: { message: expect.any(String) } });
  return body.error.message;
}

describe('replayFetch', () => {
  it('answers with the recorded status and body, and no header but the content type', async () => {
    const cassette: Cassette = [
      {
        request: { method: 'POST', url: CHAT, body: { question: 'a' } },
        responses: [{ status: 201, body: { answer: 'hi' } }],
      },
    ];

    const response = await ask(replayFetch(cassette), 'a');

    expect(response.status).toBe(201);
    expect(Object.fromEntries(response.headers)).toEqual({ 'content-type': 'application/json' });
    expect(await response.json()).toEqual({ answer: 'hi' });
  });

  it('gives a request its responses in the order of the recording', async () => {
    const fetch = replayFetch([entryOf('a', 'a1', 'a2', 'a3'), entryOf('b', 'b1')]);
    const answers: unknown[] = [];

    for (const question of ['a', 'a', 'b', 'a']) {
      answers.push(await (await ask(fetch, question)).json());
    }

    expect(answers).toEqual(['a1', 'a2', 'b1', 'a3']);
  });

  it('counts the calls of each replayFetch on its own, and leaves the cassette as it is', async () => {
    const cassette = [entryOf('a', 'a1', 'a2')];
    const first = replayFetch(cassette);
    const second = replayFetch(cassette);

    expect(await (await ask(first, 'a')).json()).toBe('a1');
    expect(await (await ask(first, 'a')).json()).toBe('a2');
    expect(await (await ask(second, 'a')).json()).toBe('a1');
    expect(cassette).toEqual([entryOf('a', 'a1', 'a2')]);
  });

  it('reads the cassette when it is called: later changes of the cassette do not reach it', async () => {
    const cassette = [entryOf('a', 'a1')];
    const fetch = replayFetch(cassette);
    cassette.push(entryOf('b', 'b1'));

    expect((await ask(fetch, 'b')).status).toBe(404);
  });

  it('never calls the network', async () => {
    const network = vi.fn(() => {
      throw new Error('network is off');
    });
    vi.stubGlobal('fetch', network);
    const fetch = replayFetch([entryOf('a', 'a1')]);

    expect(await (await ask(fetch, 'a')).json()).toBe('a1');
    expect((await ask(fetch, 'unknown')).status).toBe(404);
    expect(network).not.toHaveBeenCalled();
  });

  describe('a request that the cassette does not hold', () => {
    it('gets a 404 answer whose message names the request and says to record again', async () => {
      const fetch = replayFetch([entryOf('known', 'a1')]);

      const message = await missMessage(await ask(fetch, 'unknown'));

      expect(message).toContain(`POST ${CHAT}`);
      expect(message).toContain('{"question":"unknown"}');
      // Without a header option, the headers are not part of the request: the message says so.
      expect(message).toContain(
        '1 recording for this method and URL, and none has the same body. The request changed',
      );
      expect(message.endsWith(replayAdvice)).toBe(true);
      expect(message).not.toMatch(/"auto"|"record"|cost/);
    });

    it('tells an empty cassette reader to close the recorder first', async () => {
      const message = await missMessage(await ask(replayFetch([]), 'a'));

      expect(message).toContain('close the recorder and create a new replayer');
      expect(message.endsWith(replayAdvice)).toBe(true);
    });

    it('replays an initially empty cassette after one recording run and close', async () => {
      const rows: Cassette = [];
      const finish = Promise.withResolvers<(value: string) => void>();
      const upstream = vi.fn(
        async () =>
          new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                finish.resolve((text) => {
                  controller.enqueue(new TextEncoder().encode(text));
                  controller.close();
                });
              },
            }),
            { headers: { 'content-type': 'application/json' } },
          ),
      );
      const record = recordingFetch(upstream, rows);
      const live = await ask(record, 'a');
      const early = replayFetch(rows);
      const miss = await missMessage(await ask(early, 'a'));
      (await finish.promise)('"recorded"');
      expect(await live.json()).toBe('recorded');
      await record.close();
      expect(miss).toContain('close the recorder');
      expect(miss).not.toContain('Record the cassette first');
      expect(await (await ask(replayFetch(rows), 'a')).json()).toBe('recorded');
      expect(upstream).toHaveBeenCalledOnce();
    });

    it('says when the cassette has no recording for the method and the URL', async () => {
      const fetch = replayFetch([entryOf('a', 'a1')]);

      const message = await missMessage(await fetch('https://api.example.test/v1/other'));

      expect(message).toContain('GET https://api.example.test/v1/other.');
      expect(message).toContain('no recording for this method and URL');
      expect(message).toContain('use the same base URL when you record and when you replay');
    });

    it('counts the recordings of the method and the URL', async () => {
      const fetch = replayFetch([entryOf('a', 'a1'), entryOf('b', 'b1'), entryOf('c', 'c1')]);

      const message = await missMessage(await ask(fetch, 'd'));

      expect(message).toContain('3 recordings for this method and URL');
    });

    it('ends the message with the hint', async () => {
      const fetch = replayFetch([], { hint: 'Cassette cassettes/triage.json: run `pnpm record`.' });

      const message = await missMessage(await ask(fetch, 'a'));

      expect(message.endsWith(' Cassette cassettes/triage.json: run `pnpm record`.')).toBe(true);
    });

    it('shows a text body, a request without a body, and only the start of a long body', async () => {
      const fetch = replayFetch([]);

      const text = await missMessage(await fetch(CHAT, { method: 'POST', body: 'a=1&b=2' }));
      const none = await missMessage(await fetch(CHAT));
      const long = await missMessage(await ask(fetch, 'x'.repeat(5000)));

      expect(text).toContain('with the text "a=1&b=2"');
      expect(none).toContain(`GET ${CHAT}.`);
      expect(long.length).toBeLessThan(1000);
    });

    it('mentions the header values when the replay compares headers', async () => {
      const recorded = {
        ...entryOf('a', 'a1'),
        request: { ...entryOf('a').request, headers: { 'x-tenant': 'one' } },
      };
      const fetch = replayFetch([recorded], { matchHeaders: ['x-tenant'] });

      const message = await missMessage(
        await fetch(CHAT, {
          method: 'POST',
          headers: { 'x-tenant': 'two' },
          body: '{"question":"a"}',
        }),
      );

      expect(message).toContain('none has the same body and header values');
    });

    it('shows REDACTED for the value of a parameter that redactQuery names, never the value', async () => {
      const fetch = replayFetch([], { redactQuery: ['key'] });

      const message = await missMessage(await fetch(`${CHAT}?q=1&key=s3cr3t`));

      expect(message).toContain(`GET ${CHAT}?key=REDACTED&q=1.`);
      expect(message).not.toContain('s3cr3t');
    });
  });

  describe('a request whose recorded responses are used up', () => {
    it('gets a 404 answer that says so, in the shape of a miss, and keeps getting it', async () => {
      const hint = 'Run `pnpm record` to record again.';
      const fetch = replayFetch([entryOf('a', 'a1', 'a2')], { hint });
      expect(await (await ask(fetch, 'a')).json()).toBe('a1');
      expect(await (await ask(fetch, 'a')).json()).toBe('a2');

      const message = await missMessage(await ask(fetch, 'a'));

      expect(message).toContain(`POST ${CHAT} with the body {"question":"a"}`);
      expect(message).toContain('used up');
      expect(message).not.toContain('No recording matches');
      expect(message.endsWith(` ${replayAdvice} ${hint}`)).toBe(true);
      expect((await ask(fetch, 'a')).status).toBe(404);
    });

    it('is counted for each request, also for a request with one response', async () => {
      const fetch = replayFetch([entryOf('a', 'a1'), entryOf('b', 'b1', 'b2')]);

      expect((await ask(fetch, 'a')).status).toBe(200);
      expect((await ask(fetch, 'a')).status).toBe(404);
      expect(await (await ask(fetch, 'b')).json()).toBe('b1');
      expect(await (await ask(fetch, 'b')).json()).toBe('b2');
      expect((await ask(fetch, 'b')).status).toBe(404);
    });

    it('goes to the calls that start last when the calls start together', async () => {
      const fetch = replayFetch([entryOf('a', 'a1', 'a2')]);

      const responses = await Promise.all([1, 2, 3].map(() => ask(fetch, 'a')));

      expect(responses.map(({ status }) => status)).toEqual([200, 200, 404]);
    });
  });

  describe('a signal that is aborted', () => {
    it('rejects the call, as fetch does, with the reason of the signal', async () => {
      const fetch = replayFetch([entryOf('a', 'a1')]);
      const controller = new AbortController();
      controller.abort();

      await expect(
        fetch(CHAT, { method: 'POST', body: '{"question":"a"}', signal: controller.signal }),
      ).rejects.toMatchObject({ name: 'AbortError' });
    });

    it('rejects the call of a Request whose signal is aborted', async () => {
      const fetch = replayFetch([entryOf('a', 'a1')]);
      const request = new Request(CHAT, {
        method: 'POST',
        body: '{"question":"a"}',
        signal: AbortSignal.abort(new Error('trial timed out')),
      });

      await expect(fetch(request)).rejects.toThrow('trial timed out');
    });

    it('does not count a call that it rejected', async () => {
      const fetch = replayFetch([entryOf('a', 'a1', 'a2')]);
      const init = { method: 'POST', body: '{"question":"a"}' };

      await expect(fetch(CHAT, { ...init, signal: AbortSignal.abort() })).rejects.toThrow();

      expect(await (await fetch(CHAT, init)).json()).toBe('a1');
    });
  });
});

describe('calls that start together', () => {
  it('get the responses of one request in the order of the calls', async () => {
    const fetch = replayFetch([entryOf('a', 'a1', 'a2', 'a3')]);

    const answers = await Promise.all([1, 2, 3].map(async () => (await ask(fetch, 'a')).json()));

    expect(answers).toEqual(['a1', 'a2', 'a3']);
  });
});
