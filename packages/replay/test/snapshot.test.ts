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

it.each(['ordinary', 'inherited', 'accessors'] as const)(
  'preserves the native Fetch dictionary for %s init members',
  async (kind) => {
    const url = 'https://model.test/';
    const values: RequestInit & { cache: string } = {
      method: 'POST',
      body: 'hello',
      headers: { 'x-tenant': 'one' },
      signal: new AbortController().signal,
      cache: 'no-cache',
      credentials: 'omit',
      integrity: 'sha256-example',
      keepalive: true,
      mode: 'cors',
      redirect: 'manual',
      referrer: 'https://referrer.test/',
      referrerPolicy: 'origin',
    };
    const reads = new Map<string, number>();
    const init: RequestInit =
      kind === 'ordinary' ? { ...values } : Object.create(kind === 'inherited' ? values : null);
    if (kind === 'accessors') {
      for (const [name, value] of Object.entries(values)) {
        Object.defineProperty(init, name, {
          get: () => {
            reads.set(name, (reads.get(name) ?? 0) + 1);
            return value;
          },
        });
      }
    }
    const observed = async (request: Request) => ({
      method: request.method,
      text: await request.text(),
      tenant: request.headers.get('x-tenant'),
      aborted: request.signal.aborted,
      cache: request.cache,
      credentials: request.credentials,
      integrity: request.integrity,
      keepalive: request.keepalive,
      mode: request.mode,
      redirect: request.redirect,
      referrer: request.referrer,
      referrerPolicy: request.referrerPolicy,
    });
    const expected = await observed(new Request(url, values));
    const rows: Cassette = [];
    const record = recordingFetch(
      async (input, given) => Response.json(await observed(new Request(input, given))),
      rows,
      { matchHeaders: ['x-tenant'] },
    );
    expect(await (await record(url, init)).json()).toEqual(expected);
    if (kind === 'accessors') {
      expect(Object.fromEntries(reads)).toEqual(
        Object.fromEntries(Object.keys(values).map((name) => [name, 1])),
      );
    }
    expect(
      await (await replayFetch(rows, { matchHeaders: ['x-tenant'] })(url, values)).json(),
    ).toEqual(expected);
  },
);

it.each(['replay', 'auto', 'record'] as const)(
  'distinguishes null and omitted source signals in %s',
  async (mode) => {
    const url = 'https://model.test/';
    const controller = new AbortController();
    const reason = new Error('source aborted');
    controller.abort(reason);
    const source = () =>
      new Request(url, { method: 'POST', body: 'hello', signal: controller.signal });
    expect(new Request(source(), { signal: null }).signal.aborted).toBe(false);
    const rows: Cassette = [
      {
        request: { method: 'POST', url, text: 'hello' },
        responses: [{ status: 200, body: 'saved' }],
      },
    ];
    const fetch =
      mode === 'replay'
        ? replayFetch(rows)
        : recordingFetch(
            async (input, given) => {
              expect((input as Request).bodyUsed).toBe(false);
              const request = new Request(input, given);
              expect(request.signal.aborted).toBe(false);
              expect(await request.text()).toBe('hello');
              return Response.json('live');
            },
            rows,
            { mode },
          );
    await expect(fetch(source())).rejects.toBe(reason);
    const omitted: RequestInit = {};
    Object.defineProperty(omitted, 'signal', { value: undefined });
    await expect(fetch(source(), omitted)).rejects.toBe(reason);
    let reads = 0;
    const init = Object.create({
      get signal() {
        reads++;
        return null;
      },
    }) as RequestInit;
    expect(await (await fetch(source(), init)).json()).toBe(mode === 'record' ? 'live' : 'saved');
    expect(reads).toBe(1);
  },
);

it.each([undefined, null])('preserves native empty init semantics for %s', async (value) => {
  const url = 'https://model.test/';
  const init = value as RequestInit | undefined;
  const expected = new Request(url, init).method;
  const rows: Cassette = [];
  const record = recordingFetch(
    async (input, given) => Response.json(new Request(input, given).method),
    rows,
  );
  expect(await (await record(url, init)).json()).toBe(expected);
  expect(await (await replayFetch(rows)(url, init)).json()).toBe(expected);
});

it.each(['record', 'auto'] as const)(
  'forwards enumerable own init extensions in %s without rereading Fetch getters',
  async (mode) => {
    const marker = Symbol('custom init');
    const metadata = { trace: 'kept' };
    const init = Object.assign(Object.create({ body: 'hello', inheritedCustom: 'ignored' }), {
      custom: 'kept',
      [marker]: metadata,
    }) as RequestInit & { custom: string };
    let methodReads = 0;
    let topicReads = 0;
    Object.defineProperties(init, {
      method: {
        enumerable: true,
        get: () => {
          methodReads++;
          return methodReads === 1 ? 'POST' : 'GET';
        },
      },
      browsingTopics: {
        enumerable: true,
        get: () => {
          topicReads++;
          return true;
        },
      },
      hidden: { value: 'ignored' },
    });
    const rows: Cassette = [];
    const record = recordingFetch(
      async (input, given) => {
        expect(Reflect.get(given as RequestInit, 'custom')).toBe('kept');
        expect(Reflect.get(given as RequestInit, 'browsingTopics')).toBe(true);
        expect(Reflect.get(given as RequestInit, marker)).toBe(metadata);
        expect(Object.hasOwn(given as RequestInit, 'hidden')).toBe(false);
        expect(Object.hasOwn(given as RequestInit, 'inheritedCustom')).toBe(false);
        const request = new Request(input, given);
        expect(request.method).toBe('POST');
        expect(await request.text()).toBe('hello');
        return Response.json('live');
      },
      rows,
      { mode },
    );
    const pending = record('https://model.test/', init);
    init.custom = 'changed';
    expect(await (await pending).json()).toBe('live');
    expect(methodReads).toBe(1);
    expect(topicReads).toBe(1);
    expect(rows[0]?.request).toEqual({
      method: 'POST',
      url: 'https://model.test/',
      text: 'hello',
    });
  },
);

it('captures Fetch fields before own extension getters mutate inherited members', async () => {
  let method = 'POST';
  const reads: string[] = [];
  const init = Object.create({
    get method() {
      reads.push('method');
      return method;
    },
    body: 'hello',
  }) as RequestInit;
  Object.defineProperty(init, 'extension', {
    enumerable: true,
    get: () => {
      reads.push('extension');
      method = 'DELETE';
      Object.defineProperty(init, 'method', { value: method, enumerable: true });
      return 'kept';
    },
  });
  const rows: Cassette = [];
  const record = recordingFetch(async (input, given) => {
    const request = new Request(input, given);
    expect(request.method).toBe('POST');
    expect(await request.text()).toBe('hello');
    expect(Reflect.get(given as RequestInit, 'extension')).toBe('kept');
    return Response.json('live');
  }, rows);
  expect(await (await record('https://model.test/', init)).json()).toBe('live');
  expect(reads).toEqual(['method', 'extension']);
  expect(rows[0]?.request.method).toBe('POST');
});
