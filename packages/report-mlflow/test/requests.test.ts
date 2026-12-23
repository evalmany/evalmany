import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { inspect } from 'node:util';
import {
  defineEval,
  type EvalDefinition,
  isInfrastructureError,
  type TrialkitEvent,
} from '@trialkit/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type MlflowReporterOptions, mlflowReporter } from '../src/index.js';
import { errorReply, type FakeMlflow, fakeMlflow, latestMetrics } from './fake-mlflow.js';
import {
  callsTo,
  capitals,
  eventOf,
  exact,
  host,
  LOG,
  metadataOf,
  onlyRun,
  recorder,
  runWith,
} from './helpers.js';

const GET_BY_NAME = '/api/2.0/mlflow/experiments/get-by-name';
const CREATE_EXPERIMENT = '/api/2.0/mlflow/experiments/create';

/** One case that passes, with a trace. Small, for the tests that are not about the metrics. */
function tiny(name = 'tiny'): EvalDefinition<string, string, string> {
  return defineEval({
    name,
    dataset: { id: `${name}-v1`, cases: [{ id: 'a', input: 'x', expected: 'x', tags: ['t'] }] },
    task: async (input: string, ctx) => {
      ctx.traceId = `tr-${name}`;
      return input;
    },
    scorers: [exact],
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});
it('trims whitespace around the MLflow host before sending requests', async () => {
  const server = fakeMlflow({ experiments: [{ id: '7', name: 'evals' }] });
  const reporter = mlflowReporter({
    host: ` \n${host}/ \t`,
    experimentId: '7',
    fetch: server.fetch,
  });
  const { result } = await runWith(reporter, tiny());
  expect(result.reporterErrors).toEqual([]);
  expect(server.runs).toHaveLength(1);
});

describe('the experiment', () => {
  it('is used by its id, with no call to look it up', async () => {
    const server = fakeMlflow({ experiments: [{ id: '7', name: 'evals' }] });
    const reporter = mlflowReporter({ host, experimentId: '7', fetch: server.fetch });

    await runWith(reporter, tiny());

    expect(server.calls.some((call) => call.path.includes('/experiments/'))).toBe(false);
    expect(onlyRun(server).experimentId).toBe('7');
  });

  it('is found by its name', async () => {
    const server = fakeMlflow({ experiments: [{ id: '7', name: '/Shared/evals' }] });
    const reporter = mlflowReporter({ host, experimentName: '/Shared/evals', fetch: server.fetch });

    await runWith(reporter, tiny());

    expect(callsTo(server, 'GET', GET_BY_NAME).map((call) => call.query)).toEqual([
      { experiment_name: '/Shared/evals' },
    ]);
    expect(callsTo(server, 'POST', CREATE_EXPERIMENT)).toEqual([]);
    expect(onlyRun(server).experimentId).toBe('7');
  });

  it('is created when no experiment has the name', async () => {
    const server = fakeMlflow();
    const reporter = mlflowReporter({ host, experimentName: 'new evals', fetch: server.fetch });

    await runWith(reporter, tiny());

    const created = callsTo(server, 'POST', CREATE_EXPERIMENT);
    expect(created.map((call) => call.body)).toEqual([{ name: 'new evals' }]);
    const [experiment] = [...server.experiments.values()];
    expect(experiment?.name).toBe('new evals');
    expect(onlyRun(server).experimentId).toBe(experiment?.id);
  });

  it('is created when the token is a part of the error code that says it is missing', async () => {
    // The client decides from the code that the server sent. Only the text of an error is redacted.
    const server = fakeMlflow({ token: 'RESOURCE' });
    const reporter = mlflowReporter({
      host,
      experimentName: 'new evals',
      token: 'RESOURCE',
      fetch: server.fetch,
    });

    const { result } = await runWith(reporter, tiny());

    expect(result.reporterErrors).toEqual([]);
    expect(callsTo(server, 'POST', CREATE_EXPERIMENT).map((call) => call.body)).toEqual([
      { name: 'new evals' },
    ]);
  });

  it.each(['RESOURCE_ALREADY_EXISTS', 'ALREADY_EXISTS'])(
    'is the one that another process created between the lookup and the create (%s)',
    async (code) => {
      const server = fakeMlflow({
        intercept: (call, fake) => {
          if (call.path !== CREATE_EXPERIMENT) return undefined;
          fake.experiments.set('55', { id: '55', name: 'raced', lifecycle: 'active' });
          return code === 'ALREADY_EXISTS' ? errorReply(code, 'exists') : undefined;
        },
      });
      const reporter = mlflowReporter({ host, experimentName: 'raced', fetch: server.fetch });

      const { result } = await runWith(reporter, tiny());

      expect(result.reporterErrors).toEqual([]);
      expect(onlyRun(server).experimentId).toBe('55');
    },
  );

  it('is not looked up again when the create fails for another reason than a race', async () => {
    const server = fakeMlflow({
      intercept: (call) =>
        call.path === CREATE_EXPERIMENT
          ? errorReply('INTERNAL_ERROR', 'the database is down')
          : undefined,
    });
    const reporter = mlflowReporter({ host, experimentName: 'new evals', fetch: server.fetch });

    const { result } = await runWith(reporter, tiny());

    expect(callsTo(server, 'GET', GET_BY_NAME)).toHaveLength(1);
    expect(result.reporterErrors[0]?.message).toContain(`POST ${CREATE_EXPERIMENT} returned 500`);
    expect(server.runs).toEqual([]);
  });

  it('names the failed create, not the lookup, when the race left no experiment to find', async () => {
    const server = fakeMlflow({
      intercept: (call) =>
        call.path === CREATE_EXPERIMENT
          ? errorReply('RESOURCE_ALREADY_EXISTS', 'exists')
          : undefined,
    });
    const reporter = mlflowReporter({ host, experimentName: 'gone', fetch: server.fetch });

    const { result } = await runWith(reporter, tiny());

    // The second lookup finds nothing, so the error of the create stands.
    expect(callsTo(server, 'GET', GET_BY_NAME)).toHaveLength(2);
    expect(result.reporterErrors[0]?.message).toContain(`POST ${CREATE_EXPERIMENT} returned 400`);
    expect(result.reporterErrors[0]?.message).toContain('RESOURCE_ALREADY_EXISTS');
    expect(server.runs).toEqual([]);
  });

  it('is looked up once for runs that share the reporter, also at the same time', async () => {
    const server = fakeMlflow();
    const reporter = mlflowReporter({ host, experimentName: 'shared', fetch: server.fetch });

    await Promise.all([runWith(reporter, tiny('one')), runWith(reporter, tiny('two'))]);
    await runWith(reporter, tiny('three'));

    expect(callsTo(server, 'GET', GET_BY_NAME)).toHaveLength(1);
    expect(callsTo(server, 'POST', CREATE_EXPERIMENT)).toHaveLength(1);
    expect(new Set(server.runs.map((run) => run.experimentId)).size).toBe(1);
    expect(server.runs).toHaveLength(3);
  });

  it('is looked up again by the next run when the lookup failed', async () => {
    let lookups = 0;
    const server = fakeMlflow({
      experiments: [{ id: '7', name: 'evals' }],
      intercept: (call) =>
        call.path === GET_BY_NAME && ++lookups === 1
          ? errorReply('INTERNAL_ERROR', 'later')
          : undefined,
    });
    const reporter = mlflowReporter({ host, experimentName: 'evals', fetch: server.fetch });

    const first = await runWith(reporter, tiny());
    const second = await runWith(reporter, tiny());

    expect(first.result.reporterErrors).toHaveLength(1);
    expect(second.result.reporterErrors).toEqual([]);
    expect(server.runs).toHaveLength(1);
  });

  it.each([
    { status: 404, leaf: 'invalid', diagnostic: 'returned 404' },
    { status: 500, leaf: '0', diagnostic: 'returned 500' },
    { status: 200, leaf: 'invalid', diagnostic: 'replied with text that is not JSON' },
    { status: 200, leaf: '0', diagnostic: 'has no "experiment.experiment_id"' },
  ])('keeps the error category for a deep $status experiment reply ($leaf)', async (row) => {
    const body = `{"extra":${'['.repeat(10_000)}${row.leaf}${']'.repeat(10_000)}}`;
    const server = fakeMlflow({
      intercept: (call) =>
        call.path === GET_BY_NAME ? new Response(body, { status: row.status }) : undefined,
    });
    const reporter = mlflowReporter({ host, experimentName: 'evals', fetch: server.fetch });
    const { events } = await runWith(recorder(), tiny());
    const error = await Promise.resolve(reporter.onEvent(eventOf(events, 'RunStarted'))).catch(
      (failure: unknown) => failure,
    );
    expect(isInfrastructureError(error)).toBe(true);
    expect(error).toHaveProperty('message', expect.stringContaining(row.diagnostic));
    expect(server.calls.map((call) => call.path)).toEqual([GET_BY_NAME]);
  });

  it('is not created when the lookup fails for another reason than a missing experiment', async () => {
    const server = fakeMlflow({
      intercept: (call) =>
        call.path === GET_BY_NAME
          ? new Response('<html>Not Found</html>', { status: 404 })
          : undefined,
    });
    const reporter = mlflowReporter({ host, experimentName: 'evals', fetch: server.fetch });

    const { result } = await runWith(reporter, tiny());

    expect(callsTo(server, 'POST', CREATE_EXPERIMENT)).toEqual([]);
    expect(server.runs).toEqual([]);
    expect(result.reporterErrors[0]?.message).toContain(
      `GET ${GET_BY_NAME}?experiment_name=evals returned 404`,
    );
  });

  it('is refused when it was deleted, because a run cannot go into it', async () => {
    const server = fakeMlflow({ experiments: [{ id: '7', name: 'evals' }] });
    const deleted = server.experiments.get('7');
    if (deleted) deleted.lifecycle = 'deleted';
    const reporter = mlflowReporter({ host, experimentName: 'evals', fetch: server.fetch });

    const { result } = await runWith(reporter, tiny());

    expect(result.reporterErrors[0]?.message).toContain('experiment "evals" is deleted');
    expect(server.runs).toEqual([]);
  });
});

describe('the requests', () => {
  it('go to the host with its path, also when the host ends in slashes', async () => {
    const server = fakeMlflow({ experiments: [{ id: '7', name: 'evals' }], prefix: '/mlflow' });
    const reporter = mlflowReporter({
      host: 'http://proxy.test/mlflow//',
      experimentId: '7',
      fetch: server.fetch,
    });

    const { result } = await runWith(reporter, tiny());

    expect(result.reporterErrors).toEqual([]);
    expect(server.calls[0]?.url).toBe('http://proxy.test/mlflow/api/2.0/mlflow/runs/create');
  });

  it('ask for JSON and say that the body is JSON', async () => {
    const server = fakeMlflow({ experiments: [{ id: '7', name: 'evals' }] });
    const reporter = mlflowReporter({ host, experimentId: '7', fetch: server.fetch });

    await runWith(reporter, tiny());

    for (const call of server.calls) {
      const { accept } = call.headers;
      expect(accept).toBe('application/json');
      expect(call.headers['content-type']).toBe('application/json');
    }
  });

  // A GET has no body, so it has nothing to say about the type of one.
  it('say that the body is JSON only when they have a body', async () => {
    const server = fakeMlflow({ experiments: [{ id: '7', name: 'evals' }] });
    const reporter = mlflowReporter({ host, experimentName: 'evals', fetch: server.fetch });

    await runWith(reporter, tiny());

    const gets = server.calls.filter((call) => call.method === 'GET');
    const posts = server.calls.filter((call) => call.method === 'POST');
    expect(gets.length).toBeGreaterThan(0);
    expect(posts.length).toBeGreaterThan(0);
    for (const call of gets) {
      const { accept } = call.headers;
      expect(accept).toBe('application/json');
      expect(call.headers).not.toHaveProperty('content-type');
    }
    for (const call of posts) expect(call.headers['content-type']).toBe('application/json');
  });

  it('carry a token as a bearer token, and no Authorization header without one', async () => {
    const withToken = fakeMlflow({ experiments: [{ id: '7', name: 'evals' }], token: 'secret' });
    const open = fakeMlflow({ experiments: [{ id: '7', name: 'evals' }] });

    const authorized = await runWith(
      mlflowReporter({ host, experimentId: '7', token: 'secret', fetch: withToken.fetch }),
      tiny(),
    );
    await runWith(mlflowReporter({ host, experimentId: '7', fetch: open.fetch }), tiny());

    expect(authorized.result.reporterErrors).toEqual([]);
    expect(
      withToken.calls.every(({ headers: { authorization } }) => authorization === 'Bearer secret'),
    ).toBe(true);
    expect(open.calls.some((call) => 'authorization' in call.headers)).toBe(false);
  });

  it('call a token function before each request, so that a renewed token is used', async () => {
    const server = fakeMlflow({ experiments: [{ id: '7', name: 'evals' }] });
    let issued = 0;
    const reporter = mlflowReporter({
      host,
      experimentId: '7',
      fetch: server.fetch,
      token: async () => `token-${++issued}`,
    });

    await runWith(reporter);

    expect(server.calls.length).toBeGreaterThan(10);
    expect(issued).toBe(server.calls.length);
    expect(server.calls.map(({ headers: { authorization } }) => authorization)).toEqual(
      server.calls.map((_, index) => `Bearer token-${index + 1}`),
    );
  });

  it('report a token function that throws, with its own message', async () => {
    const server = fakeMlflow({ experiments: [{ id: '7', name: 'evals' }] });
    const reporter = mlflowReporter({
      host,
      experimentId: '7',
      fetch: server.fetch,
      token: () => {
        throw new Error('the vault is sealed');
      },
    });

    const { result } = await runWith(reporter, tiny());

    expect(result.reporterErrors[0]?.message).toBe('the vault is sealed');
    expect(server.calls).toEqual([]);
  });

  it('report a token function that returns no text', async () => {
    const server = fakeMlflow({ experiments: [{ id: '7', name: 'evals' }] });
    const reporter = mlflowReporter({
      host,
      experimentId: '7',
      fetch: server.fetch,
      token: () => '',
    });

    const { result } = await runWith(reporter, tiny());

    expect(result.reporterErrors[0]?.message).toContain('the token must be a non-empty string');
    expect(server.calls).toEqual([]);
  });

  it('use the global fetch of the moment, when the option is not given', async () => {
    const server = fakeMlflow({ experiments: [{ id: '7', name: 'evals' }] });
    const reporter = mlflowReporter({ host, experimentId: '7' });
    vi.stubGlobal('fetch', server.fetch);

    const { result } = await runWith(reporter, tiny());

    expect(result.reporterErrors).toEqual([]);
    expect(server.runs).toHaveLength(1);
  });
});

describe('an error', () => {
  it('from the server names the method, the path, the status and the start of the body', async () => {
    const server = fakeMlflow({
      experiments: [{ id: '7', name: 'evals' }],
      intercept: (call) =>
        call.path === LOG
          ? errorReply('INTERNAL_ERROR', `database is down ${'.'.repeat(500)}`)
          : undefined,
    });
    const reporter = mlflowReporter({ host, experimentId: '7', fetch: server.fetch });

    const { result } = await runWith(reporter);

    expect(result.reporterErrors).toHaveLength(1);
    const [error] = result.reporterErrors;
    expect(error?.name).toBe('InfrastructureError');
    expect(error?.message).toContain('POST /api/2.0/mlflow/runs/log-batch returned 500');
    expect(error?.message).toContain('"error_code":"INTERNAL_ERROR"');
    expect(error?.message).toContain('database is down');
    // Only the start of a long body.
    expect(error?.message.length).toBeLessThan(500);
  });

  // The message shows the first 300 characters of a body, and `…` when there are more.
  it.each([
    ['all of 300 characters', 'x'.repeat(300), 'x'.repeat(300)],
    ['the first 300 of 301 characters', 'x'.repeat(301), `${'x'.repeat(300)}…`],
    [
      'the white space of a body as single spaces',
      '  line one\n\n  line   two \n',
      'line one line two',
    ],
    ['(no body) for an empty body', '', '(no body)'],
  ])('from the server shows %s', async (_name, body, shown) => {
    const server = fakeMlflow({
      experiments: [{ id: '7', name: 'evals' }],
      intercept: (call) => (call.path === LOG ? new Response(body, { status: 500 }) : undefined),
    });
    const reporter = mlflowReporter({ host, experimentId: '7', fetch: server.fetch });

    const { result } = await runWith(reporter);

    expect(result.reporterErrors[0]?.message).toBe(`mlflow: POST ${LOG} returned 500: ${shown}`);
  });

  it.each([
    ['all of 300 characters', 'x'.repeat(300), 'x'.repeat(300)],
    ['the first 300 of 301 characters', 'x'.repeat(301), `${'x'.repeat(300)}…`],
  ])('from a reply that is not JSON shows %s', async (_name, text, shown) => {
    const reporter = mlflowReporter({
      host,
      experimentId: '7',
      fetch: async () => ({ ok: true, status: 200, text: async () => text }),
    });

    const { result } = await runWith(reporter, tiny());

    expect(result.reporterErrors[0]?.message).toBe(
      `mlflow: POST /api/2.0/mlflow/runs/create replied with text that is not JSON: ${shown}`,
    );
  });

  it('never changes an outcome, and ends the run as FAILED', async () => {
    const server = fakeMlflow({
      experiments: [{ id: '7', name: 'evals' }],
      intercept: (call) => (call.path === LOG ? errorReply('INTERNAL_ERROR', 'down') : undefined),
    });
    const reporter = mlflowReporter({ host, experimentId: '7', fetch: server.fetch });

    const { result } = await runWith(reporter);

    expect(result.summary.cases).toEqual({
      pass: 3,
      fail: 1,
      error: 1,
      skip: 1,
      xfail: 0,
      xpass: 0,
    });
    const run = onlyRun(server);
    expect(run.status).toBe('FAILED');
    // The first call to log-batch failed, so the run got no event after RunStarted.
    expect(server.calls.map((call) => call.path.split('/').slice(-2).join('/'))).toEqual([
      'runs/create',
      'runs/log-batch',
      'runs/update',
    ]);
  });

  it('while the run completes leaves the metrics out, and ends the run as FAILED', async () => {
    let batches = 0;
    const server = fakeMlflow({
      experiments: [{ id: '7', name: 'evals' }],
      intercept: (call) =>
        call.path === LOG && ++batches === 2 ? errorReply('INTERNAL_ERROR', 'down') : undefined,
    });
    const reporter = mlflowReporter({ host, experimentId: '7', fetch: server.fetch });

    const { result } = await runWith(reporter);

    expect(result.reporterErrors).toHaveLength(1);
    const run = onlyRun(server);
    expect(run.status).toBe('FAILED');
    expect(run.metrics).toEqual([]);
    // No assessment goes to a trace of a run that failed.
    expect(server.assessments).toEqual([]);
  });

  it('from an event that is not valid ends the run as FAILED, and the reporter forgets the run', async () => {
    const server = fakeMlflow({ experiments: [{ id: '7', name: 'evals' }] });
    const reporter = mlflowReporter({ host, experimentId: '7', fetch: server.fetch });
    const { events } = await runWith(recorder(), tiny());
    const trial = eventOf(events, 'TrialCompleted');
    // An event that another writer made, and that breaks the schema: the scores are missing.
    const broken = { ...trial, scores: undefined } as unknown as TrialkitEvent;

    await reporter.onEvent(eventOf(events, 'RunStarted'));
    await expect(reporter.onEvent(broken)).rejects.toThrow(TypeError);
    const calls = server.calls.length;
    await reporter.onEvent(eventOf(events, 'CaseCompleted'));
    await reporter.onEvent(eventOf(events, 'RunCompleted'));

    expect(onlyRun(server).status).toBe('FAILED');
    // The run is gone from the reporter: the events after the error send nothing.
    expect(server.calls).toHaveLength(calls);
  });

  it('from the network names the method and path without retaining the error', async () => {
    const reporter = mlflowReporter({
      host,
      experimentId: '7',
      fetch: async () => {
        throw new TypeError('fetch failed', {
          cause: new Error('connect ECONNREFUSED 127.0.0.1:5000'),
        });
      },
    });

    const { result } = await runWith(reporter, tiny());

    expect(result.reporterErrors[0]).toMatchObject({
      name: 'InfrastructureError',
      message: 'mlflow: POST /api/2.0/mlflow/runs/create failed: fetch failed',
    });
    expect(result.reporterErrors[0]?.cause).toBeUndefined();
  });

  // The next four tests are about a real timer, so they wait for 20 ms.
  it('from a request that gets no reply within requestTimeoutMs names the limit', async () => {
    const reporter = mlflowReporter({
      host,
      experimentId: '7',
      requestTimeoutMs: 20,
      // A `fetch` that ignores the signal still gets the limit.
      fetch: () => new Promise<never>(() => undefined),
    });

    const { result } = await runWith(reporter, tiny());

    expect(result.reporterErrors[0]).toMatchObject({
      name: 'InfrastructureError',
      message: 'mlflow: POST /api/2.0/mlflow/runs/create failed: no reply within 20 ms',
    });
  });

  it('aborts the signal of the request when the limit passes, and not before', async () => {
    const server = fakeMlflow({ experiments: [{ id: '7', name: 'evals' }] });
    const requests: { hanging: boolean; signal: AbortSignal }[] = [];
    const reporter = mlflowReporter({
      host,
      experimentId: '7',
      requestTimeoutMs: 20,
      fetch: (url, init) => {
        const hanging = url.endsWith('/runs/update');
        requests.push({ hanging, signal: init.signal });
        if (!hanging) return server.fetch(url, init);
        return new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () => reject(new Error('aborted')));
        });
      },
    });

    const { result } = await runWith(reporter, tiny());

    // `runs/update` hangs until the signal aborts it. The requests before it were not aborted.
    expect(result.reporterErrors[0]?.message).toBe(
      'mlflow: POST /api/2.0/mlflow/runs/update failed: no reply within 20 ms',
    );
    const aborted = (hanging: boolean) =>
      requests
        .filter((request) => request.hanging === hanging)
        .map((request) => request.signal.aborted);
    expect(aborted(true).length).toBeGreaterThan(0);
    expect(aborted(true).every(Boolean)).toBe(true);
    expect(aborted(false).length).toBeGreaterThan(0);
    expect(aborted(false).some(Boolean)).toBe(false);
  });

  it('from a reply whose body does not end within requestTimeoutMs names the limit', async () => {
    const reporter = mlflowReporter({
      host,
      experimentId: '7',
      requestTimeoutMs: 20,
      fetch: async () => ({
        ok: true,
        status: 200,
        text: () => new Promise<never>(() => undefined),
      }),
    });

    const { result } = await runWith(reporter, tiny());

    expect(result.reporterErrors[0]?.message).toBe(
      'mlflow: POST /api/2.0/mlflow/runs/create failed: no reply within 20 ms',
    );
  });

  it('from a token function that does not answer within requestTimeoutMs names the limit', async () => {
    const server = fakeMlflow({ experiments: [{ id: '7', name: 'evals' }] });
    const reporter = mlflowReporter({
      host,
      experimentId: '7',
      requestTimeoutMs: 20,
      fetch: server.fetch,
      // The limit also holds for the token function: the reporter stops waiting for it.
      token: () => new Promise<never>(() => undefined),
    });

    const { result } = await runWith(reporter, tiny());

    expect(result.reporterErrors[0]).toMatchObject({
      name: 'InfrastructureError',
      message: 'mlflow: POST /api/2.0/mlflow/runs/create failed: no reply within 20 ms',
    });
    expect(server.calls).toEqual([]);
  });

  it('is clear when the reply is not JSON, for example the login page of a proxy', async () => {
    const reporter = mlflowReporter({
      host,
      experimentId: '7',
      fetch: async () => ({ ok: true, status: 200, text: async () => '<html>Sign in</html>' }),
    });

    const { result } = await runWith(reporter, tiny());

    expect(result.reporterErrors[0]?.message).toBe(
      'mlflow: POST /api/2.0/mlflow/runs/create replied with text that is not JSON: <html>Sign in</html>',
    );
  });

  it('is clear when a reply has no run id', async () => {
    const reporter = mlflowReporter({
      host,
      experimentId: '7',
      fetch: async () => ({ ok: true, status: 200, text: async () => '{"run":{}}' }),
    });

    const { result } = await runWith(reporter, tiny());

    expect(result.reporterErrors[0]?.message).toBe(
      'mlflow: the reply of POST /api/2.0/mlflow/runs/create has no "run.info.run_id"',
    );
  });

  it('is a 401 when the token is wrong, with the code of the server', async () => {
    const server = fakeMlflow({ experiments: [{ id: '7', name: 'evals' }], token: 'right' });
    const reporter = mlflowReporter({
      host,
      experimentId: '7',
      token: 's3cr3t-token',
      fetch: server.fetch,
    });

    const { result } = await runWith(reporter, tiny());

    expect(result.reporterErrors[0]?.message).toContain('returned 401');
    expect(result.reporterErrors[0]?.message).toContain('UNAUTHENTICATED');
    // The error never holds the token.
    expect(result.reporterErrors[0]?.message).not.toContain('s3cr3t-token');
  });
});

