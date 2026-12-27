// The wiring of the black-box eval, with the service in this process and a fake model: what a trial
// records, how a case ends when the service fails, and what happens when the setup fails. No key, no
// cost. `evals/triage.blackbox.test.ts` runs the same eval on the recordings.
import { once } from 'node:events';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { fromFunction, type ModelClient, runEval } from '@evalmany/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { blackboxEval, connect, SETUP_TIMEOUT_MS } from '../evals/triage.blackbox.ts';
import { type RunningServer, startTriageServer } from '../src/server.ts';
import { type FakeReply, fakeOpenAI } from './fake-openai.ts';

const TRIAGE = '{"category":"billing","priority":3,"summary":"Charged twice in March."}';
/** The dataset expects billing and priority 2: this is the right category and one step off. */
const DOUBLE_CHARGE = { filter: (evalCase: { id: string }) => evalCase.id === 'double-charge' };

const stops: (() => Promise<void>)[] = [];
afterEach(async () => {
  await Promise.all(stops.splice(0).map((stop) => stop()));
});

/** The real service, on a fake model. */
async function serve(reply: FakeReply = { content: TRIAGE }): Promise<RunningServer> {
  const server = await startTriageServer(
    { client: fakeOpenAI(() => reply), model: 'm' },
    { onError: () => {} },
  );
  stops.push(server.close);
  return server;
}

/** A service that does what `handler` says, to test what a real one could do wrong. */
async function fakeService(handler: (req: IncomingMessage, res: ServerResponse) => void) {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  stops.push(async () => {
    server.close();
    server.closeAllConnections();
  });
  const address = server.address();
  if (typeof address !== 'object' || address === null) throw new Error('no TCP port');
  return `http://127.0.0.1:${address.port}`;
}

/** A judge that passes everything, and keeps the prompts that it got. */
function passingJudge(prompts: string[] = []): ModelClient {
  return fromFunction('fake:judge', async ({ messages }) => {
    prompts.push(messages.map(({ content }) => content).join('\n'));
    return { text: '{"reason":"Faithful.","pass":true}', model: 'fake-1' };
  });
}

