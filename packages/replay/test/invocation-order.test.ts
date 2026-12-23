import { setImmediate } from 'node:timers/promises';
import { expect, it } from 'vitest';
import { type Cassette, recordingFetch, replayFetch } from '../src/index.js';

const url = 'https://model.test/v1';
const init = { method: 'POST', body: '{"prompt":"same"}' };

for (const mode of ['replay', 'auto'] as const) {
  for (const count of [1, 2]) {
    it(`${mode} reserves ${count} replies in invocation order across input forms`, async () => {
      let calls = 0;
      const cassette: Cassette = [
        {
          request: { method: 'POST', url, body: { prompt: 'same' } },
          responses: ['first', 'second'].slice(0, count).map((body) => ({ status: 200, body })),
        },
      ];
      const fetch =
        mode === 'replay'
          ? replayFetch(cassette)
          : recordingFetch(
              async () => {
                calls++;
                return Response.json('live');
              },
              cassette,
              { mode },
            );
      const first = fetch(new Request(url, init));
      const second = fetch(url, init);
      const replies = await Promise.all([first, second]);
      expect(await replies[0]?.json()).toBe('first');
      if (count === 2) expect(await replies[1]?.json()).toBe('second');
      else if (mode === 'auto') expect(await replies[1]?.json()).toBe('live');
      else expect(replies[1]?.status).toBe(404);
      expect(calls).toBe(mode === 'auto' && count === 1 ? 1 : 0);
    });
  }
}

it.each(['auto', 'record'] as const)(
  '%s keeps capture order across overlapping calls and saves',
  async (mode) => {
    const responses = [Promise.withResolvers<Response>(), Promise.withResolvers<Response>()];
    const both = Promise.withResolvers<void>();
    const saving = Promise.withResolvers<void>();
    const appended = Promise.withResolvers<void>();
    const saved = Promise.withResolvers<void>();
    let calls = 0;
    let saves = 0;
    const cassette: Cassette = [];
    if (mode === 'record') {
      cassette.push({
        request: { method: 'POST', url, body: { prompt: 'same' } },
        responses: [{ status: 200, body: 'stale' }],
      });
    }
    const fetch = recordingFetch(
      async () => {
        const response = responses[calls++];
        if (calls === 2) both.resolve();
        if (response === undefined) throw new Error('unexpected upstream call');
        return response.promise;
      },
      cassette,
      {
        mode,
        save: async () => {
          if (++saves === 2) saved.resolve();
          if (saves === 1) appended.resolve();
          await saving.promise;
        },
      },
    );
    const first = fetch(new Request(url, init));
    const second = fetch(url, init);
    await both.promise;
    responses[1]?.resolve(Response.json('second-completed-first'));
    await appended.promise;
    responses[0]?.resolve(Response.json('first-completed-second'));
    await saved.promise;
    saving.resolve();
    await Promise.all([first, second]);
    await fetch.close();
    expect(calls).toBe(2);
    expect(saves).toBe(2);
    expect(cassette[0]?.responses).toEqual([
      { status: 200, body: 'second-completed-first' },
      { status: 200, body: 'first-completed-second' },
    ]);
  },
);

for (const mode of ['record', 'auto', 'replay'] as const) {
  for (const different of ['url', 'method']) {
    it(`${mode} does not block a distinct ${different} behind a stalled Request body`, async () => {
      const release = Promise.withResolvers<void>();
      const started = Promise.withResolvers<void>();
      const otherUrl = different === 'url' ? `${url}/other` : url;
      const otherMethod = different === 'url' ? 'POST' : 'GET';
      const source = new Request(url, {
        method: 'POST',
        duplex: 'half',
        body: new ReadableStream<Uint8Array>({
          async pull(controller) {
            started.resolve();
            await release.promise;
            controller.close();
          },
        }),
      } as RequestInit);
      let calls = 0;
      const cassette: Cassette =
        mode === 'replay'
          ? [
              {
                request: { method: otherMethod, url: otherUrl },
                responses: [{ status: 200, body: 'other' }],
              },
            ]
          : [];
      const fetch =
        mode === 'replay'
          ? replayFetch(cassette)
          : recordingFetch(
              async () => {
                calls++;
                return Response.json('other');
              },
              cassette,
              { mode },
            );
      const first = fetch(source);
      await started.promise;
      let other: Response | undefined;
      const second = fetch(otherUrl, { method: otherMethod }).then((response) => {
        other = response;
      });
      try {
        // A turn of the event loop lets unrelated normalization run without releasing the body.
        await setImmediate();
        expect(other?.status).toBe(200);
        expect(calls).toBe(mode === 'replay' ? 0 : 1);
      } finally {
        release.resolve();
        await Promise.all([first, second]);
        await source.body?.cancel();
      }
    });
  }
}

it('orders equivalent normalized methods and redacted targets together', async () => {
  const target = `${url}?label=REDACTED`;
  const cassette: Cassette = [
    {
      request: { method: 'POST', url: target, body: { prompt: 'same' } },
      responses: [
        { status: 200, body: 'first' },
        { status: 200, body: 'second' },
      ],
    },
  ];
  const fetch = replayFetch(cassette, { redactQuery: ['label'] });
  const first = fetch(new Request(`${url}?label=one`, init));
  const second = fetch('https://MODEL.test:443/v1?label=two', { ...init, method: 'post' });
  expect(await (await first).json()).toBe('first');
  expect(await (await second).json()).toBe('second');
});