describe('a reporter that several runs share', () => {
  function animals(): EvalDefinition<string, string, string> {
    return defineEval({
      name: 'animals',
      dataset: {
        id: 'animals-v1',
        cases: [
          { id: 'cat', input: 'cat', expected: 'cat', tags: ['pets'] },
          { id: 'lion', input: 'lion', expected: 'lion', tags: ['wild'] },
        ],
      },
      task: async (input: string, ctx) => {
        ctx.traceId = `tr-animals-${ctx.caseId}`;
        return input;
      },
      scorers: [exact],
    });
  }

  function expectSeparate(server: FakeMlflow, runIds: { capitals: string; animals: string }) {
    expect(server.runs).toHaveLength(2);
    const run = (name: string) => {
      const found = server.runs.find((candidate) => candidate.tags.get('trialkit.eval') === name);
      if (!found) throw new Error(`no run of ${name}`);
      return found;
    };
    const capitalsRun = run('capitals');
    const animalsRun = run('animals');

    expect(capitalsRun.tags.get('trialkit.run_id')).toBe(runIds.capitals);
    expect(animalsRun.tags.get('trialkit.run_id')).toBe(runIds.animals);
    expect(latestMetrics(animalsRun)['cases.pass']).toBe(2);
    expect(latestMetrics(capitalsRun)['cases.pass']).toBe(3);
    expect(Object.keys(latestMetrics(animalsRun)).filter((key) => key.includes('europe'))).toEqual(
      [],
    );
    expect(Object.keys(latestMetrics(capitalsRun)).filter((key) => key.includes('pets'))).toEqual(
      [],
    );
    expect(latestMetrics(animalsRun)['tag.pets.cases.pass_rate']).toBe(1);

    // Each assessment names the run of its own eval, both ways.
    for (const assessment of server.assessments) {
      const metadata = metadataOf(assessment);
      const owner = metadata['trialkit.run_id'] === runIds.animals ? animalsRun : capitalsRun;
      expect(metadata['mlflow.assessment.sourceRunId']).toBe(owner.id);
    }
    const ofAnimals = server.assessments.filter(({ traceId }) => traceId.startsWith('tr-animals'));
    expect(ofAnimals).toHaveLength(2);
    expect(ofAnimals.map((assessment) => metadataOf(assessment)['trialkit.run_id'])).toEqual([
      runIds.animals,
      runIds.animals,
    ]);
  }

  it('keeps each run apart when they run one after another', async () => {
    const server = fakeMlflow({ experiments: [{ id: '7', name: 'evals' }] });
    const reporter = mlflowReporter({ host, experimentId: '7', fetch: server.fetch });

    const first = await runWith(reporter, capitals());
    const second = await runWith(reporter, animals());

    expectSeparate(server, {
      capitals: eventOf(first.events, 'RunStarted').runId,
      animals: eventOf(second.events, 'RunStarted').runId,
    });
  });

  it('keeps each run apart when they run at the same time', async () => {
    const server = fakeMlflow({ experiments: [{ id: '7', name: 'evals' }] });
    const reporter = mlflowReporter({ host, experimentId: '7', fetch: server.fetch });

    const [first, second] = await Promise.all([
      runWith(reporter, capitals(), { concurrency: 3 }),
      runWith(reporter, animals(), { concurrency: 2 }),
    ]);

    expectSeparate(server, {
      capitals: eventOf(first.events, 'RunStarted').runId,
      animals: eventOf(second.events, 'RunStarted').runId,
    });
    expect(first.result.reporterErrors).toEqual([]);
    expect(second.result.reporterErrors).toEqual([]);
  });

  it('forgets a run when it completes: a late event does nothing', async () => {
    const server = fakeMlflow({ experiments: [{ id: '7', name: 'evals' }] });
    const reporter = mlflowReporter({ host, experimentId: '7', fetch: server.fetch });
    const { events } = await runWith(reporter);
    const calls = server.calls.length;

    for (const event of events.filter((candidate) => candidate.type !== 'RunStarted')) {
      await reporter.onEvent(event);
    }

    expect(server.calls).toHaveLength(calls);
  });
});

