import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { infrastructureError, isInfrastructureError } from '@evalmany/core';
import { afterEach, expect, it, vi } from 'vitest';
import { openaiDecisions } from '../src/openai.js';
import { typesafeDecisions } from '../src/typesafe.js';

interface Step {
  status?: number;
  headers?: Record<string, string>;
  exception?:
    | 'fetch-failed'
    | 'connection-reset'
    | 'fetch-failed-with-cause'
    | 'coded-error'
    | 'renamed-error'
    | 'custom-type-error'
    | 'type-error-subclass'
    | 'transparent-proxy'
    | 'proxy-inspection-error'
    | 'uncoded-fetch-error'
    | 'unrecognized-fetch-code'
    | 'error'
    | 'syntax-error'
    | 'infrastructure-error';
  stall?: boolean;
  body?: string;
  endsAtMs?: number;
}
interface Row {
  id: string;
  steps: Step[];
  delaysMs?: number[];
  timeoutMs?: number;
  calls: number;
  error?: string;
  httpCause?: number;
  timeoutCause?: boolean;
  failureCause?: string;
}
const fixture = JSON.parse(
  readFileSync(new URL('../../../spec/fixtures/decisions/http.json', import.meta.url), 'utf8'),
) as {
  nowMs: number;
  cases: Row[];
  invalidEnvelopeConstants: string[];
  errorBodyPrefix: string;
  errorBodies: { id: string; bytes: number; error: string }[];
};
const wire = JSON.parse(
  readFileSync(new URL('../../../spec/fixtures/decisions/cases.json', import.meta.url), 'utf8'),
).wire;
const typescriptOnlyCases: Row[] = [
  {
    id: 'type-error-subclass-is-not-retried',
    steps: [
      { exception: 'type-error-subclass' },
      { exception: 'type-error-subclass' },
      { exception: 'type-error-subclass' },
    ],
    delaysMs: [],
    calls: 1,
    error: 'save failed',
  },
  {
    id: 'transparent-type-error-proxy-recovers',
    steps: [{ exception: 'transparent-proxy' }, { status: 200 }],
    delaysMs: [500],
    calls: 2,
  },
];

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function expectHttpFailure(error: unknown, row: Row, provider: string, failure?: Error): void {
  if (!(error instanceof Error && isInfrastructureError(error)))
    throw new Error('expected HTTP infrastructure error');
  expect(String(error)).toContain(row.error);
  expect(error.message).toMatch(new RegExp(`^${provider}:m: `));
  if (row.httpCause !== undefined)
    expect(error.cause).toHaveProperty('message', expect.stringContaining(`HTTP ${row.httpCause}`));
  else if (row.failureCause)
    expect(error.cause).toHaveProperty('message', expect.stringContaining(row.failureCause));
  else if (row.timeoutCause) expect(error.cause).toHaveProperty('name', 'TimeoutError');
  else if (row.steps[0]?.exception === 'infrastructure-error') expect(error).toBe(failure);
  else if (failure) expect(error.cause).toBe(failure);
}

