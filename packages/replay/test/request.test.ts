import { describe, expect, it } from 'vitest';
import { type Cassette, recordingFetch, replayFetch } from '../src/index.js';
import { CHAT, json, numberedFetch } from './helpers.js';

type Call = Parameters<typeof fetch>;

interface Options {
  matchHeaders?: readonly string[];
  redactQuery?: readonly string[];
}

/**
 * True when `second` is the same request as `first`: a recording of `first` has a replay for `second`.
 * It goes through `recordingFetch` and `replayFetch`, so it checks that both read a request in the same way.
 */
async function isSameRequest(first: Call, second: Call, options: Options = {}): Promise<boolean> {
  const cassette: Cassette = [];
  const record = recordingFetch(numberedFetch(), cassette, options);
  await (await record(...first)).text();
  await record.close();
  const response = await replayFetch(cassette, options)(...second);
  return response.status === 200;
}

const post = (body: string): Call => [CHAT, { method: 'POST', body }];

describe('the body of a request', () => {
  it('is the same JSON in any order of keys, any white space and any spelling of a number', async () => {
    expect(
      await isSameRequest(
        post('{"a":1,"b":[1,2],"c":{"x":null}}'),
        post(' { "c": {"x": null}, "b": [1, 2.0], "a": 1e0 } '),
      ),
    ).toBe(true);
  });

  it('is another request when a value, an item or a key differs', async () => {
    const first = post('{"a":1,"b":[1,2]}');

    expect(await isSameRequest(first, post('{"a":2,"b":[1,2]}'))).toBe(false);
    expect(await isSameRequest(first, post('{"a":1,"b":[2,1]}'))).toBe(false);
    expect(await isSameRequest(first, post('{"a":1,"b":[1,2],"c":1}'))).toBe(false);
    expect(await isSameRequest(first, post('{"a":1}'))).toBe(false);
  });

  it('is another request than a request without a body', async () => {
    expect(await isSameRequest([CHAT], post('{}'))).toBe(false);
    expect(await isSameRequest(post('{}'), [CHAT])).toBe(false);
    expect(await isSameRequest([CHAT], [CHAT])).toBe(true);
    expect(await isSameRequest([CHAT], [CHAT, { method: 'GET', body: null }])).toBe(true);
  });

  it('matches JSON null apart from an absent body on the same target', async () => {
    expect(await isSameRequest(post(''), post('null'))).toBe(false);
    expect(await isSameRequest(post('null'), post(''))).toBe(false);
    expect(await isSameRequest(post('null'), post(' null '))).toBe(true);
  });

  it('is compared as text when it is not JSON', async () => {
    expect(await isSameRequest(post('a=1&b=2'), post('a=1&b=2'))).toBe(true);
    expect(await isSameRequest(post('a=1&b=2'), post('a=1&b=3'))).toBe(false);
    expect(await isSameRequest(post('a=1&b=2'), post('a=1& b=2'))).toBe(false);
  });

  it('is another request when its text is a JSON string and the other text is not', async () => {
    expect(await isSameRequest(post('"abc"'), post('abc'))).toBe(false);
  });

  // `fetch` sends a lone surrogate in a string as U+FFFD, so the cassette compares it as U+FFFD.
  it('has a lone surrogate in its text compared as the replacement character', async () => {
    expect(await isSameRequest(post('a=\ud800'), post('a=\ufffd'))).toBe(true);
    expect(await isSameRequest(post('a=\ud800'), post('a=b'))).toBe(false);
  });

  it('uses one answer queue for wire-identical JSON from direct and native Request bodies', async () => {
    const init = {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"a":"\ud800"}',
    };
    const upstream = numberedFetch();
    const rows: Cassette = [];
    const record = recordingFetch(upstream, rows);
    expect(await (await record(CHAT, init)).json()).toEqual({ reply: 1 });
    expect(await (await record(new Request(CHAT, init))).json()).toEqual({ reply: 2 });
    await record.close();
    expect(upstream.calls.map((call) => call.body)).toEqual(['{"a":"�"}', '{"a":"�"}']);
    expect(rows.map((entry) => entry.request.body)).toEqual([{ a: '�' }]);
    const replay = replayFetch(rows);
    expect(await (await replay(new Request(CHAT, init))).json()).toEqual({ reply: 1 });
    expect(await (await replay(CHAT, init)).json()).toEqual({ reply: 2 });
    expect(await isSameRequest(post(init.body), post('{"a":"\\ud800"}'))).toBe(false);
  });

  it('is a text when the JSON has a lone surrogate or is nested deeper than 500 levels', async () => {
    const deep = `${'['.repeat(600)}${']'.repeat(600)}`;

    expect(await isSameRequest(post('{"a":"\\ud800"}'), post('{"a":"\\ud800"}'))).toBe(true);
    expect(await isSameRequest(post('{"a":"\\ud800"}'), post('{"a":"\\ud801"}'))).toBe(false);
    expect(await isSameRequest(post(deep), post(deep))).toBe(true);
    expect(await isSameRequest(post(deep), post(`${deep} `))).toBe(false);
  });

  it.each(['1e400', '\ufeff{}'])(
    'matches noncanonical JSON %j only as exact text',
    async (text) => {
      expect(await isSameRequest(post(text), post(text))).toBe(true);
      expect(await isSameRequest(post(text), post(`${text} `))).toBe(false);
    },
  );

  it('can be a URLSearchParams, or bytes of UTF-8 text, as it can be a string', async () => {
    const text = '{"q":"héllo"}';
    const bytes = new TextEncoder().encode(text);
    // A view on a part of a larger buffer: the bytes outside the view are not the body.
    const inLargerBuffer = new Uint8Array([1, 2, ...bytes, 3]).subarray(2, 2 + bytes.length);
    const form = 'a=1&b=%C3%A9';

    expect(await isSameRequest(post(text), [CHAT, { method: 'POST', body: bytes }])).toBe(true);
    expect(await isSameRequest(post(text), [CHAT, { method: 'POST', body: inLargerBuffer }])).toBe(
      true,
    );
    expect(await isSameRequest(post(text), [CHAT, { method: 'POST', body: bytes.buffer }])).toBe(
      true,
    );
    expect(
      await isSameRequest(post(form), [CHAT, { method: 'POST', body: new URLSearchParams(form) }]),
    ).toBe(true);
  });

  it.each([
    ['a FormData', () => new FormData(), 'FormData'],
    ['a Blob', () => new Blob(['{}']), 'Blob'],
    ['a stream', () => new ReadableStream<Uint8Array>(), 'ReadableStream'],
    ['an iterable', () => [new Uint8Array(1)], 'Array'],
  ])('cannot be %s: both wrappers reject the call and name the type', async (_name, body, type) => {
    const call: Call = [CHAT, { method: 'POST', body: body() as NonNullable<RequestInit['body']> }];

    await expect(recordingFetch(numberedFetch(), [])(...call)).rejects.toThrow(
      `recordingFetch: cannot read a request body of type ${type}`,
    );
    await expect(replayFetch([])(...call)).rejects.toThrow(
      `replayFetch: cannot read a request body of type ${type}`,
    );
  });

  it('cannot be bytes that are not UTF-8 text', async () => {
    const call: Call = [CHAT, { method: 'POST', body: new Uint8Array([0xff, 0xfe, 0x00]) }];

    await expect(replayFetch([])(...call)).rejects.toThrow(
      'replayFetch: the request body is not UTF-8 text',
    );
  });
});