describe('the options', () => {
  const valid = { host, experimentId: '7' };
  // The tests pass options that the types refuse, on purpose.
  const bad = (options: object) => () => mlflowReporter(options as MlflowReporterOptions);

  it.each<[string, object, RegExp]>([
    ['no experiment', { host }, /needs exactly one of \{ experimentId \} or \{ experimentName \}/],
    [
      'both experiments',
      { host, experimentId: '7', experimentName: 'evals' },
      /needs exactly one of/,
    ],
    [
      'an empty experimentId',
      { host, experimentId: '' },
      /experimentId must be a non-empty string, got ""/,
    ],
    [
      'a number as experimentId',
      { host, experimentId: 7 },
      /experimentId must be a non-empty string, got 7/,
    ],
    [
      'a blank experimentName',
      { host, experimentName: '  ' },
      /experimentName must be a non-empty string/,
    ],
    [
      'an experimentName with a lone surrogate',
      { host, experimentName: 'a\ud800' },
      /^mlflowReporter: experimentName must not have a lone surrogate, got "a\\ud800"$/,
    ],
    [
      'an experimentId with a lone surrogate',
      { host, experimentId: '7\udc00' },
      /^mlflowReporter: experimentId must not have a lone surrogate, got /,
    ],
    [
      'a runName with a lone surrogate',
      { host, experimentId: '7', runName: '\ud800' },
      /^mlflowReporter: runName must not have a lone surrogate, got /,
    ],
    [
      'no host',
      { experimentId: '7' },
      /host must be the http\(s\) URL of the server.*, got undefined/,
    ],
    [
      'an empty host',
      { host: '', experimentId: '7' },
      /host must be the http\(s\) URL of the server, such as .*, got a blank string/,
    ],
    [
      'a host without a scheme',
      { host: 'localhost:5000', experimentId: '7' },
      /host must be the http\(s\) URL.*, got a string that is not an http\(s\) URL/,
    ],
    [
      'a host that is not http',
      { host: 'ftp://mlflow.test', experimentId: '7' },
      /host must be the http\(s\) URL.*, got a string that is not an http\(s\) URL/,
    ],
    [
      'a host with a query',
      { host: `${host}/?o=1`, experimentId: '7' },
      /host must be the http\(s\) URL.*, got a URL with a query or a fragment/,
    ],
    [
      'a host with a fragment',
      { host: `${host}/#/experiments/1`, experimentId: '7' },
      /host must be.*, got a URL with a query or a fragment/,
    ],
    [
      'a host with a user name',
      { host: 'http://user@mlflow.test', experimentId: '7' },
      /host must be.*, got a URL with a user name or password/,
    ],
    [
      'a token with a lone surrogate',
      { ...valid, token: 'secret\ud800' },
      /^mlflowReporter: token must not have a lone surrogate$/,
    ],
    [
      'an empty token',
      { ...valid, token: '' },
      /token must be a non-empty string or a function, got a blank string/,
    ],
    [
      'a token that is a number',
      { ...valid, token: 5 },
      /token must be a non-empty string or a function, got a number/,
    ],
    ['an empty runName', { ...valid, runName: '' }, /runName must be a non-empty string, got ""/],
    [
      'a fetch that is no function',
      { ...valid, fetch: 'nope' },
      /fetch must be a function, got "nope"/,
    ],
  ])('refuse %s when the reporter is created', (_name, options, message) => {
    expect(bad(options)).toThrow(TypeError);
    expect(bad(options)).toThrow(message);
  });

  it.each([
    ['zero', 0],
    ['a fraction', 1.5],
    ['more than a timer takes', 2 ** 31],
    ['NaN', Number.NaN],
    ['text', '5'],
  ])(
    'refuse a requestTimeoutMs that is %s when the reporter is created',
    (_name, requestTimeoutMs) => {
      expect(bad({ ...valid, requestTimeoutMs })).toThrow(RangeError);
      expect(bad({ ...valid, requestTimeoutMs })).toThrow(
        /^mlflowReporter: requestTimeoutMs must be an integer from 1 to 2147483647, got /,
      );
    },
  );

  it('accept a requestTimeoutMs from 1 to 2147483647', () => {
    expect(() => mlflowReporter({ ...valid, requestTimeoutMs: 1 })).not.toThrow();
    expect(() => mlflowReporter({ ...valid, requestTimeoutMs: 2 ** 31 - 1 })).not.toThrow();
  });

  it('name the function that was called', () => {
    expect(bad({})).toThrow(/^mlflowReporter needs exactly one/);
    expect(bad({ experimentId: '7' })).toThrow(/^mlflowReporter: host must be/);
  });

  it('describe a value that cannot be turned into text, and still throw a TypeError', () => {
    const noPrototype = Object.create(null) as object;
    expect(bad({ host: noPrototype, experimentId: '7' })).toThrow(TypeError);
    expect(bad({ ...valid, token: 10n })).toThrow(/token must be a non-empty string or a function/);
    expect(bad(undefined as unknown as object)).toThrow(
      'mlflowReporter: options must be an object, got undefined',
    );
  });

  it('refuse a runtime without a global fetch, unless the fetch option is given', () => {
    vi.stubGlobal('fetch', undefined);

    expect(bad(valid)).toThrow(/this runtime has no global fetch; give the fetch option/);
    expect(() => mlflowReporter({ ...valid, fetch: fakeMlflow().fetch })).not.toThrow();
  });

  it('accepts exactly one of experimentId and experimentName at compile time', () => {
    // `tsc` checks these lines: a line that does not fail needs no @ts-expect-error.
    // @ts-expect-error both experiments
    const both: MlflowReporterOptions = { host, experimentId: '7', experimentName: 'evals' };
    // @ts-expect-error no experiment
    const none: MlflowReporterOptions = { host };
    const byId: MlflowReporterOptions = { host, experimentId: '7' };
    const byName: MlflowReporterOptions = { host, experimentName: 'evals' };
    // The global `fetch` has the type of the option, so that `fetch` needs no wrapper.
    const withGlobalFetch: MlflowReporterOptions = { host, experimentId: '7', fetch };

    expect(bad(both)).toThrow(/needs exactly one/);
    expect(bad(none)).toThrow(/needs exactly one/);
    expect(() => mlflowReporter({ ...byId, fetch: fakeMlflow().fetch })).not.toThrow();
    expect(() => mlflowReporter({ ...byName, fetch: fakeMlflow().fetch })).not.toThrow();
    expect(() => mlflowReporter(withGlobalFetch)).not.toThrow();
  });
});

