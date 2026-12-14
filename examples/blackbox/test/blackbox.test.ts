// What a trial records, and how a case ends: a wrong answer fails, a bad response is an error, and a
// setup that fails skips every case and fails the run. The service under test is local. No key.
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { stripTypeScriptTypes } from 'node:module';
import { runInNewContext } from 'node:vm';
import { defineEval, infrastructureError, runEval, type TrialContext } from '@trialkit/core';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { blackboxEval, connect, notes, runOptions, SETUP_TIMEOUT_MS } from '../evals/blackbox.ts';
import { routeNote } from '../src/route.ts';
import { startRouter } from '../src/server.ts';

const WRONG = '{"queue":"other","urgency":3,"title":"Wrong."}';

const stops: (() => Promise<void>)[] = [];
afterEach(async () => {
  await Promise.all(stops.splice(0).map((stop) => stop()));
});

function run(url: string) {
  return runEval(blackboxEval(connect(url)), { ...runOptions });
}

/** A service that does what `handler` says, on a free port of 127.0.0.1. */
async function fakeService(
  handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>,
): Promise<string> {
  const server = createServer((req, res) => {
    const handled = handler(req, res);
    if (handled !== undefined) {
      void handled.catch((error: unknown) => {
        res.destroy(error instanceof Error ? error : undefined);
      });
    }
  });
  const listening = Promise.withResolvers<void>();
  server.once('error', listening.reject);
  server.listen(0, '127.0.0.1', () => {
    server.off('error', listening.reject);
    listening.resolve();
  });
  await listening.promise;
  stops.push(
    () =>
      new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      }),
  );
  const address = server.address();
  if (typeof address !== 'object' || address === null) throw new Error('no TCP port');
  return `http://127.0.0.1:${address.port}`;
}

function answer(status: number, body: string) {
  return (req: IncomingMessage, res: ServerResponse) => {
    const path = req.url?.split('?', 1)[0];
    if (path === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"status":"ok"}');
      return;
    }
    res.writeHead(status, {
      'content-type': 'application/json',
      'x-request-id': 'req-1',
    });
    res.end(body);
  };
}

describe('a service that answers', () => {
  test('scores every case through HTTP and records the request, the response and the request id', async () => {
    const server = await startRouter();
    stops.push(() => server.close());
    const result = await run(server.url);
    expect(result.summary.ok).toBe(true);
    expect(result.cases.map((item) => item.outcome)).toEqual(
      Array.from({ length: notes.cases.length }, () => 'pass'),
    );
    expect(result.checks.map((check) => check.outcome)).toEqual(['pass']);

    const evalCase = result.cases.find((item) => item.caseId === 'double-charge');
    const trial = evalCase?.trials[0];
    const expected = notes.cases.find((item) => item.id === 'double-charge')?.expected;
    expect(trial?.scores.map(({ name, pass }) => [name, pass])).toEqual([
      ['queue', true],
      ['urgency', true],
      ['title', true],
    ]);
    expect(trial?.attachments.map(({ name }) => name)).toEqual(['request', 'response', 'run']);
    expect(trial?.attachments[0]?.value).toMatchObject({
      method: 'POST',
      url: `${server.url}/route`,
      body: { note: 'I was charged twice for my March invoice.' },
    });
    expect(trial?.attachments[1]?.value).toEqual({
      status: 200,
      requestId: trial?.traceId,
      body: JSON.stringify(expected),
    });
    expect(trial?.traceId).toBeTruthy();
    expect(new Set(result.cases.map((item) => item.trials[0]?.traceId)).size).toBe(
      notes.cases.length,
    );
  });

  test('fails the score, and not the trial, when the values are wrong', async () => {
    const url = await fakeService(answer(200, WRONG));
    const result = await run(url);
    const evalCase = result.cases.find((item) => item.caseId === 'double-charge');
    expect(result.cases.every((item) => item.outcome === 'fail')).toBe(true);
    expect(result.checks.map((check) => check.outcome)).toEqual(['fail']);
    expect(result.summary.ok).toBe(false);
    expect(evalCase?.trials[0]?.error).toBeUndefined();
    expect(evalCase?.trials[0]?.scores.find((score) => score.name === 'queue')).toMatchObject({
      pass: false,
    });
  });

  test('records infrastructure when a healthy service sends an unreadable body', async () => {
    const url = await fakeService((req, res) => {
      if (req.url === '/health') {
        res.end('{"status":"ok"}');
        return;
      }
      res.writeHead(200, { 'content-encoding': 'gzip' });
      res.end('not a gzip stream');
    });
    const result = await run(url);
    const testCase = result.cases.find(({ caseId }) => caseId === 'double-charge');
    expect(testCase?.outcome).toBe('error');
    expect(testCase?.trials[0]).toMatchObject({
      outcome: 'error',
      errorClass: 'infrastructure',
      scores: [],
      error: { message: expect.stringContaining('request or body read failed') },
    });
  });

  test('ends the case in error when the service answers with a 5xx', async () => {
    const url = await fakeService(answer(503, 'overloaded'));
    const result = await run(url);
    const evalCase = result.cases.find((item) => item.caseId === 'double-charge');
    const trial = evalCase?.trials[0];
    expect(result.cases.every((item) => item.outcome === 'error')).toBe(true);
    expect(result.checks.map((check) => check.outcome)).toEqual(['error']);
    expect(result.summary.ok).toBe(false);
    expect(evalCase?.reason).toContain('HTTP 503');
    expect(trial?.scores).toEqual([]);
    expect(trial?.traceId).toBe('req-1');
    expect(trial?.attachments[0]?.value).toMatchObject({ method: 'POST', url: `${url}/route` });
    expect(trial?.attachments[1]?.value).toMatchObject({ status: 503, requestId: 'req-1' });
  });

  test.each([
    ['ok', 'not JSON'],
    ['{"result":"billing"}', 'not a route'],
  ])('ends the case in error when a 200 body is %s', async (body, reason) => {
    const url = await fakeService(answer(200, body));
    const result = await run(url);
    const evalCase = result.cases.find((item) => item.caseId === 'double-charge');
    expect(evalCase?.outcome).toBe('error');
    expect(evalCase?.reason).toContain(reason);
    expect(result.summary.ok).toBe(false);
  });
});