describe('the method and the URL of a request', () => {
  it('make another request when the method differs, and are the same in any case of letters', async () => {
    expect(await isSameRequest([CHAT, { method: 'POST' }], [CHAT, { method: 'PUT' }])).toBe(false);
    expect(await isSameRequest([CHAT, { method: 'POST' }], [CHAT, { method: 'post' }])).toBe(true);
    expect(await isSameRequest([CHAT], [CHAT, { method: 'get' }])).toBe(true);
  });

  it('are the same when only the order of the query, the fragment, the case of the host or the default port differ', async () => {
    const url = 'https://api.example.test/v1/chat?b=2&a=1';

    expect(await isSameRequest([url], ['https://api.example.test/v1/chat?a=1&b=2'])).toBe(true);
    expect(await isSameRequest([url], [`${url}#top`])).toBe(true);
    expect(await isSameRequest([url], ['HTTPS://API.EXAMPLE.TEST:443/v1/chat?b=2&a=1'])).toBe(true);
    expect(await isSameRequest([url], [new URL(url)])).toBe(true);
  });

  it('make another request when the host, the port, the path or a query value differs', async () => {
    const url = 'https://api.example.test/v1/chat?a=1';

    expect(await isSameRequest([url], ['https://other.example.test/v1/chat?a=1'])).toBe(false);
    expect(await isSameRequest([url], ['https://api.example.test:8443/v1/chat?a=1'])).toBe(false);
    expect(await isSameRequest([url], ['https://api.example.test/v2/chat?a=1'])).toBe(false);
    expect(await isSameRequest([url], ['https://api.example.test/v1/chat?a=2'])).toBe(false);
    expect(await isSameRequest([url], ['https://api.example.test/v1/chat'])).toBe(false);
    expect(await isSameRequest([url], ['http://api.example.test/v1/chat?a=1'])).toBe(false);
  });

  it('keep the order of a query name that repeats', async () => {
    const first = 'https://api.example.test/v1/chat?id=1&id=2';

    expect(await isSameRequest([first], ['https://api.example.test/v1/chat?id=2&id=1'])).toBe(
      false,
    );
  });

  // `fetch` refuses a URL with a user name, but another `fetch` function, such as a client of its own,
  // can get one. The cassette must not keep the password.
  it('are stored with no fragment, no user name and no password', async () => {
    const cassette: Cassette = [];
    const real: typeof fetch = async () => json({ ok: true });

    const record = recordingFetch(real, cassette);
    await (await record('https://user:secret@api.example.test/v1/chat?b=2&a=1#top')).text();
    await record.close();

    expect(cassette[0]?.request.url).toBe('https://api.example.test/v1/chat?a=1&b=2');
  });

  it('must be an absolute URL', async () => {
    await expect(recordingFetch(numberedFetch(), [])('/v1/chat')).rejects.toThrow(
      'recordingFetch: the request URL must be an absolute URL',
    );
    await expect(replayFetch([])('v1/chat')).rejects.toThrow(
      'replayFetch: the request URL must be an absolute URL',
    );
  });
});