/** The error that `work` throws. */
function thrownBy(work: () => unknown): Error {
  try {
    work();
  } catch (error) {
    return error as Error;
  }
  throw new Error('the call did not throw');
}

describe('a secret in an error', () => {
  const SECRET = 'xxxx-leak-me-xxxx';
  const valid = { host, experimentId: '7' };
  // The tests pass options that the types refuse, on purpose.
  const bad = (options: object) => () => mlflowReporter(options as MlflowReporterOptions);
  /** Every text that a log can print for the error and its causes. */
  const printed = (error: unknown) => inspect(error, { depth: 8 });

  it.each([
    ['an object', { access_token: SECRET, expires_in: 3 }, 'an object'],
    ['a list', [SECRET], 'an array'],
  ])('says the kind of a token that is %s, and not what it holds', (_name, token, kind) => {
    const error = thrownBy(bad({ ...valid, token }));

    expect(error).toBeInstanceOf(TypeError);
    expect(error.message).toBe(
      `mlflowReporter: token must be a non-empty string or a function, got ${kind}`,
    );
    expect(printed(error)).not.toContain(SECRET);
  });

  it('says the kind of the result of a token function, and not what it holds', async () => {
    const server = fakeMlflow({ experiments: [{ id: '7', name: 'evals' }] });
    // The reply of an OAuth server, which a function that renews a token can return by mistake.
    const token = (() => ({ access_token: SECRET, expires_in: 3 })) as unknown as () => string;
    const reporter = mlflowReporter({ ...valid, fetch: server.fetch, token });

    const { result } = await runWith(reporter, tiny());

    expect(result.reporterErrors.map(({ message }) => message)).toEqual([
      'mlflow: the token must be a non-empty string, got an object',
    ]);
    expect(JSON.stringify(result.reporterErrors)).not.toContain(SECRET);
    expect(server.calls).toEqual([]);
  });

  it.each<[string, unknown]>([
    ['a password and a query', `https://user:${SECRET}@h.example/?o=1`],
    ['a password', `https://user:${SECRET}@h.example`],
    ['a password and no scheme', `user:${SECRET}@h.example`],
    ['a URL object with a password', new URL(`https://user:${SECRET}@h.example`)],
    ['a list with a URL', [`https://user:${SECRET}@h.example`]],
  ])('does not show a host that is %s', (_name, value) => {
    const error = thrownBy(bad({ host: value, experimentId: '7' }));

    expect(error).toBeInstanceOf(TypeError);
    expect(error.message).toMatch(
      /^mlflowReporter: host must be the http\(s\) URL of the server, such as .*, got /,
    );
    expect(printed(error)).not.toContain(SECRET);
  });
});