for (const provider of ['openai', 'typesafe'] as const) {
  const make = provider === 'openai' ? openaiDecisions : typesafeDecisions;
  for (const row of [...fixture.cases, ...typescriptOnlyCases]) {
    it(`${provider} HTTP ${row.id}`, async () => {
      // Fake time tests request deadlines and retry delays, not machine speed.
      vi.useFakeTimers();
      vi.setSystemTime(fixture.nowMs);
      vi.spyOn(Math, 'random').mockReturnValue(0);
      const times: number[] = [];
      const failures: Error[] = [];
      let elapsed = 0;
      if (row.failureCause) vi.spyOn(performance, 'now').mockImplementation(() => elapsed);
      const client = make({
        apiKey: 'fake',
        model: 'm',
        ...(row.timeoutMs !== undefined && { requestTimeoutMs: row.timeoutMs }),
        fetch: async (_input, init) => {
          expect(init?.redirect).toBe('error');
          const step = row.steps[times.length];
          times.push(Date.now());
          if (!step) throw new Error('unexpected retry');
          let failure: Error | undefined;
          switch (step.exception) {
            case 'fetch-failed':
              failure = new TypeError('fetch failed', { cause: { code: 'UND_ERR_SOCKET' } });
              break;
            case 'connection-reset':
              failure = Object.assign(new TypeError('fetch failed'), { code: 'ECONNRESET' });
              break;
            case 'fetch-failed-with-cause':
              failure = new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } });
              break;
            case 'coded-error':
              failure = Object.assign(new Error('save failed'), { code: 'EPIPE' });
              break;
            case 'renamed-error':
              failure = Object.assign(new Error('save failed'), {
                name: 'TypeError',
                code: 'EPIPE',
              });
              break;
            case 'custom-type-error': {
              const CustomTypeError = { TypeError: class extends Error {} }.TypeError;
              expect(CustomTypeError.name).toBe('TypeError');
              failure = Object.assign(new CustomTypeError('save failed'), { code: 'EPIPE' });
              expect(failure).not.toBeInstanceOf(TypeError);
              break;
            }
            case 'type-error-subclass':
              failure = Object.assign(new (class extends TypeError {})('save failed'), {
                code: 'ECONNRESET',
              });
              break;
            case 'transparent-proxy':
              failure = new Proxy(
                new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } }),
                {},
              );
              break;
            case 'proxy-inspection-error':
              failure = new Proxy(Object.assign(new Error('save failed'), { code: 'EPIPE' }), {
                getPrototypeOf() {
                  throw new Error('inspection failed');
                },
                get(target, key, receiver) {
                  if (key === 'name') throw new Error('metadata inspection failed');
                  return Reflect.get(target, key, receiver);
                },
              });
              break;
            case 'uncoded-fetch-error':
              failure = new TypeError('fetch failed');
              break;
            case 'unrecognized-fetch-code':
              failure = new TypeError('fetch failed', { cause: { code: 'ENOENT' } });
              break;
            case 'error':
              failure = new Error('save failed');
              break;
            case 'syntax-error':
              failure = new SyntaxError('save failed');
              break;
            case 'infrastructure-error':
              failure = infrastructureError(`${provider}:m: local save failed`, {
                cause: Object.assign(new Error('connection reset'), { code: 'ECONNRESET' }),
              });
              break;
            case undefined:
              break;
          }
          if (failure) {
            failures.push(failure);
            throw failure;
          }
          if (step.stall) return Promise.withResolvers<Response>().promise;
          const response = new Response(step.body ?? JSON.stringify(wire[`${provider}Reply`]), {
            status: step.status ?? 200,
            ...(step.headers && { headers: step.headers }),
          });
          const { endsAtMs } = step;
          if (endsAtMs !== undefined) {
            const json = response.json.bind(response);
            vi.spyOn(response, 'json').mockImplementation(() => {
              elapsed = endsAtMs; // Parsing finishes before the timer callback can run.
              return json();
            });
          }
          return response;
        },
      });
      const pending = client.decide(wire.request).then(
        (reply) => ({ reply }),
        (error: unknown) => ({ error }),
      );
      await vi.advanceTimersByTimeAsync(row.timeoutMs ?? 5000);
      const outcome = await pending;
      if (row.error) {
        if (!('error' in outcome)) throw new Error('expected HTTP failure');
        expectHttpFailure(outcome.error, row, provider, failures.at(-1));
      } else {
        expect(outcome).toHaveProperty('reply.model', 'snapshot');
      }
      expect(times).toHaveLength(row.calls);
      if (row.delaysMs) {
        expect(times.slice(1).map((time, i) => time - (times[i] ?? 0))).toEqual(row.delaysMs);
      }
      expect(vi.getTimerCount()).toBe(0);
    });
  }

  it.each(fixture.invalidEnvelopeConstants)(
    `${provider} rejects envelope %s without retry`,
    async (constant) => {
      let calls = 0;
      const body = `${JSON.stringify(wire[`${provider}Reply`]).slice(0, -1)},"note":${constant}}`;
      const client = make({
        apiKey: 'fake',
        model: 'm',
        fetch: async () => {
          calls++;
          return new Response(body);
        },
      });
      await expect(client.decide(wire.request)).rejects.toThrow('the reply is not JSON');
      expect(calls).toBe(1);
    },
  );

  it(`${provider} cancels backoff without another request`, async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    let calls = 0;
    const client = make({
      apiKey: 'fake',
      model: 'm',
      fetch: async () => {
        calls++;
        return new Response('{}', { status: 429, headers: { 'retry-after-ms': '100' } });
      },
    });
    const pending = client.decide(wire.request, controller.signal).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(1);
    const reason = new Error('cancelled by caller');
    controller.abort(reason);
    expect(await pending).toBe(reason);
    await vi.runAllTimersAsync();
    expect(calls).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([0, -1, NaN, Infinity, 2147483648, true, '20'])(
    `${provider} rejects timeout %s`,
    (value) => {
      expect(() => make({ apiKey: 'fake', model: 'm', requestTimeoutMs: value as number })).toThrow(
        'requestTimeoutMs',
      );
    },
  );

  it.each(fixture.errorBodies)(`${provider} HTTP error body $id`, async (row) => {
    // Trailing JSON whitespace keeps a truncated prefix parseable: size, not parsing, rejects it.
    const body = fixture.errorBodyPrefix.padEnd(row.bytes, ' ');
    expect(new TextEncoder().encode(body).byteLength).toBe(row.bytes);
    let calls = 0;
    const client = make({
      apiKey: 'fake',
      model: 'm',
      fetch: async () => {
        calls++;
        return new Response(body, { status: 400, statusText: 'Bad Request' });
      },
    });
    const error = await client.decide(wire.request).catch((cause: unknown) => cause);
    expect(isInfrastructureError(error)).toBe(true);
    expect((error as Error).message).toBe(`${provider}:m: ${row.error}`);
    expect(calls).toBe(1);
  });
}