describe('a Request as the input', () => {
  it('is the same request as the URL and the init that make it, and its body stays unused', async () => {
    const cassette: Cassette = [];
    const real = numberedFetch();
    const request = new Request(CHAT, { method: 'POST', body: '{"question":"a"}' });

    const record = recordingFetch(real, cassette);
    await (await record(request)).text();
    await record.close();

    expect(request.bodyUsed).toBe(false);
    expect(real.calls.map(({ body }) => body)).toEqual(['{"question":"a"}']);
    expect(cassette[0]?.request).toEqual({ method: 'POST', url: CHAT, body: { question: 'a' } });
    const response = await replayFetch(cassette)(CHAT, {
      method: 'POST',
      body: '{"question":"a"}',
    });
    expect(response.status).toBe(200);
    const again = await replayFetch(cassette)(
      new Request(CHAT, { method: 'POST', body: '{"question":"a"}' }),
    );
    expect(again.status).toBe(200);
  });

  it('does not use up the body of the request in a replay either', async () => {
    const cassette: Cassette = [];
    const record = recordingFetch(numberedFetch(), cassette);
    await (await record(...post('{"question":"a"}'))).text();
    await record.close();
    const request = new Request(CHAT, { method: 'POST', body: '{"question":"a"}' });

    await replayFetch(cassette)(request);

    expect(request.bodyUsed).toBe(false);
  });

  it('takes the method, the headers and the body of the init over those of the request', async () => {
    const request = new Request(CHAT, {
      method: 'POST',
      body: '{"question":"a"}',
      headers: { 'x-tenant': 'one' },
    });
    const options = { matchHeaders: ['x-tenant'] };

    expect(
      await isSameRequest(
        [CHAT, { method: 'PUT', body: '{"question":"b"}', headers: { 'x-tenant': 'two' } }],
        [request, { method: 'PUT', body: '{"question":"b"}', headers: { 'x-tenant': 'two' } }],
        options,
      ),
    ).toBe(true);
    expect(
      await isSameRequest(
        [CHAT, { method: 'POST', body: '{"question":"a"}', headers: { 'x-tenant': 'one' } }],
        [request],
        options,
      ),
    ).toBe(true);
  });

  it('cannot have a multipart body', async () => {
    const body = new FormData();
    body.set('field', 'value');
    const request = new Request(CHAT, { method: 'POST', body });

    await expect(replayFetch([])(request)).rejects.toThrow(
      'replayFetch: cannot read a multipart request body',
    );
  });
});