describe('a redirect', () => {
  function listen(server: Server): Promise<string> {
    const { promise, resolve } = Promise.withResolvers<string>();
    server.listen(0, '127.0.0.1', () => {
      resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    });
    return promise;
  }

  it.each([301, 302, 303, 307, 308])(
    'does not follow a %i across origins with a bearer token',
    async (status) => {
      const sourceTokens: (string | undefined)[] = [];
      const targetTokens: (string | undefined)[] = [];
      const other = createServer((request, response) => {
        targetTokens.push(request.headers.authorization);
        response.end('{}');
      });
      const otherUrl = await listen(other);
      const redirecting = createServer((request, response) => {
        sourceTokens.push(request.headers.authorization);
        response.writeHead(status, { location: `${otherUrl}/api/2.0/mlflow/runs/create` });
        response.end();
      });
      const redirectingUrl = await listen(redirecting);
      try {
        // No `fetch` option: the global `fetch` follows a redirect unless it is told not to.
        const reporter = mlflowReporter({
          host: redirectingUrl,
          experimentId: '7',
          token: 'redirect-test-token',
        });

        const { result } = await runWith(reporter, tiny());

        expect(sourceTokens).toEqual(['Bearer redirect-test-token']);
        expect(targetTokens).toEqual([]);

        expect(result.reporterErrors[0]?.message).toBe(
          `mlflow: POST /api/2.0/mlflow/runs/create returned ${status}: (no body)`,
        );
      } finally {
        for (const server of [redirecting, other]) {
          server.closeAllConnections();
          server.close();
        }
      }
    },
  );
});

