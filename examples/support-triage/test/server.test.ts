// The HTTP service: its routes, its refusals, its errors, and the request that it sends to the model.
// The service listens on a free port of the loopback interface, and the model is a fake backend:
// no key, no cost.
import OpenAI from 'openai';
import { afterEach, describe, expect, it } from 'vitest';
import { type RunningServer, startTriageServer } from '../src/server.ts';
import { triageRequest } from '../src/triage.ts';
import { type ChatRequestBody, type FakeReply, fakeOpenAI } from './fake-openai.ts';

const TRIAGE = '{"category":"billing","priority":2,"summary":"Charged twice in March."}';

const started: RunningServer[] = [];
afterEach(async () => {
  await Promise.all(started.splice(0).map((server) => server.close()));
});

/** The service on a model client. `errors` collects what the service logs. */
async function serveWith(client: OpenAI) {
  const errors: { requestId: string; error: unknown }[] = [];
  const server = await startTriageServer(
    { client, model: 'm' },
    { onError: (requestId, error) => errors.push({ requestId, error }) },
  );
  started.push(server);
  return { server, errors };
}

/** The service on a fake model that answers with `respond`. */
function serve(respond: (body: ChatRequestBody) => FakeReply = () => ({ content: TRIAGE })) {
  return serveWith(fakeOpenAI(respond));
}

function post(server: RunningServer, body: string, signal?: AbortSignal) {
  return fetch(`${server.url}/triage`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body,
    ...(signal && { signal }),
  });
}

describe('POST /triage', () => {
  it('returns what the model triaged, with a request id that differs for each request', async () => {
    const { server } = await serve();
    const first = await post(server, JSON.stringify({ ticket: 'I was charged twice' }));
    const second = await post(server, JSON.stringify({ ticket: 'I was charged twice' }));
    expect(first.status).toBe(200);
    expect(first.headers.get('content-type')).toContain('application/json');
    expect(await first.json()).toEqual({
      category: 'billing',
      priority: 2,
      summary: 'Charged twice in March.',
    });
    expect(first.headers.get('x-request-id')).toBeTruthy();
    expect(first.headers.get('x-request-id')).not.toBe(second.headers.get('x-request-id'));
  });

  // The recordings in evals/cassettes are keyed by the request body. If the service changed the
  // ticket, or added a field, every replay of the black-box eval would be a 404.
  it('sends the model the request that production builds, with the ticket unchanged', async () => {
    const seen: ChatRequestBody[] = [];
    const { server } = await serve((body) => {
      seen.push(body);
      return { content: TRIAGE };
    });
    const ticket = '  Rechnung doppelt bezahlt: 2× "30,00 €"\n\n😀 Please refund.  ';
    await post(server, JSON.stringify({ ticket }));
    expect(seen).toEqual([JSON.parse(JSON.stringify(triageRequest(ticket, 'm')))]);
  });

  it.each([
    ['text that is not JSON', 'not json'],
    ['a JSON value that is not an object', '[]'],
    ['an object with no ticket', '{}'],
    ['a ticket that is not text', '{"ticket":42}'],
    ['a ticket with no words', '{"ticket":"   "}'],
  ])('refuses %s with 400, and calls no model', async (_name, body) => {
    const seen: ChatRequestBody[] = [];
    const { server } = await serve((request) => {
      seen.push(request);
      return { content: TRIAGE };
    });
    const response = await post(server, body);
    expect(response.status).toBe(400);
    expect(await response.json()).toHaveProperty('error');
    expect(seen).toEqual([]);
  });

  it('refuses a body over 64 KiB with 413, and calls no model', async () => {
    const seen: ChatRequestBody[] = [];
    const { server } = await serve((request) => {
      seen.push(request);
      return { content: TRIAGE };
    });
    const response = await post(server, JSON.stringify({ ticket: 'x'.repeat(70_000) }));
    expect(response.status).toBe(413);
    expect(seen).toEqual([]);
  });

  it('answers 502 when the model fails, and keeps the reason in the log, with the response id', async () => {
    const { server, errors } = await serve(() => ({
      status: 503,
      content: 'overloaded: account acme',
    }));
    const response = await post(server, JSON.stringify({ ticket: 'x' }));
    expect(response.status).toBe(502);
    // The error text of the model call names the provider and the account. The caller does not get it.
    expect(await response.text()).not.toContain('acme');
    expect(errors).toHaveLength(1);
    expect(errors[0]?.requestId).toBe(response.headers.get('x-request-id'));
    expect(errors[0]?.error).toBeDefined();
  });

  it('answers 502 when the model replies with something that is not a triage', async () => {
    const { server, errors } = await serve(() => ({ content: '{"category":"sales"}' }));
    const response = await post(server, JSON.stringify({ ticket: 'x' }));
    expect(response.status).toBe(502);
    expect(errors).toHaveLength(1);
  });

  it('stops the model call when the caller goes away', async () => {
    const modelCalled = Promise.withResolvers<void>();
    const modelAborted = Promise.withResolvers<void>();
    const client = new OpenAI({
      apiKey: 'fake',
      baseURL: 'http://fake.invalid/v1',
      maxRetries: 0,
      // A model that never answers: only an abort ends the call.
      fetch: (_url, init) => {
        const { promise, reject } = Promise.withResolvers<Response>();
        init?.signal?.addEventListener('abort', () => {
          modelAborted.resolve();
          reject(new Error('aborted'));
        });
        modelCalled.resolve();
        return promise;
      },
    });
    const { server } = await serveWith(client);

    const caller = new AbortController();
    const call = post(server, JSON.stringify({ ticket: 'slow' }), caller.signal).catch(() => {});
    await modelCalled.promise;
    caller.abort();
    await modelAborted.promise;
    await call;
  });
});

describe('the other routes', () => {
  it('answers GET /health with 200, also with a query string', async () => {
    const { server } = await serve();
    const plain = await fetch(`${server.url}/health`);
    expect(plain.status).toBe(200);
    expect(await plain.json()).toEqual({ status: 'ok' });
    expect((await fetch(`${server.url}/health?probe=1`)).status).toBe(200);
  });

  it('answers 404 for a path that it does not have', async () => {
    const { server } = await serve();
    expect((await fetch(`${server.url}/nope`)).status).toBe(404);
  });

  it('answers 405 for a wrong method, and names the right one', async () => {
    const { server } = await serve();
    const triage = await fetch(`${server.url}/triage`);
    expect(triage.status).toBe(405);
    expect(triage.headers.get('allow')).toBe('POST');
    const health = await fetch(`${server.url}/health`, { method: 'POST' });
    expect(health.status).toBe(405);
    expect(health.headers.get('allow')).toBe('GET');
  });
});

describe('startTriageServer', () => {
  it('takes a free port for each service, and stops listening when it is closed', async () => {
    const { server: first } = await serve();
    const { server: second } = await serve();
    expect(first.url).not.toBe(second.url);
    await first.close();
    await expect(fetch(`${first.url}/health`)).rejects.toThrow();
    expect((await fetch(`${second.url}/health`)).status).toBe(200);
  });
});
