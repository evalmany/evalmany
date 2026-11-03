import { describe, expect, it } from 'vitest';
import {
  type Cassette,
  type RecordingOptions,
  type ReplayOptions,
  recordingFetch,
  replayFetch,
} from '../src/index.js';
import { ask, CHAT, entryOf, numberedFetch } from './helpers.js';

/** A request entry of a cassette with `change` applied to it, as a value that no type has checked. */
function entryWith(change: Record<string, unknown>): unknown {
  return { ...entryOf('a', 'a1'), ...change };
}

function requestWith(change: Record<string, unknown>): unknown {
  return entryWith({ request: { method: 'POST', url: CHAT, body: { question: 'a' }, ...change } });
}

function responseWith(change: Record<string, unknown>): unknown {
  return entryWith({ responses: [{ status: 200, body: 'a1', ...change }] });
}

function streamedResponseWith(change: Record<string, unknown>): unknown {
  return entryWith({
    responses: [
      {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
        chunks: ['data: one\n\n'],
        ...change,
      },
    ],
  });
}
const STATUS =
  'cassette[0].responses[0].status must be an integer from 200 to 299, but not 204 or 205, got';

describe('a cassette that is not a cassette', () => {
  it.each([
    ['is not an array', {}, 'the cassette must be an array of entries, got {}'],
    [
      'is a string',
      'cassette.json',
      'the cassette must be an array of entries, got "cassette.json"',
    ],
    ['is null', null, 'the cassette must be an array of entries, got null'],
    [
      'has an entry that is not an object',
      ['x'],
      'cassette[0] must be an object with a request and responses, got "x"',
    ],
    [
      'has an entry without a request',
      [entryWith({ request: undefined })],
      'cassette[0].request must be an object, got undefined',
    ],
    [
      'has a request without a method',
      [requestWith({ method: undefined })],
      'cassette[0].request.method must be an HTTP method such as "POST", got undefined',
    ],
    [
      'has a request with an empty method',
      [requestWith({ method: ' ' })],
      'cassette[0].request.method must be an HTTP method such as "POST", got " "',
    ],
    [
      'has a request with a relative URL',
      [requestWith({ url: '/v1/chat' })],
      'cassette[0].request.url must be an absolute URL, got "/v1/chat"',
    ],
    [
      'has a request with a body and a text',
      [requestWith({ text: 'a=1' })],
      'cassette[0].request has a body and a text: it can have only one of them',
    ],
    [
      'has a request whose text is not a string',
      [requestWith({ body: undefined, text: 5 })],
      'cassette[0].request.text must be a string, got 5',
    ],
    [
      'has request headers that are not an object',
      [requestWith({ headers: 'x-a: 1' })],
      'cassette[0].request.headers must be an object of header values, got "x-a: 1"',
    ],
    [
      'has a request header that is not a string',
      [requestWith({ headers: { 'x-a': 1 } })],
      'cassette[0].request.headers["x-a"] must be a string, got 1',
    ],
    [
      'has a request header twice, in two cases',
      [requestWith({ headers: { 'X-A': '1', 'x-a': '1' } })],
      'cassette[0].request.headers has the header "x-a" twice, in two cases',
    ],
    [
      'has a request that is not JSON',
      [requestWith({ body: { n: 1n } })],
      'cassette[0].request is not JSON',
    ],
    [
      'has an entry without responses',
      [entryWith({ responses: undefined })],
      'cassette[0].responses must be an array with at least one response, got undefined',
    ],
    [
      'has an entry with an empty list of responses',
      [entryWith({ responses: [] })],
      'cassette[0].responses must be an array with at least one response, got []',
    ],
    [
      'has a response that is not an object',
      [entryWith({ responses: [5] })],
      'cassette[0].responses[0] must be an object with a status and a body, got 5',
    ],
    [
      'has a response without a body',
      [responseWith({ body: undefined })],
      'cassette[0].responses[0].body is missing: a response has a JSON body',
    ],
    ['has a response with a status of 199', [responseWith({ status: 199 })], `${STATUS} 199`],
    ['has a response with a status of 404', [responseWith({ status: 404 })], `${STATUS} 404`],
    ['has a response with a status of 204', [responseWith({ status: 204 })], `${STATUS} 204`],
    ['has a response with a status of 205', [responseWith({ status: 205 })], `${STATUS} 205`],
    ['has a response with a status of 300', [responseWith({ status: 300 })], `${STATUS} 300`],
    [
      'has a response whose status is not an integer',
      [responseWith({ status: 200.5 })],
      `${STATUS} 200.5`,
    ],
    [
      'has a response whose status is a string',
      [responseWith({ status: '200' })],
      `${STATUS} "200"`,
    ],
    [
      'has the same request twice',
      [entryOf('a', 'a1'), entryOf('b', 'b1'), entryOf('a', 'a2')],
      'cassette[2] has the same request as cassette[0]; keep one entry',
    ],
  ])('is refused by replayFetch and by recordingFetch when it %s', (_name, cassette, message) => {
    expect(() => replayFetch(cassette as Cassette)).toThrow(`replayFetch: ${message}`);
    expect(() => recordingFetch(numberedFetch(), cassette as Cassette)).toThrow(
      `recordingFetch: ${message}`,
    );
  });

  it.each([200, 201, 206, 299])('accepts a response with the status %i', async (status) => {
    const cassette = [responseWith({ status })] as Cassette;

    expect(() => recordingFetch(numberedFetch(), cassette)).not.toThrow();
    expect((await ask(replayFetch(cassette), 'a')).status).toBe(status);
  });

  it.each([
    [
      'has no headers',
      [streamedResponseWith({ headers: undefined })],
      'cassette[0].responses[0].headers must be an object of header values, got undefined',
    ],
    [
      'has chunks that are not an array',
      [streamedResponseWith({ chunks: 'data: one\\n\\n' })],
      'cassette[0].responses[0].chunks must be an array of text chunks, got "data: one\\\\n\\\\n"',
    ],
    [
      'has a chunk that is not text',
      [streamedResponseWith({ chunks: [5] })],
      'cassette[0].responses[0].chunks[0] must be a string, got 5',
    ],
    [
      'has a JSON body and chunks',
      [streamedResponseWith({ body: { answer: 'one' } })],
      'cassette[0].responses[0] has a body and chunks: it can have only one',
    ],
  ])('is refused when it has a streamed response that %s', (_name, cassette, message) => {
    expect(() => replayFetch(cassette as Cassette)).toThrow(`replayFetch: ${message}`);
    expect(() => recordingFetch(numberedFetch(), cassette as Cassette)).toThrow(
      `recordingFetch: ${message}`,
    );
  });

  it('names the entry that is wrong, also when it is not the first', () => {
    const cassette = [entryOf('a', 'a1'), responseWith({ status: 500 })] as Cassette;

    expect(() => replayFetch(cassette)).toThrow('replayFetch: cassette[1].responses[0].status');
  });

  it('finds two entries that are the same request in another spelling', () => {
    const first = entryOf('a', 'a1');
    const second = {
      request: { method: 'post', url: `${CHAT}#top`, body: { question: 'a' } },
      responses: [{ status: 200, body: 'a2' }],
    };

    expect(() => replayFetch([first, second])).toThrow(
      'cassette[1] has the same request as cassette[0]',
    );
  });

  it('is accepted when the request is written by hand, in another spelling than the recorder writes', async () => {
    const cassette: Cassette = [
      {
        request: {
          method: 'post',
          url: 'https://User:Secret@API.example.test:443/v1/chat?b=2&a=1#top',
          headers: { 'X-Tenant': 'one' },
          body: { question: 'a' },
        },
        responses: [{ status: 200, body: 'a1' }],
      },
    ];
    const fetch = replayFetch(cassette, { matchHeaders: ['x-tenant'] });

    const response = await fetch('https://api.example.test/v1/chat?a=1&b=2', {
      method: 'POST',
      headers: { 'x-tenant': 'one' },
      body: '{"question":"a"}',
    });

    expect(await response.json()).toBe('a1');
  });
});