it.each([false, true])(
  'rejects a missing token callback result (async=%s)',
  async (asynchronous) => {
    const server = fakeMlflow({ experiments: [{ id: '7', name: 'evals' }] });
    const token = (asynchronous
      ? async () => undefined
      : () => undefined) as unknown as () => string;
    const { result } = await runWith(
      mlflowReporter({ host, experimentId: '7', fetch: server.fetch, token }),
      tiny(),
    );
    expect(result.reporterErrors.map(({ message }) => message)).toEqual([
      'mlflow: the token must be a non-empty string, got undefined',
    ]);
    expect(server.calls).toEqual([]);
  },
);

type HostRow =
  | { host: string; valid: true; prefix: string; base?: string }
  | { host: string; valid: false; got: string };

it.each(
  JSON.parse(
    readFileSync(new URL('../../../spec/fixtures/mlflow-hosts.json', import.meta.url), 'utf8'),
  ) as HostRow[],
)('checks the host before transport: $host', async (row) => {
  if (!row.valid) {
    const fake = fakeMlflow({ experiments: [{ id: '7', name: 'evals' }] });
    const options = { host: row.host, experimentId: '7', fetch: fake.fetch };
    expect(() => mlflowReporter(options)).toThrow(
      `mlflowReporter: host must be the http(s) URL of the server, such as https://mlflow.example.com, got ${row.got}`,
    );
    expect(fake.calls).toEqual([]);
    return;
  }
  const fake = fakeMlflow({ experiments: [{ id: '7', name: 'evals' }], prefix: row.prefix });
  const options = { host: row.host, experimentId: '7', fetch: fake.fetch };
  const { result } = await runWith(mlflowReporter(options), tiny());
  expect(result.reporterErrors).toEqual([]);
  expect(fake.calls[0]?.url).toBe(`${row.base ?? row.host}/api/2.0/mlflow/runs/create`);
});