describe('a path prefix', () => {
  test('calls the service under the prefix, with or without a slash at the end of the URL', async () => {
    const seen: string[] = [];
    const url = await fakeService(async (req, res) => {
      seen.push(`${req.method} ${req.url}`);
      if (req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"status":"ok"}');
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const { note } = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { note: string };
      res.writeHead(200, { 'content-type': 'application/json', 'x-request-id': 'prefix' });
      res.end(JSON.stringify(routeNote(note)));
    });
    for (const base of [`${url}/api`, `${url}/api/`]) {
      seen.length = 0;
      const result = await run(base);
      expect(result.summary.ok).toBe(true);
      expect(seen[0]).toBe('GET /api/health');
      expect(seen.slice(1)).toEqual(
        Array.from({ length: notes.cases.length }, () => 'POST /api/route'),
      );
    }
  });
});

describe('a setup that fails', () => {
  test('skips every case with the reason and fails the run when nothing is listening', async () => {
    const server = await startRouter();
    stops.push(() => server.close());
    const { url } = server;
    await server.close();
    const result = await run(url);
    expect(result.cases.length).toBe(notes.cases.length);
    for (const evalCase of result.cases) {
      expect(evalCase.outcome).toBe('skip');
      expect(evalCase.reason).toContain(`setup failed: GET ${url}/health`);
    }
    expect(result.checks.map((check) => check.outcome)).toEqual(['fail']);
    expect(result.summary.cases.pass).toBe(0);
    expect(result.summary.ok).toBe(false);
  });

  test('checks the service once, calls no route, and fails the run', async () => {
    const seen: string[] = [];
    const url = await fakeService((req, res) => {
      seen.push(req.url ?? '');
      res.writeHead(503);
      res.end();
    });
    const result = await run(url);
    expect(result.cases.every((evalCase) => evalCase.outcome === 'skip')).toBe(true);
    expect(result.cases[0]?.reason).toContain('HTTP 503');
    expect(result.checks[0]?.outcome).toBe('fail');
    expect(result.checks[0]?.reason).toContain('partial:');
    expect(result.summary.ok).toBe(false);
    expect(seen).toEqual(['/health']);
  });

  // The limit is a real timer. A fake clock reaches it at once and exactly: the check still waits
  // one millisecond before the limit and gives up at the limit. Only `setTimeout` and `clearTimeout`
  // are fake, so the HTTP stack keeps its own clock.
  test('gives up on a health check that does not answer within the limit, and says so', async () => {
    const received = Promise.withResolvers<void>();
    // The service takes the request and never answers it.
    const url = await fakeService(() => received.resolve());
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const ready = connect(url).ready();
      // The request has reached the service: only the timer of the check is left to fire.
      await received.promise;
      await vi.advanceTimersByTimeAsync(SETUP_TIMEOUT_MS - 1);
      expect(await Promise.race([ready, 'waiting'])).toBe('waiting');
      await vi.advanceTimersByTimeAsync(1);
      expect(await ready).toContain(`no answer within ${SETUP_TIMEOUT_MS} ms`);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('connect', () => {
  test.each(['localhost:8787', 'router.example.com', '/route', 'ftp://example.com'])(
    'rejects %s: the URL must be an absolute http or https URL',
    (value) => {
      expect(() => connect(value)).toThrow(value);
    },
  );
});

describe('the guide HTTP task', () => {
  const guide = readFileSync(new URL('../../../docs/guide.md', import.meta.url), 'utf8');
  const section = guide.split('## Level 3: a black-box eval')[1] ?? '';
  const code = /```ts\n([\s\S]*?)```/.exec(section)?.[1];
  if (code === undefined) throw new Error('missing guide black-box code fence');
  const source = stripTypeScriptTypes(code.replace(/^import .*;\r?\n/gm, ''));

  test.each([
    ['request rejection', () => Promise.reject(new Error('PRIVATE_REQUEST')), 'error', undefined],
    [
      'body read rejection',
      () => {
        const response = new Response(null, { status: 201 });
        vi.spyOn(response, 'text').mockRejectedValue(new Error('PRIVATE_READ'));
        return response;
      },
      'error',
      201,
    ],
    ['HTTP 502', () => new Response('PRIVATE_REPLY', { status: 502 }), 'error', 502],
    ['invalid JSON', () => new Response('{"error":PRIVATE_REPLY}'), 'error', 200],
    ['invalid shape', () => Response.json({ error: 'PRIVATE_REPLY' }), 'error', 200],
    [
      'wrong category',
      () => Response.json({ category: 'wrong', priority: 2, summary: 'PRIVATE_REPLY' }),
      'fail',
      200,
    ],
    [
      'correct category',
      () => Response.json({ category: 'billing', priority: 2, summary: 'PRIVATE_REPLY' }),
      'pass',
      200,
    ],
  ] as const)('classifies %s before scoring', async (_, reply, outcome, status) => {
    const url = 'https://service.test/triage?token=PRIVATE_TOKEN';
    const ticket = 'PRIVATE_TICKET';
    const fetch = vi.fn(async (_url: string, _options: RequestInit) => reply());
    const callTriage = runInNewContext(`${source}\ncallTriage`, {
      fetch,
      infrastructureError,
    }) as (url: string, ticket: string, ctx: TrialContext) => Promise<{ category: string }>;
    const result = await runEval(
      defineEval({
        name: 'guide black-box task',
        dataset: { cases: [{ id: 'refund', input: ticket }] },
        task: (input, ctx) => callTriage(url, input, ctx),
        scorers: [
          {
            name: 'category',
            version: '1',
            score: ({ output }) => {
              const pass = output.category === 'billing';
              return { value: Number(pass), pass };
            },
          },
        ],
      }),
    );
    const [recorded] = result.cases;
    expect(recorded?.outcome).toBe(outcome);
    const trial = recorded?.trials[0];
    expect(trial?.errorClass).toBe(outcome === 'error' ? 'infrastructure' : undefined);
    // Core can record task inputs and outputs itself. Check what the task adds as diagnostics.
    const diagnostics = trial?.attachments.filter(({ name }) => name !== 'run');
    expect(diagnostics?.[0]).toMatchObject({
      name: 'request',
      value: { method: 'POST', path: '/triage' },
    });
    expect(diagnostics?.find(({ name }) => name === 'response')?.value).toEqual(
      status === undefined ? undefined : { status },
    );
    if (outcome === 'error' && status !== undefined) {
      expect(trial?.error?.message).toContain(`HTTP ${status}`);
    }
    expect(JSON.stringify({ diagnostics, error: trial?.error })).not.toContain('PRIVATE_');
    expect(fetch).toHaveBeenCalledOnce();
    const [requested, options] = fetch.mock.calls[0] ?? [];
    expect(requested).toBe(url);
    expect(options).toMatchObject({ method: 'POST', body: JSON.stringify({ ticket }) });
    expect(new Headers(options?.headers).get('content-type')).toBe('application/json');
  });
});