it.each(['pending', 'rejecting'])('retries despite %s body cancellation', async (behavior) => {
  vi.useFakeTimers();
  let calls = 0;
  const cancel = vi.fn(() =>
    behavior === 'pending'
      ? Promise.withResolvers<void>().promise
      : Promise.reject(new Error('body cancel failed')),
  );
  const client = openaiDecisions({
    apiKey: 'fake',
    model: 'm',
    requestTimeoutMs: 20,
    fetch: async () =>
      ++calls === 1
        ? new Response(new ReadableStream({ cancel }), {
            status: 429,
            headers: { 'retry-after-ms': '1' },
          })
        : Response.json(wire.openaiReply),
  });
  const reply = client.decide(wire.request).catch((error: unknown) => error);
  await vi.advanceTimersByTimeAsync(20);
  expect(await reply).toMatchObject({ model: 'snapshot' });
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(calls).toBe(2);
});

it.each([200, 400])('includes a stalled HTTP %s body in the request deadline', async (status) => {
  vi.useFakeTimers();
  let seen: AbortSignal | null | undefined;
  const client = openaiDecisions({
    apiKey: 'fake',
    model: 'm',
    requestTimeoutMs: 20,
    fetch: async (_input, init) => {
      seen = init?.signal;
      return new Response(new ReadableStream(), { status });
    },
  });
  const pending = client.decide(wire.request).catch((error: unknown) => error);
  await vi.advanceTimersByTimeAsync(20);
  const deadline = await pending;
  expect(String(deadline)).toContain('openai:m: no reply in 20 ms');
  if (status === 400) expect(deadline).toHaveProperty('cause.message', 'openai:m: HTTP 400');
  expect(seen?.aborted).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
});

it('ignores a fetch reply that arrives after the deadline', async () => {
  vi.useFakeTimers();
  const { promise, resolve } = Promise.withResolvers<Response>();
  const client = openaiDecisions({
    apiKey: 'fake',
    model: 'm',
    requestTimeoutMs: 20,
    fetch: () => promise,
  });
  const pending = client.decide(wire.request).catch((error: unknown) => error);
  await vi.advanceTimersByTimeAsync(20);
  expect(String(await pending)).toContain('openai:m: no reply in 20 ms');
  const late = new Response(JSON.stringify(wire.openaiReply));
  resolve(late);
  await vi.advanceTimersByTimeAsync(0);
  expect(late.bodyUsed).toBe(false);
});

it('does not send a request for an already aborted signal', async () => {
  const controller = new AbortController();
  const reason = new Error('cancelled before request');
  controller.abort(reason);
  const send = vi.fn<typeof fetch>();
  const client = openaiDecisions({ apiKey: 'fake', model: 'm', fetch: send });
  await expect(client.decide(wire.request, controller.signal)).rejects.toBe(reason);
  expect(send).not.toHaveBeenCalled();
});

it.each(['openai', 'typesafe'] as const)(
  'does not retry a TypeError from another realm: %s',
  async (provider) => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const failure = runInNewContext(
      "new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } })",
    ) as Error;
    expect(failure).not.toBeInstanceOf(TypeError);
    let calls = 0;
    const make = provider === 'openai' ? openaiDecisions : typesafeDecisions;
    const client = make({
      apiKey: 'fake',
      model: 'm',
      fetch: async () => {
        calls++;
        if (calls === 1) throw failure;
        return new Response(JSON.stringify(wire[`${provider}Reply`]));
      },
    });
    const pending = client.decide(wire.request).catch((cause: unknown) => cause);
    await vi.advanceTimersByTimeAsync(500);
    const error = await pending;
    expect(isInfrastructureError(error)).toBe(true);
    expect((error as Error).cause === failure).toBe(true);
    expect(calls).toBe(1);
  },
);
