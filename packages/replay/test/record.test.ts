import { setImmediate as nextTurn } from 'node:timers/promises';
import { describe, expect, it, vi } from 'vitest';
import * as cassetteIndex from '../src/cassette.js';
import { type Cassette, recordingFetch, replayFetch } from '../src/index.js';
import { ask, CHAT, entryOf, fakeFetch, json, numberedFetch } from './helpers.js';

describe('recordingFetch', () => {
  it('records the request and the response of a call, and gives the response to the caller', async () => {
    const cassette: Cassette = [];
    const real = fakeFetch(() =>
      json({ answer: 'hi' }, { status: 201, headers: { 'x-id': 'abc' } }),
    );

    const record = recordingFetch(real, cassette);
    const response = await record(CHAT, {
      method: 'POST',
      body: '{"question":"hello"}',
    });

    // The caller gets the response as `fetch` returned it, and can still read its body.
    expect(response.status).toBe(201);
    expect(response.headers.get('x-id')).toBe('abc');
    expect(await response.json()).toEqual({ answer: 'hi' });
    await record.close();
    expect(cassette).toEqual([
      {
        request: { method: 'POST', url: CHAT, body: { question: 'hello' } },
        responses: [{ status: 201, body: { answer: 'hi' } }],
      },
    ]);
  });

  it('forwards a snapshot of the effective Fetch arguments', async () => {
    const seen: unknown[] = [];
    const real: typeof fetch = async (input, init) => {
      seen.push(input, init);
      return json({});
    };
    const sentInit = { method: 'POST', body: '{"a":1}' };

    await recordingFetch(real, [])(CHAT, sentInit);

    expect(seen).toHaveLength(2);
    expect(seen[0]).toBe(CHAT);
    expect(seen[1]).not.toBe(sentInit);
    expect(seen[1]).toMatchObject(sentInit);
    expect(new Headers((seen[1] as RequestInit).headers).get('content-type')).toBe(
      'text/plain;charset=UTF-8',
    );
  });

  it('adds the responses of one request to one entry, in the order of the calls', async () => {
    const cassette: Cassette = [];
    const fetch = recordingFetch(numberedFetch(), cassette);

    for (const name of ['a', 'b', 'a']) await (await ask(fetch, name)).text();
    await fetch.close();

    expect(cassette).toEqual([
      entryOf('a', { reply: 1 }, { reply: 3 }),
      entryOf('b', { reply: 2 }),
    ]);
  });

  it('keeps one entry for identical requests that are in flight together', async () => {
    const cassette: Cassette = [];
    const arrived = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const answer = Promise.withResolvers<void>();
    const real = fakeFetch(async (_call, n) => {
      arrived[n - 1]?.resolve();
      await answer.promise;
      return json({ reply: n });
    });
    const fetch = recordingFetch(real, cassette);

    const calls = [ask(fetch, 'a'), ask(fetch, 'a')];
    await Promise.all(arrived.map(({ promise }) => promise));
    answer.resolve();
    await Promise.all(calls.map(async (call) => (await call).text()));
    await fetch.close();

    // Two responses can arrive in either order, so the test does not fix their order.
    expect(cassette).toHaveLength(1);
    expect(cassette[0]?.request).toEqual(entryOf('a').request);
    expect(cassette[0]?.responses).toHaveLength(2);
    expect(cassette[0]?.responses).toEqual(
      expect.arrayContaining([
        { status: 200, body: { reply: 1 } },
        { status: 200, body: { reply: 2 } },
      ]),
    );
  });

  it('discards an in-flight recording at close without waiting for headers', async () => {
    const arrived = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const rows: Cassette = [];
    const save = vi.fn();
    const upstream = vi.fn(async () => {
      arrived.resolve();
      await release.promise;
      return Response.json('late live reply');
    });
    const record = recordingFetch(upstream, rows, { save });
    const call = record(CHAT);
    await arrived.promise;
    const closed = record.close().catch((error: unknown) => error);
    try {
      expect(await Promise.race([closed, nextTurn('blocked')])).toHaveProperty(
        'message',
        expect.stringContaining('response not received before close'),
      );
      expect(rows).toEqual([]);
    } finally {
      release.resolve();
      await closed;
    }
    expect(await (await call).json()).toBe('late live reply');
    await nextTurn();
    expect(save).not.toHaveBeenCalled();
    expect(rows).toEqual([]);
    expect(upstream).toHaveBeenCalledOnce();
  });

  it('refuses new and preflight-pending work when close starts', async () => {
    const upstream = vi.fn(async () => Response.json('late'));
    const record = recordingFetch(upstream, [entryOf('a', 'seed')], { mode: 'auto' });
    const queued = ask(record, 'a').catch((error: unknown) => error);
    const close = record.close();
    await expect(ask(record, 'new')).rejects.toThrow(/recorder is closed/);
    await close;
    expect(await queued).toHaveProperty('message', expect.stringContaining('recorder is closed'));
    await expect(ask(record, 'a')).rejects.toThrow(/recorder is closed/);
    await record.close();
    expect(upstream).not.toHaveBeenCalled();
  });

  it('refreshes only captured keys, preserving skipped and untouched requests', async () => {
    const kept = {
      request: { method: 'GET', url: 'https://api.example.test/other' },
      responses: [{ status: 200, body: 'kept' }],
    };
    const skipped = entryOf('skipped', 'still saved');
    const cassette: Cassette = [kept, entryOf('a', { old: true }), skipped];
    const upstream = numberedFetch();
    const fetch = recordingFetch(
      (input, init) =>
        init?.body === JSON.stringify({ question: 'skipped' })
          ? Promise.resolve(new Response(null, { status: 503 }))
          : upstream(input, init),
      cassette,
    );

    await (await ask(fetch, 'a')).text();
    expect((await ask(fetch, 'skipped')).status).toBe(503);
    await (await ask(fetch, 'new')).text();
    await fetch.close();

    expect(cassette).toEqual([
      kept,
      entryOf('a', { reply: 1 }),
      skipped,
      entryOf('new', { reply: 2 }),
    ]);
  });

  it('replays a hit and records a miss in auto mode', async () => {
    const cassette: Cassette = [entryOf('known', { reply: 'kept' })];
    const real = numberedFetch();
    let saves = 0;
    const fetch = recordingFetch(real, cassette, {
      mode: 'auto',
      save: () => {
        saves += 1;
      },
    });

    expect(await (await ask(fetch, 'known')).json()).toEqual({ reply: 'kept' });
    expect(real.calls).toEqual([]);
    expect(await (await ask(fetch, 'new')).json()).toEqual({ reply: 1 });
    expect(real.calls).toHaveLength(1);
    await fetch.close();
    expect(cassette).toEqual([entryOf('known', { reply: 'kept' }), entryOf('new', { reply: 1 })]);
    expect(saves).toBe(1);
  });

  // A run that makes the same call again (a second trial, a retry loop) is another call. If auto
  // mode answered it with the response of the first, the cassette would hold fewer responses than
  // the run made calls, and a replay would run out of them.
  it('records every call of a request in auto mode, so that replayFetch answers the same calls', async () => {
    const cassette: Cassette = [];
    const real = numberedFetch();
    const record = recordingFetch(real, cassette, { mode: 'auto' });
    const live: unknown[] = [];

    for (let trial = 0; trial < 3; trial++) live.push(await (await ask(record, 'a')).json());
    await record.close();

    expect(live).toEqual([{ reply: 1 }, { reply: 2 }, { reply: 3 }]);
    expect(cassette).toEqual([entryOf('a', { reply: 1 }, { reply: 2 }, { reply: 3 })]);
    const replay = replayFetch(cassette);
    for (const reply of live) expect(await (await ask(replay, 'a')).json()).toEqual(reply);
    expect((await ask(replay, 'a')).status).toBe(404);
  });

  it('replays the recorded responses of a request once each in auto mode, then calls fetch and records the response', async () => {
    const cassette = [entryOf('known', { reply: 'first' }, { reply: 'second' })];
    const real = numberedFetch();
    let saves = 0;
    const fetch = recordingFetch(real, cassette, {
      mode: 'auto',
      save: () => {
        saves += 1;
      },
    });
    const answers: unknown[] = [];

    for (let call = 0; call < 3; call++) answers.push(await (await ask(fetch, 'known')).json());
    await fetch.close();

    expect(answers).toEqual([{ reply: 'first' }, { reply: 'second' }, { reply: 1 }]);
    expect(real.calls).toHaveLength(1);
    expect(cassette).toEqual([
      entryOf('known', { reply: 'first' }, { reply: 'second' }, { reply: 1 }),
    ]);
    expect(saves).toBe(1);
  });

  it('does not retain cursor keys on failed auto misses', async () => {
    const cassette = [entryOf('known', 'seed')];
    const upstream = fakeFetch((_call, n) => json(n, { status: n <= 3 ? 503 : 200 }));
    const save = vi.fn();
    const index = vi.spyOn(cassetteIndex, 'indexCassette');
    let fetch: typeof globalThis.fetch & { close(): Promise<void> };
    let slots: ReadonlyMap<string, cassetteIndex.SeedSlot>;
    try {
      fetch = recordingFetch(upstream, cassette, { mode: 'auto', save });
      slots = index.mock.results[0]?.value;
    } finally {
      index.mockRestore();
    }
    expect(await (await ask(fetch, 'known')).json()).toBe('seed');

    for (const prompt of ['known', 'distinct', 'known']) {
      expect((await ask(fetch, prompt)).status).toBe(503);
    }
    expect([...slots.values()]).toMatchObject([{ next: 1, seedLimit: 1 }]);
    expect(save).not.toHaveBeenCalled();
    expect(await (await ask(fetch, 'known')).json()).toBe(4);
    expect(await (await ask(fetch, 'known')).json()).toBe(5);
    expect(upstream.calls).toHaveLength(5);
    await fetch.close();
    expect(save).toHaveBeenCalledTimes(2);
    const fresh = replayFetch(cassette);
    for (const answer of ['seed', 4, 5])
      expect(await (await ask(fresh, 'known')).json()).toBe(answer);
  });

  it('reserves auto replies in call order and keeps counters per wrapper', async () => {
    const cassette = [entryOf('known', { reply: 'first' }, { reply: 'second' })];
    const real = numberedFetch();
    const first = recordingFetch(real, cassette, { mode: 'auto' });
    const second = recordingFetch(real, cassette, { mode: 'auto' });
    const responses = await Promise.all([
      ask(first, 'known'),
      ask(first, 'known'),
      ask(first, 'known'),
      ask(second, 'known'),
    ]);
    expect(await Promise.all(responses.map((response) => response.json()))).toEqual([
      { reply: 'first' },
      { reply: 'second' },
      { reply: 1 },
      { reply: 'first' },
    ]);
    expect(real.calls).toHaveLength(1);
  });

  it('does not consume an auto reply for an aborted call or a different request', async () => {
    const real = numberedFetch();
    const fetch = recordingFetch(
      real,
      [entryOf('known', { reply: 'first' }, { reply: 'second' })],
      { mode: 'auto' },
    );
    expect(await (await ask(fetch, 'known')).json()).toEqual({ reply: 'first' });
    await expect(
      fetch(CHAT, {
        method: 'POST',
        body: JSON.stringify({ question: 'known' }),
        signal: AbortSignal.abort(new Error('cancelled')),
      }),
    ).rejects.toThrow('cancelled');
    expect(await (await ask(fetch, 'missing')).json()).toEqual({ reply: 1 });
    expect(await (await ask(fetch, 'known')).json()).toEqual({ reply: 'second' });
    expect(real.calls.map(({ body }) => JSON.parse(body))).toEqual([{ question: 'missing' }]);
  });

  it('keeps the status of a 2xx response that is not 200', async () => {
    const cassette: Cassette = [];
    const record = recordingFetch(
      fakeFetch(() => json({ id: 7 }, { status: 202 })),
      cassette,
    );
    await (await ask(record, 'a')).text();
    await record.close();
    expect(cassette[0]?.responses).toEqual([{ status: 202, body: { id: 7 } }]);
  });

  // The README says so: the cassette keeps parsed JSON, and a replay writes it again.
  it('keeps a response body as parsed JSON, so that a replay spells a number as JavaScript does', async () => {
    const cassette: Cassette = [];
    const real = fakeFetch(
      () =>
        new Response('{ "a": 1.0,\n  "big": 12345678901234567890 }', {
          headers: { 'content-type': 'application/json' },
        }),
    );
    const record = recordingFetch(real, cassette);
    await (await ask(record, 'a')).text();
    await record.close();

    const replayed = await ask(replayFetch(cassette), 'a');

    expect(await replayed.text()).toBe('{"a":1,"big":12345678901234567000}');
  });

  // The caller gets the original bytes; the cassette normalizes overflowing numbers on capture.
  it('replays -0 as 0 and a number beyond the largest double as null, and the caller of the recorder sees the live body', async () => {
    const cassette: Cassette = [];
    const real = fakeFetch(
      () =>
        new Response('{"zero":-0,"huge":1e400,"low":-1e400,"fine":-0.5}', {
          headers: { 'content-type': 'application/json' },
        }),
    );

    // `json()` gives `unknown`; the test made up this body above.
    const record = recordingFetch(real, cassette);
    const live = (await (await ask(record, 'a')).json()) as {
      zero: number;
      huge: number;
      low: number;
    };
    expect(Object.is(live.zero, -0)).toBe(true);
    expect(live.huge).toBe(Number.POSITIVE_INFINITY);
    expect(live.low).toBe(Number.NEGATIVE_INFINITY);
    await record.close();
    expect(cassette[0]?.responses[0]).toEqual({
      status: 200,
      body: { zero: -0, huge: null, low: null, fine: -0.5 },
    });

    const replayed = await ask(replayFetch(cassette), 'a');
    expect(await replayed.text()).toBe('{"zero":0,"huge":null,"low":null,"fine":-0.5}');
  });

  it.each([
    'application/json',
    'Application/JSON; charset=utf-8',
    'application/problem+json',
    'application/vnd.api+json;charset=UTF-8',
  ])('records a response whose content type is %s', async (type) => {
    const cassette: Cassette = [];
    const real = fakeFetch(() => json({ a: 1 }, { headers: { 'content-type': type } }));

    const record = recordingFetch(real, cassette);
    await (await ask(record, 'a')).text();
    await record.close();

    expect(cassette).toEqual([entryOf('a', { a: 1 })]);
  });

  it('records a 2xx response whose error member is null, or a body that is not an object', async () => {
    const cassette: Cassette = [];
    const bodies = [{ error: null, choices: [] }, [1, 2], 'text', 7, null];
    const fetch = recordingFetch(
      fakeFetch((_call, n) => json(bodies[n - 1])),
      cassette,
    );

    for (const question of ['a', 'b', 'c', 'd', 'e']) await (await ask(fetch, question)).text();
    await fetch.close();

    expect(
      cassette.map((entry) => {
        const response = entry.responses[0];
        return response !== undefined && 'body' in response ? response.body : undefined;
      }),
    ).toEqual(bodies);
  });

  // An error that a server sends with status 200 would replay for ever. A response that is not 2xx goes
  // to the caller, so the SDK retries as in a live run.
  it.each([
    ['a 503 response', () => json({ error: { message: 'overloaded' } }, { status: 503 }), 503],
    ['a 404 response', () => json({ message: 'no' }, { status: 404 }), 404],
    ['a 2xx response whose body has an error', () => json({ error: { message: 'upstream' } }), 200],
    [
      'a 2xx response that is not JSON by its content type',
      () => new Response('{"a":1}', { headers: { 'content-type': 'text/plain' } }),
      200,
    ],
    [
      'a JSON response whose body is not JSON',
      () => new Response('<html>', { headers: { 'content-type': 'application/json' } }),
      200,
    ],
    ['a 204 response', () => new Response(null, { status: 204 }), 204],
  ])('records nothing for %s, and passes it on', async (_name, answer, status) => {
    const cassette: Cassette = [];
    const expected = await answer().text();

    const record = recordingFetch(fakeFetch(answer), cassette);
    const response = await ask(record, 'a');
    expect(response.status).toBe(status);
    expect(await response.text()).toBe(expected);
    if (expected === '<html>') {
      await expect(record.close()).rejects.toThrow(/invalid JSON response/);
    } else {
      await record.close();
    }

    expect(cassette).toEqual([]);
  });

  // The recorder reads a clone, so the caller gets the first event before a later event exists.
  it('records a streamed response without holding it back', async () => {
    const cassette: Cassette = [];
    const encoder = new TextEncoder();
    const chunks = ['data: one\n\n', 'data: two\n\n'];
    const secondChunk = Promise.withResolvers<void>();
    const saved = Promise.withResolvers<void>();
    let sent = 0;
    let saves = 0;
    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (sent === 1) await secondChunk.promise;
        const chunk = chunks[sent++];
        if (chunk === undefined) controller.close();
        else controller.enqueue(encoder.encode(chunk));
      },
    });
    const real = fakeFetch(
      () => new Response(stream, { headers: { 'content-type': 'text/event-stream' } }),
    );

    const response = await ask(
      recordingFetch(real, cassette, {
        save: () => {
          saves += 1;
          saved.resolve();
        },
      }),
      'a',
    );
    const reader = response.body?.getReader();
    if (reader === undefined) throw new Error('The response has no body.');

    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toBe('data: one\n\n');
    expect(cassette).toEqual([]);
    secondChunk.resolve();
    const second = await reader.read();
    expect(new TextDecoder().decode(second.value)).toBe('data: two\n\n');
    expect((await reader.read()).done).toBe(true);
    await saved.promise;

    expect(cassette).toEqual([
      {
        request: { method: 'POST', url: CHAT, body: { question: 'a' } },
        responses: [
          {
            status: 200,
            headers: { 'content-type': 'text/event-stream' },
            chunks,
          },
        ],
      },
    ]);
    expect(saves).toBe(1);
  });

  it('lets a failure of fetch through, and records nothing', async () => {
    const cassette: Cassette = [];
    const failing: typeof fetch = async () => {
      throw new TypeError('fetch failed');
    };

    await expect(ask(recordingFetch(failing, cassette), 'a')).rejects.toThrow('fetch failed');
    expect(cassette).toEqual([]);
  });

  it('rejects before it calls fetch when it cannot read the request body', async () => {
    const real = numberedFetch();

    await expect(
      recordingFetch(real, [])(CHAT, { method: 'POST', body: new FormData() }),
    ).rejects.toThrow('recordingFetch: cannot read a request body of type FormData');
    expect(real.calls).toEqual([]);
  });

  describe('save', () => {
    it('is called with the cassette after each recorded response', async () => {
      const cassette: Cassette = [];
      const saved: unknown[] = [];
      const fetch = recordingFetch(numberedFetch(), cassette, {
        save: (given) => {
          expect(given).toBe(cassette);
          saved.push(structuredClone(given));
        },
      });

      await (await ask(fetch, 'a')).text();
      await (await ask(fetch, 'a')).text();
      await fetch.close();
      expect(saved).toEqual([
        [entryOf('a', { reply: 1 })],
        [entryOf('a', { reply: 1 }, { reply: 2 })],
      ]);
    });

    it('is not called for a response that is not recorded', async () => {
      const saved: unknown[] = [];
      const real = fakeFetch(() => json({ error: 'no' }, { status: 500 }));

      await ask(
        recordingFetch(real, [], {
          save: (cassette) => {
            saved.push(cassette);
          },
        }),
        'a',
      );

      expect(saved).toEqual([]);
    });

    it('waits for saves at recorder close, not live response delivery', async () => {
      const saving = Promise.withResolvers<void>();
      const save = Promise.withResolvers<void>();
      const fetch = recordingFetch(numberedFetch(), [], {
        save: () => {
          saving.resolve();
          return save.promise;
        },
      });
      const response = await ask(fetch, 'a');
      expect(await response.json()).toEqual({ reply: 1 });
      await saving.promise;
      const close = fetch.close().then(() => 'closed');
      try {
        expect(await Promise.race([close, nextTurn('pending')])).toBe('pending');
      } finally {
        save.resolve();
        await close;
      }
    });

    it('reports both thrown and rejected save errors from close', async () => {
      const throwing = recordingFetch(numberedFetch(), [], {
        save: () => {
          throw new Error('disk is full');
        },
      });
      const rejecting = recordingFetch(numberedFetch(), [], {
        save: () => Promise.reject(new Error('disk is full')),
      });

      for (const record of [throwing, rejecting]) {
        const reply = await ask(record, 'a');
        expect(reply.ok).toBe(true);
        await reply.text();
        await expect(record.close()).rejects.toThrow(/cannot save cassette.*Error: disk is full/);
      }
    });
  });
});