describe('the options', () => {
  it.each([
    ['are not an object', 'x-tenant', 'options must be an object, got "x-tenant"'],
    [
      'have matchHeaders that is not an array',
      { matchHeaders: 'x-tenant' },
      'matchHeaders must be an array of header names, got "x-tenant"',
    ],
    [
      'have a header name that is not a string',
      { matchHeaders: [5] },
      'matchHeaders must hold header names such as "x-tenant", got 5',
    ],
    [
      'have an empty header name',
      { matchHeaders: [''] },
      'matchHeaders must hold header names such as "x-tenant", got ""',
    ],
    [
      'have a header name with a space',
      { matchHeaders: ['x tenant'] },
      'matchHeaders must hold header names such as "x-tenant", got "x tenant"',
    ],
    [
      'have matchHeaders that names a header that holds a credential',
      { matchHeaders: ['x-tenant', 'Authorization'] },
      'matchHeaders must not name a header that holds a credential, got "Authorization". The cassette keeps the value of each header that it names.',
    ],
    [
      'have redactQuery that is not an array',
      { redactQuery: 'key' },
      'redactQuery must be an array of query parameter names, got "key"',
    ],
    [
      'have a query parameter name that is not a string',
      { redactQuery: [5] },
      'redactQuery must hold query parameter names such as "key", got 5',
    ],
    [
      'have an empty query parameter name',
      { redactQuery: [''] },
      'redactQuery must hold query parameter names such as "key", got ""',
    ],
    [
      'have a query parameter name of only _ and -',
      { redactQuery: ['_-'] },
      'redactQuery must hold query parameter names such as "key", got "_-"',
    ],
  ])('are refused by both functions when they %s', (_name, options, message) => {
    expect(() => replayFetch([], options as ReplayOptions)).toThrow(`replayFetch: ${message}`);
    expect(() => recordingFetch(numberedFetch(), [], options as RecordingOptions)).toThrow(
      `recordingFetch: ${message}`,
    );
  });

  it.each(['authorization', 'Proxy-Authorization', 'X-API-KEY', 'api-key', 'COOKIE'])(
    'refuse the header %s in matchHeaders, in any case, in both functions',
    (name) => {
      const message = `matchHeaders must not name a header that holds a credential, got "${name}"`;

      expect(() => replayFetch([], { matchHeaders: [name] })).toThrow(`replayFetch: ${message}`);
      expect(() => recordingFetch(numberedFetch(), [], { matchHeaders: [name] })).toThrow(
        `recordingFetch: ${message}`,
      );
    },
  );

  it('accept a header whose name only starts with the name of a credential header', () => {
    const matchHeaders = ['x-api-version', 'authorization-scope', 'cookies', 'x-api-key-id'];

    expect(() => replayFetch([], { matchHeaders })).not.toThrow();
    expect(() => recordingFetch(numberedFetch(), [], { matchHeaders })).not.toThrow();
  });

  it.each([
    ['an empty text', '', 'hint must be a non-empty string, got ""'],
    ['a blank text', '  ', 'hint must be a non-empty string, got "  "'],
    ['a number', 5, 'hint must be a non-empty string, got 5'],
  ])('refuse %s as the hint of replayFetch', (_name, hint, message) => {
    expect(() => replayFetch([], { hint } as ReplayOptions)).toThrow(`replayFetch: ${message}`);
  });

  it.each([
    ['an empty string', '', 'mode must be "record" or "auto", got ""'],
    ['an unknown mode', 'replay', 'mode must be "record" or "auto", got "replay"'],
    ['a number', 5, 'mode must be "record" or "auto", got 5'],
  ])('refuse %s as the mode of recordingFetch', (_name, mode, message) => {
    expect(() =>
      recordingFetch(numberedFetch(), [], { mode } as unknown as RecordingOptions),
    ).toThrow(`recordingFetch: ${message}`);
  });

  it('refuse a fetch and a save that are not functions', () => {
    expect(() => recordingFetch('fetch' as unknown as typeof fetch, [])).toThrow(
      'recordingFetch: fetch must be a function, got "fetch"',
    );
    expect(() =>
      recordingFetch(numberedFetch(), [], { save: 'file' } as unknown as RecordingOptions),
    ).toThrow('recordingFetch: save must be a function, got "file"');
  });

  // `{ ...defaults, ...options }` would let an explicit `undefined` beat a default.
  it('take each option as not given when it is undefined', async () => {
    const nothing = { matchHeaders: undefined, redactQuery: undefined, hint: undefined };
    const recording = {
      matchHeaders: undefined,
      redactQuery: undefined,
      mode: undefined,
      save: undefined,
    };

    const replay = replayFetch([entryOf('a', 'a1')], nothing as unknown as ReplayOptions);
    const record = recordingFetch(numberedFetch(), [], recording as unknown as RecordingOptions);

    expect((await replay(CHAT, { method: 'POST', body: '{"question":"a"}' })).status).toBe(200);
    expect((await record(CHAT)).status).toBe(200);
    expect((await replayFetch([], nothing as unknown as ReplayOptions)(CHAT)).status).toBe(404);
  });

  it('accept an options object that is undefined, empty or has empty lists', () => {
    expect(() => replayFetch([], undefined)).not.toThrow();
    expect(() => replayFetch([], {})).not.toThrow();
    expect(() => replayFetch([], { redactQuery: [] })).not.toThrow();
    expect(() => recordingFetch(numberedFetch(), [], { matchHeaders: [] })).not.toThrow();
    expect(() => recordingFetch(numberedFetch(), [], { redactQuery: [] })).not.toThrow();
    expect(() => recordingFetch(numberedFetch(), [], { mode: 'auto' })).not.toThrow();
  });
});