describe('blackboxEval', () => {
  it('scores a case through the service, with the scorers of the component eval', async () => {
    const server = await serve();
    const result = await runEval(blackboxEval(connect(server.url), passingJudge()), DOUBLE_CHARGE);
    const evalCase = result.cases.find((c) => c.caseId === 'double-charge');
    expect(evalCase?.outcome).toBe('pass');
    expect(evalCase?.trials[0]?.scores.map(({ name, pass }) => [name, pass])).toEqual([
      ['category', true],
      ['priority', true],
      ['summary', true],
    ]);
  });

  it('records the request, the response and the request id on each trial', async () => {
    const server = await serve();
    const result = await runEval(blackboxEval(connect(server.url)), DOUBLE_CHARGE);
    const trials = result.cases.find((c) => c.caseId === 'double-charge')?.trials ?? [];
    expect(trials).toHaveLength(3);
    for (const trial of trials) {
      expect(trial.attachments.map(({ name }) => name)).toEqual(['request', 'response', 'run']);
      expect(trial.traceId).toBeTruthy();
      expect(trial.attachments[0]?.value).toMatchObject({
        method: 'POST',
        url: `${server.url}/triage`,
        body: { ticket: expect.stringContaining('charged twice') },
      });
      expect(trial.attachments[1]?.value).toMatchObject({
        status: 200,
        requestId: trial.traceId,
        body: TRIAGE,
      });
    }
    // Each request has its own id.
    expect(new Set(trials.map((trial) => trial.traceId)).size).toBe(3);
  });

  it('ends the case in `error`, never in `fail`, when the service answers with a 5xx', async () => {
    const server = await serve({ status: 503, content: 'overloaded' });
    const result = await runEval(blackboxEval(connect(server.url)), DOUBLE_CHARGE);
    const evalCase = result.cases.find((c) => c.caseId === 'double-charge');
    expect(evalCase?.outcome).toBe('error');
    expect(evalCase?.reason).toContain('502');
    // The failed trial still has what a person needs to find the cause.
    const attachments = evalCase?.trials[0]?.attachments ?? [];
    expect(attachments[1]?.value).toMatchObject({ status: 502 });
    expect(evalCase?.trials[0]?.traceId).toBeTruthy();
  });

  it('records infrastructure when a healthy service sends an unreadable body', async () => {
    const url = await fakeService((req, res) => {
      if (req.url === '/health') {
        res.end('{"status":"ok"}');
        return;
      }
      res.writeHead(200, { 'content-encoding': 'gzip' });
      res.end('not a gzip stream');
    });
    const result = await runEval(blackboxEval(connect(url)), DOUBLE_CHARGE);
    const testCase = result.cases.find(({ caseId }) => caseId === 'double-charge');
    expect(testCase?.outcome).toBe('error');
    expect(testCase?.trials[0]).toMatchObject({
      outcome: 'error',
      errorClass: 'infrastructure',
      scores: [],
      error: { message: expect.stringContaining('request or body read failed') },
    });
  });

  it('ends the case in `error` when a service that answers 200 sends no triage', async () => {
    const url = await fakeService((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(req.url === '/health' ? '{"status":"ok"}' : '{"result":"billing"}');
    });
    const result = await runEval(blackboxEval(connect(url)), DOUBLE_CHARGE);
    const evalCase = result.cases.find((c) => c.caseId === 'double-charge');
    expect(evalCase?.outcome).toBe('error');
    expect(evalCase?.reason).toContain('not a triage');
  });

  it('works for a service under a path prefix, with or without a slash at the end of the URL', async () => {
    const seen: string[] = [];
    const url = await fakeService((req, res) => {
      seen.push(`${req.method} ${req.url}`);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(req.url === '/api/health' ? '{"status":"ok"}' : TRIAGE);
    });
    for (const base of [`${url}/api`, `${url}/api/`]) {
      seen.length = 0;
      const result = await runEval(blackboxEval(connect(base)), DOUBLE_CHARGE);
      expect(result.cases.find((c) => c.caseId === 'double-charge')?.outcome).toBe('pass');
      expect(seen[0]).toBe('GET /api/health');
      expect(seen.slice(1)).toEqual(Array(3).fill('POST /api/triage'));
    }
  });
});

describe('a setup that fails', () => {
  it('skips every case with the reason, calls no judge, and fails the run', async () => {
    const server = await serve();
    const { url } = server;
    await server.close();
    const prompts: string[] = [];
    // The suites of the Vitest file set `partialChecks: 'fail'`, so a skipped case fails the run.
    const result = await runEval(blackboxEval(connect(url), passingJudge(prompts)), {
      partialChecks: 'fail',
    });
    expect(result.cases.length).toBeGreaterThan(1);
    for (const evalCase of result.cases) {
      expect(evalCase.outcome).toBe('skip');
      expect(evalCase.reason).toContain(`setup failed: GET ${url}/health`);
    }
    expect(result.checks.map(({ outcome }) => outcome)).toEqual(['fail', 'fail']);
    expect(result.summary.ok).toBe(false);
    expect(prompts).toEqual([]);
  });

  it('checks the service once, not once for each case', async () => {
    const seen: string[] = [];
    const url = await fakeService((req, res) => {
      seen.push(req.url ?? '');
      res.writeHead(503);
      res.end();
    });
    const result = await runEval(blackboxEval(connect(url)));
    expect(result.cases.every(({ outcome }) => outcome === 'skip')).toBe(true);
    expect(result.cases[0]?.reason).toContain('503');
    expect(seen).toEqual(['/health']);
  });

  // The limit is a real timer. A fake clock reaches it at once and exactly: the check still waits
  // one millisecond before the limit and gives up at the limit. Only `setTimeout` and `clearTimeout`
  // are fake, so the HTTP stack keeps its own clock.
  it('gives up on a health check that does not answer within the limit, and says so', async () => {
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
  it.each(['localhost:8787', 'triage.example.com', '/triage', 'ftp://example.com'])(
    'rejects %s: the URL must be an absolute http or https URL',
    (url) => {
      expect(() => connect(url)).toThrow(url);
    },
  );

  it('accepts a URL with a port and a path', () => {
    expect(connect('http://127.0.0.1:8787/api/').url).toBe('http://127.0.0.1:8787/api/');
  });
});