describe('the matchHeaders option', () => {
  const tenant = (value: string, extra: Record<string, string> = {}): Call => [
    CHAT,
    { method: 'POST', body: '{}', headers: { 'x-tenant': value, ...extra } },
  ];

  it('leaves the headers out of the request by default', async () => {
    const first: Call = [
      CHAT,
      {
        method: 'POST',
        body: '{}',
        headers: { authorization: 'Bearer real-key', 'user-agent': 'sdk/1' },
      },
    ];
    const second: Call = [
      CHAT,
      {
        method: 'POST',
        body: '{}',
        headers: { authorization: 'Bearer replay', 'x-stainless-retry-count': '1' },
      },
    ];

    expect(await isSameRequest(first, second)).toBe(true);
    expect(await isSameRequest(tenant('one'), tenant('two'))).toBe(true);
  });

  it('compares the value of each named header, and no other header', async () => {
    const options = { matchHeaders: ['x-tenant'] };

    expect(
      await isSameRequest(tenant('one'), tenant('one', { authorization: 'other' }), options),
    ).toBe(true);
    expect(await isSameRequest(tenant('one'), tenant('two'), options)).toBe(false);
    expect(await isSameRequest(tenant('one'), post('{}'), options)).toBe(false);
    expect(await isSameRequest(post('{}'), tenant('one'), options)).toBe(false);
    expect(await isSameRequest(post('{}'), post('{}'), options)).toBe(true);
  });

  it('takes names in any case, and headers from a Headers, a record or a list of pairs', async () => {
    const options = { matchHeaders: ['X-Tenant'] };
    const withHeaders = (headers: NonNullable<RequestInit['headers']>): Call => [
      CHAT,
      { method: 'POST', body: '{}', headers },
    ];

    const forms = [
      new Headers({ 'x-tenant': 'one' }),
      { 'X-TENANT': 'one' },
      [['x-Tenant', 'one']] as [string, string][],
    ];
    for (const first of forms) {
      for (const second of forms) {
        expect(await isSameRequest(withHeaders(first), withHeaders(second), options)).toBe(true);
      }
    }
  });

  it('stores the value of a named header in the entry, with its name in lower case', async () => {
    const cassette: Cassette = [];

    const record = recordingFetch(numberedFetch(), cassette, {
      matchHeaders: ['X-Tenant', 'x-missing'],
    });
    await (await record(...tenant('one'))).text();
    await record.close();

    expect(cassette[0]?.request).toEqual({
      method: 'POST',
      url: CHAT,
      headers: { 'x-tenant': 'one' },
      body: {},
    });
  });

  it('must be the same when the cassette is recorded and when it is replayed', async () => {
    const cassette: Cassette = [];
    const record = recordingFetch(numberedFetch(), cassette, { matchHeaders: ['x-tenant'] });
    await (await record(...tenant('one'))).text();
    await record.close();

    const without = await replayFetch(cassette)(...tenant('one'));
    const withIt = await replayFetch(cassette, { matchHeaders: ['x-tenant'] })(...tenant('one'));

    expect(without.status).toBe(404);
    expect(withIt.status).toBe(200);
  });
});

// A cassette is a file that people commit: a key in the URL would stay in it.
describe('the query of a request', () => {
  const withQuery = (query: string) => `${CHAT}?${query}`;

  it('refuses the parameter in a string, a URL and a Request alike, and reads its percent-encoded name', async () => {
    for (const url of [withQuery('key=s3cr3t'), withQuery('%6Bey=s3cr3t')]) {
      for (const input of [url, new URL(url), new Request(url)]) {
        await expect(recordingFetch(numberedFetch(), [])(input)).rejects.toThrow(
          'the query parameter "key"',
        );
        await expect(replayFetch([])(input)).rejects.toThrow('the query parameter "key"');
      }
    }
  });

  it('does not refuse a parameter whose name holds no credential word, or a token in the fragment', async () => {
    const cassette: Cassette = [];
    const query = 'api-version=1&author=2&design=3&sigma=4&signal=5';

    const record = recordingFetch(numberedFetch(), cassette);
    await (await record(`${withQuery(query)}#access_token=s3cr3t`)).text();
    await record.close();

    expect(cassette[0]?.request.url).toBe(withQuery(query));
    expect((await replayFetch(cassette)(withQuery(query))).status).toBe(200);
  });

  it('keeps REDACTED for the value of a parameter that redactQuery names, and sends the real value', async () => {
    const cassette: Cassette = [];
    const real = numberedFetch();

    const record = recordingFetch(real, cassette, { redactQuery: ['key'] });
    await (await record(withQuery('q=1&key=s3cr3t'))).text();
    await record.close();

    expect(real.calls.map(({ url }) => url)).toEqual([withQuery('q=1&key=s3cr3t')]);
    expect(cassette[0]?.request.url).toBe(withQuery('key=REDACTED&q=1'));
    expect(JSON.stringify(cassette)).not.toContain('s3cr3t');
  });

  it('finds the request in a replay whatever the value of a redacted parameter is, but not without it', async () => {
    const options = { redactQuery: ['key'] };
    const recorded = withQuery('q=1&key=first');

    expect(await isSameRequest([recorded], [withQuery('key=second&q=1')], options)).toBe(true);
    expect(await isSameRequest([recorded], [withQuery('key=second&q=2')], options)).toBe(false);
    expect(await isSameRequest([recorded], [withQuery('q=1')], options)).toBe(false);
    expect(await isSameRequest([withQuery('q=1')], [recorded], options)).toBe(false);
  });

  it('must be named when the cassette is replayed, as when it is recorded', async () => {
    const cassette: Cassette = [];
    const record = recordingFetch(numberedFetch(), cassette, { redactQuery: ['key'] });
    await (await record(withQuery('key=a'))).text();
    await record.close();

    await expect(replayFetch(cassette)(withQuery('key=b'))).rejects.toThrow(
      'replayFetch: the request URL has the query parameter "key"',
    );
    const replay = replayFetch(cassette, { redactQuery: ['key'] });
    expect((await replay(withQuery('key=b'))).status).toBe(200);
  });

  it('takes the names in any case, with or without _ and -, redacts each repeat, and redacts any name that it gets', async () => {
    const cassette: Cassette = [];
    const record = recordingFetch(numberedFetch(), cassette, {
      redactQuery: ['API_KEY', 'session'],
    });

    await (await record(withQuery('apiKey=a&x=1&apiKey=b&session=c'))).text();
    await record.close();

    expect(cassette[0]?.request.url).toBe(
      withQuery('apiKey=REDACTED&apiKey=REDACTED&session=REDACTED&x=1'),
    );
  });
});

// A header name and a JSON key come from the caller. Used as the key of a plain object, `__proto__`
// would set a prototype and lose the value.
describe('names that are special in an object', () => {
  it('keeps a header named __proto__ or constructor, and the same keys in a JSON body, as plain data', async () => {
    const headers: [string, string][] = [
      ['__proto__', 'one'],
      ['constructor', 'two'],
    ];
    const body = '{"__proto__":{"polluted":true},"constructor":{"prototype":1}}';
    const options = { matchHeaders: ['__proto__', 'constructor'] };
    const call: Call = [CHAT, { method: 'POST', headers, body }];
    const cassette: Cassette = [];

    const record = recordingFetch(numberedFetch(), cassette, options);
    await (await record(...call)).text();
    await record.close();

    const request = cassette[0]?.request;
    expect(Object.keys(request?.headers ?? {})).toEqual(['__proto__', 'constructor']);
    expect(Object.hasOwn(request?.headers ?? {}, '__proto__')).toBe(true);
    expect(Object.keys(request?.body as object)).toEqual(['__proto__', 'constructor']);
    expect(JSON.parse(JSON.stringify(cassette))).toEqual(cassette);
    expect((await replayFetch(cassette, options)(...call)).status).toBe(200);
    expect('polluted' in {}).toBe(false);
    const other: Call = [CHAT, { method: 'POST', headers: [['__proto__', 'x']], body }];
    expect((await replayFetch(cassette, options)(...other)).status).toBe(404);
  });

  it('redacts a query parameter named __proto__ or constructor, and does not take a name for a credential by mistake', async () => {
    const cassette: Cassette = [];
    const url = `${CHAT}?__proto__=a&constructor=b&toString=c`;

    const record = recordingFetch(numberedFetch(), cassette, {
      redactQuery: ['__proto__', 'constructor'],
    });
    await (await record(url)).text();
    await record.close();
    await recordingFetch(numberedFetch(), [])(url);

    expect(cassette[0]?.request.url).toBe(
      `${CHAT}?__proto__=REDACTED&constructor=REDACTED&toString=c`,
    );
  });
});
