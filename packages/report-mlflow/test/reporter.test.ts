import { defineEval, runEval, wilson } from '@trialkit/core';
import { describe, expect, it, vi } from 'vitest';
import { mlflowReporter } from '../src/index.js';
import { fakeMlflow, latestMetrics } from './fake-mlflow.js';
import {
  bodyOf,
  callsTo,
  capitals,
  eventOf,
  exact,
  host,
  LABELS,
  LOG,
  onlyRun,
  runSummary,
  runWith,
} from './helpers.js';

const CREATE = '/api/2.0/mlflow/runs/create';
const UPDATE = '/api/2.0/mlflow/runs/update';

function setup(extra: { runName?: string } = {}) {
  const server = fakeMlflow({ experiments: [{ id: '7', name: 'evals' }] });
  const reporter = mlflowReporter({ host, experimentId: '7', fetch: server.fetch, ...extra });
  return { server, reporter };
}

/** An eval whose cases all pass, with the given tags. */
function passing(name: string, cases: { id: string; tags?: string[]; fails?: boolean }[]) {
  return defineEval({
    name,
    dataset: {
      id: `${name}-v1`,
      cases: cases.map(({ id, tags, fails }) => ({
        id,
        input: fails ? 'wrong' : 'right',
        expected: 'right',
        ...(tags && { tags }),
      })),
    },
    task: async (input: string) => input,
    scorers: [exact],
  });
}

/** The rate, and the bounds of its 95% Wilson interval, as metrics under one name. */
function rateMetrics(name: string, passes: number, n: number) {
  const { low, high } = wilson(passes, n);
  return {
    [`${name}.pass_rate`]: passes / n,
    [`${name}.pass_rate.low`]: low,
    [`${name}.pass_rate.high`]: high,
  };
}

describe('the MLflow run', () => {
  it('does not send trial log attachments to MLflow', async () => {
    const { server, reporter } = setup();
    const definition = defineEval({
      name: 'logs',
      dataset: { cases: [{ id: 'c', input: 'right', expected: 'right' }] },
      task(input, ctx) {
        ctx.log('local-only-evidence');
        return input;
      },
      scorers: [exact],
    });
    const result = await runEval(definition, { reporters: [reporter] });
    expect(result.reporterErrors).toEqual([]);
    expect(JSON.stringify(server.calls)).not.toContain('local-only-evidence');
  });

  it('has the eval, the run id, the dataset hash and the labels as tags', async () => {
    const { server, reporter } = setup();
    const { events } = await runWith(reporter);
    const started = eventOf(events, 'RunStarted');

    const creates = callsTo(server, 'POST', CREATE);
    expect(creates).toHaveLength(1);
    expect(creates[0]?.body).toEqual({
      experiment_id: '7',
      run_name: `capitals ${started.time}`,
      start_time: Date.parse(started.time),
      tags: [
        { key: 'trialkit.eval', value: 'capitals' },
        { key: 'trialkit.run_id', value: started.runId },
        { key: 'trialkit.dataset.hash', value: started.dataset.hash },
        { key: 'trialkit.label.model', value: LABELS.model },
        { key: 'trialkit.label.prompt', value: LABELS.prompt },
      ],
    });
  });

  it('takes its name from the runName option', async () => {
    const { server, reporter } = setup({ runName: 'nightly' });
    await runWith(reporter);
    expect(onlyRun(server).name).toBe('nightly');
  });

  it('has the dataset, the policy and the library as params, logged as soon as the run exists', async () => {
    const { server, reporter } = setup();
    const { events } = await runWith(reporter);

    const [first] = callsTo(server, 'POST', LOG);
    expect(first?.body).toEqual({
      run_id: 'run-1',
      params: [
        { key: 'dataset.id', value: 'capitals-v1' },
        { key: 'policy.trials', value: '2' },
        { key: 'policy.verdict', value: 'atLeast:1' },
        { key: 'policy.earlyStop', value: 'false' },
        { key: 'policy.errorRetries', value: '0' },
        { key: 'library.name', value: '@trialkit/core' },
        { key: 'library.version', value: eventOf(events, 'RunStarted').library.version },
      ],
    });
    expect(server.calls.slice(0, 2).map((call) => call.path)).toEqual([CREATE, LOG]);
  });

  it('logs the template, the prompt hash and the model of each judge as params when the run completes', async () => {
    const { server, reporter } = setup();
    await runWith(reporter);

    const [, last] = callsTo(server, 'POST', LOG);
    const { params } = bodyOf(last);
    expect(params).toEqual([
      { key: 'judge.politeness.model', value: 'fake:judge' },
      { key: 'judge.politeness.template', value: 'rubric@1' },
      { key: 'judge.politeness.promptHash', value: 'sha256:abc' },
    ]);
  });

  it('keeps two judges apart whose names become the same param key, and shortens a long label key', async () => {
    const { server, reporter } = setup();
    const judge = { model: 'fake:judge', template: 'rubric@1', promptHash: 'sha256:abc' };
    const judged = defineEval({
      name: 'judged',
      dataset: { id: 'j', cases: [{ id: 'a', input: 'right', expected: 'right' }] },
      task: async (input: string) => input,
      scorers: ['helpful/v1', 'helpful:v1'].map((name) => ({
        ...exact,
        name,
        score: () => ({ value: 1, pass: true, data: { judge } }),
      })),
    });
    const longKey = 'k'.repeat(300);

    const { result } = await runWith(reporter, judged, { labels: { [longKey]: 'x' } });

    // The fake refuses a batch that has a param key twice, and a key of more than 250 characters.
    expect(result.reporterErrors).toEqual([]);
    const run = onlyRun(server);
    expect([...run.params.keys()].filter((key) => key.startsWith('judge.')).length).toBe(6);
    expect([...run.tags.keys()].filter((key) => key.startsWith('trialkit.label.'))).toHaveLength(1);
  });

  it('finishes with the tag trialkit.ok and the end time of the run', async () => {
    const { server, reporter } = setup();
    const { events } = await runWith(reporter);
    const completed = eventOf(events, 'RunCompleted');

    const run = onlyRun(server);
    expect(run.status).toBe('FINISHED');
    expect(run.endTime).toBe(Date.parse(completed.time));
    expect(run.tags.get('trialkit.ok')).toBe('false');
    expect(run.tags.has('trialkit.stopped_by')).toBe(false);
    expect(callsTo(server, 'POST', UPDATE)[0]?.body).toEqual({
      run_id: 'run-1',
      status: 'FINISHED',
      end_time: Date.parse(completed.time),
    });
  });

  it('tags trialkit.ok true for a run in which everything passed', async () => {
    const { server, reporter } = setup();
    await runWith(reporter, passing('good', [{ id: 'a' }, { id: 'b' }]));
    expect(onlyRun(server).tags.get('trialkit.ok')).toBe('true');
  });

  it('tags trialkit.stopped_by when the token budget stopped the run', async () => {
    const { server, reporter } = setup();
    const budget = defineEval({
      name: 'budget',
      dataset: { id: 'b', cases: ['a', 'b', 'c'].map((id) => ({ id, input: id, expected: id })) },
      task: async (input: string, ctx) => {
        ctx.addUsage({ inputTokens: 10 });
        return input;
      },
      scorers: [exact],
    });

    const { result } = await runWith(reporter, budget, { tokenBudget: 15 });

    expect(result.summary.stoppedBy).toBe('tokenBudget');
    const run = onlyRun(server);
    expect(run.tags.get('trialkit.stopped_by')).toBe('tokenBudget');
    expect(run.tags.get('trialkit.ok')).toBe('false');
  });

  it('tags trialkit.stopped_by when the run signal stopped the run, and still finishes the run', async () => {
    const { server, reporter } = setup();

    const { result } = await runWith(reporter, capitals(), { signal: AbortSignal.abort() });

    expect(result.summary.stoppedBy).toBe('signal');
    const run = onlyRun(server);
    expect(run.tags.get('trialkit.stopped_by')).toBe('signal');
    expect(run.tags.get('trialkit.ok')).toBe('false');
    expect(run.status).toBe('FINISHED');
  });

  it('works with a definition whose types are inferred', async () => {
    const { server, reporter } = setup();
    const definition = defineEval({
      name: 'inferred',
      dataset: { id: 'i', cases: [{ id: 'a', input: 1, expected: 2 }] },
      task: async (n) => n + 1,
      scorers: [
        {
          name: 'equal',
          version: '1',
          score: ({ output, evalCase }) => ({
            value: output === evalCase.expected ? 1 : 0,
            pass: output === evalCase.expected,
          }),
        },
      ],
    });

    const result = await runEval(definition, { reporters: [reporter] });

    expect(result.reporterErrors).toEqual([]);
    expect(onlyRun(server).metrics.length).toBeGreaterThan(0);
  });
});

describe('the metrics', () => {
  it('count the outcomes and the tokens, and give each pass rate with its Wilson bounds, overall and per tag', async () => {
    const { server, reporter } = setup();
    await runWith(reporter);

    // 4 cases ran to pass or fail: france, japan and rome passed, brazil failed (peru errored).
    // Their 8 trials: 5 passed. Tags: easy = france, japan; europe = france, rome; asia = japan;
    // americas and hard = brazil, peru (peru is an error, so it is left out).
    expect(latestMetrics(onlyRun(server))).toEqual({
      'cases.pass': 3,
      'cases.fail': 1,
      'cases.error': 1,
      'cases.skip': 1,
      'cases.xfail': 0,
      'cases.xpass': 0,
      'checks.pass': 1,
      'checks.fail': 0,
      'checks.error': 1,
      'checks.skip': 0,
      'tokens.input': 90,
      'tokens.output': 45,
      ...rateMetrics('cases', 3, 4),
      ...rateMetrics('trials', 5, 8),
      ...rateMetrics('tag.easy.cases', 2, 2),
      ...rateMetrics('tag.easy.trials', 3, 4),
      ...rateMetrics('tag.europe.cases', 2, 2),
      ...rateMetrics('tag.europe.trials', 4, 4),
      ...rateMetrics('tag.asia.cases', 1, 1),
      ...rateMetrics('tag.asia.trials', 1, 2),
      ...rateMetrics('tag.americas.cases', 0, 1),
      ...rateMetrics('tag.americas.trials', 0, 2),
      ...rateMetrics('tag.hard.cases', 0, 1),
      ...rateMetrics('tag.hard.trials', 0, 2),
    });
  });

  it('use the 95% Wilson interval of @trialkit/core', async () => {
    const { server, reporter } = setup();
    await runWith(reporter);

    const metrics = latestMetrics(onlyRun(server));
    // Wilson interval of 3 of 4: from 0.3006 to 0.9544.
    expect(metrics['cases.pass_rate']).toBe(0.75);
    expect(metrics['cases.pass_rate.low']).toBeCloseTo(0.3006, 4);
    expect(metrics['cases.pass_rate.high']).toBeCloseTo(0.9544, 4);
  });

  it('have the time of the end of the run, and step 0', async () => {
    const { server, reporter } = setup();
    const { events } = await runWith(reporter);
    const time = Date.parse(eventOf(events, 'RunCompleted').time);

    const { metrics } = onlyRun(server);
    expect(metrics.length).toBeGreaterThan(40);
    expect(metrics.every((metric) => metric.timestamp === time && metric.step === 0)).toBe(true);
  });

  it('are the same when the cases run at the same time', async () => {
    const serial = setup();
    await runWith(serial.reporter);
    const parallel = setup();
    await runWith(parallel.reporter, capitals(), { concurrency: 4 });

    expect(latestMetrics(onlyRun(parallel.server))).toEqual(latestMetrics(onlyRun(serial.server)));
  });

  it('leave out a rate over no case', async () => {
    const { server, reporter } = setup();
    const skipped = defineEval({
      name: 'skipped',
      dataset: {
        id: 's',
        cases: [{ id: 'x', input: 'x', expected: 'x', skip: 'later', tags: ['t'] }],
      },
      task: async (input: string) => input,
      scorers: [exact],
    });

    await runWith(reporter, skipped);

    const metrics = latestMetrics(onlyRun(server));
    expect(metrics['cases.skip']).toBe(1);
    expect(Object.keys(metrics).filter((key) => key.includes('pass_rate'))).toEqual([]);
  });

  it('use a tag in a key that MLflow accepts, and count the tags that share a key once', async () => {
    const { server, reporter } = setup();
    const odd = passing('odd', [
      { id: 'x', tags: ['a+', 'c++/edge case'] },
      { id: 'y', tags: ['a*'], fails: true },
      { id: 'z', tags: ['a+', 'a*', '(draft)', 'naïve'] },
    ]);

    const { result } = await runWith(reporter, odd);

    // The fake refuses a key that the real server refuses, so a bad key would be a reporter error.
    expect(result.reporterErrors).toEqual([]);
    const metrics = latestMetrics(onlyRun(server));
    // `a+` and `a*` both become `a_`: x, y and z are in the group, z once.
    expect(metrics['tag.a_.cases.pass_rate']).toBeCloseTo(2 / 3, 10);
    expect(metrics['tag.c___edge case.cases.pass_rate']).toBe(1);
    expect(metrics['tag._draft_.cases.pass_rate']).toBe(1);
    expect(metrics['tag.na_ve.cases.pass_rate']).toBe(1);
  });
});

describe('the labels', () => {
  it('become tags under keys that MLflow accepts', async () => {
    const { server, reporter } = setup();
    const { result } = await runWith(reporter, capitals(), {
      labels: { 'git commit': 'abc', 'ci/job': '7', 'a:b': 'x', naïve: 'y', 日本語: 'z' },
    });

    expect(result.reporterErrors).toEqual([]);
    const { tags } = runSummary(onlyRun(server));
    expect(tags).toMatchObject({
      'trialkit.label.git commit': 'abc',
      'trialkit.label.ci_job_hdb70b9458b375c161d1ca4e55c0d0a66ef5eb697395f6623f7b3262d2b3eb679':
        '7',
      'trialkit.label.a_b_h8cc857235146d02d55ac3ff3445acdb9b205e03846a9490826933a1a6e1f433e': 'x',
      'trialkit.label.na_ve_hec69c2a3cbd79ae0cdde0423441b146fcf07e2bf96bbd5be8a1d8ec1d65a6faf': 'y',
      'trialkit.label.____hd2b94e6e664483bbf04d80902abc235527ab68cecf488e8abe22112a6dd62bd4': 'z',
    });
  });

  it('are all on the run when there are more than one call takes', async () => {
    const { server, reporter } = setup();
    const labels = Object.fromEntries(Array.from({ length: 120 }, (_, i) => [`l${i}`, `v${i}`]));

    const { result } = await runWith(reporter, capitals(), { labels });

    // The fake refuses a call with more than 100 tags, so this also proves that none went out.
    expect(result.reporterErrors).toEqual([]);
    const run = onlyRun(server);
    expect([...run.tags.keys()].filter((key) => key.startsWith('trialkit.label.'))).toHaveLength(
      120,
    );
    expect(run.tags.get('trialkit.label.l119')).toBe('v119');
    const { tags } = bodyOf(callsTo(server, 'POST', CREATE)[0]);
    expect(tags).toHaveLength(100);
  });
});

describe('the assessments', () => {
  it('go to the traced trials only, one for each score, and one for each trial in error', async () => {
    const { server, reporter } = setup();
    await runWith(reporter);

    const traces = server.assessments.map(({ traceId }) => traceId).sort();
    // france, japan and brazil: 2 trials x 2 scorers. peru: 1 trial in error. rome has no trace.
    expect(traces).toEqual(
      [
        ...['france', 'japan', 'brazil'].flatMap((id) =>
          [1, 2].flatMap((trial) => Array(2).fill(`tr-${id}-${trial}`)),
        ),
        'tr-peru-1',
      ].sort(),
    );
  });

  it('use the score value and the reason, the scorer as the source, and the case as metadata', async () => {
    const { server, reporter } = setup();
    const { events } = await runWith(reporter);
    const runId = eventOf(events, 'RunStarted').runId;
    const trial = events.find(
      (event) => event.type === 'TrialCompleted' && event.caseId === 'japan' && event.trial === 1,
    );
    if (trial?.type !== 'TrialCompleted') throw new Error('no trial of japan');

    const found = server.assessments.find(
      ({ traceId, assessment: { assessment_name } }) =>
        traceId === 'tr-japan-1' && assessment_name === 'exact',
    );

    expect(found?.assessment).toEqual({
      assessment_name: 'exact',
      trace_id: 'tr-japan-1',
      create_time: trial.time,
      last_update_time: trial.time,
      source: { source_type: 'CODE', source_id: 'exact@1' },
      feedback: { value: 0 },
      rationale: 'expected Tokyo, got wrong',
      metadata: {
        'mlflow.assessment.sourceRunId': 'run-1',
        'trialkit.run_id': runId,
        'trialkit.case_id': 'japan',
        'trialkit.trial': '1',
        'trialkit.pass': 'false',
      },
    });
  });

  it('have no rationale when the score has no reason', async () => {
    const { server, reporter } = setup();
    await runWith(reporter);

    const found = server.assessments.find(
      ({ traceId, assessment: { assessment_name } }) =>
        traceId === 'tr-france-1' && assessment_name === 'exact',
    );
    expect(found?.assessment).toMatchObject({ feedback: { value: 1 } });
    expect(found?.assessment).not.toHaveProperty('rationale');
  });

  it('have the source type CODE for a scorer, and LLM_JUDGE for a judge', async () => {
    const { server, reporter } = setup();
    await runWith(reporter);

    const sourceOf = (name: string) =>
      server.assessments
        .filter(({ assessment: { assessment_name } }) => assessment_name === name)
        .map(({ assessment: { source } }) => source);
    expect(new Set(sourceOf('exact').map((source) => JSON.stringify(source)))).toEqual(
      new Set([JSON.stringify({ source_type: 'CODE', source_id: 'exact@1' })]),
    );
    expect(new Set(sourceOf('politeness').map((source) => JSON.stringify(source)))).toEqual(
      new Set([JSON.stringify({ source_type: 'LLM_JUDGE', source_id: 'politeness@rubric@1' })]),
    );
    const judged = server.assessments.find(
      ({ assessment: { assessment_name } }) => assessment_name === 'politeness',
    );
    expect(judged?.assessment).toMatchObject({ rationale: 'polite', feedback: { value: 1 } });
  });

  it('hold the error of a trial in error, and no value', async () => {
    const { server, reporter } = setup();
    const { events } = await runWith(reporter);
    const runId = eventOf(events, 'RunStarted').runId;

    const errors = server.assessments.filter(({ traceId }) => traceId === 'tr-peru-1');

    expect(errors).toHaveLength(1);
    expect(errors[0]?.assessment).toMatchObject({
      assessment_name: 'trialkit_error',
      source: {
        source_type: 'CODE',
        source_id: `@trialkit/core@${eventOf(events, 'RunStarted').library.version}`,
      },
      feedback: {
        value: null,
        error: {
          error_code: 'Error',
          error_message: 'upstream unavailable',
          stack_trace: expect.stringContaining('upstream unavailable'),
        },
      },
      metadata: {
        'mlflow.assessment.sourceRunId': 'run-1',
        'trialkit.run_id': runId,
        'trialkit.case_id': 'peru',
        'trialkit.trial': '1',
      },
    });
    const { metadata } = errors[0]?.assessment ?? {};
    expect(metadata).not.toHaveProperty('trialkit.pass');
  });

  it('keep the dot in the name of a scorer: MLflow has no rule against it', async () => {
    const { server, reporter } = setup();
    const dotted = defineEval({
      name: 'dotted',
      dataset: { id: 'd', cases: [{ id: 'a', input: 'right', expected: 'right' }] },
      task: async (input: string, ctx) => {
        ctx.traceId = 'tr-dotted';
        return input;
      },
      scorers: [{ ...exact, name: 'exact.v2' }],
    });

    const { result } = await runWith(reporter, dotted);

    expect(result.reporterErrors).toEqual([]);
    expect(server.assessments[0]?.assessment).toMatchObject({
      assessment_name: 'exact.v2',
      source: { source_id: 'exact.v2@1' },
    });
  });

  it('are sent after the run is finished, so that the run does not wait for a trace', async () => {
    const { server, reporter } = setup();
    await runWith(reporter);

    const sequence = server.calls.map((call) =>
      call.path.includes('/assessments') ? 'assessment' : call.path.split('/').slice(-2).join('/'),
    );
    expect(sequence).toEqual([
      'runs/create',
      'runs/log-batch',
      'runs/log-batch',
      'runs/update',
      ...Array(13).fill('assessment'),
    ]);
  });

  it('go on after one that fails, and report all of them in one error at the end', async () => {
    const server = fakeMlflow({
      experiments: [{ id: '7', name: 'evals' }],
      traces: ['tr-france-1'],
    });
    const reporter = mlflowReporter({ host, experimentId: '7', fetch: server.fetch });

    const { result } = await runWith(reporter);

    const run = onlyRun(server);
    expect(run.status).toBe('FINISHED');
    expect(latestMetrics(run)['cases.pass']).toBe(3);
    // The server refused 11 of the 13 assessments. Each one was sent, and one error says so.
    expect(callsTo(server, 'POST', '/api/3.0/mlflow/traces/tr-peru-1/assessments')).toHaveLength(1);
    expect(server.calls.filter((call) => call.path.includes('/assessments'))).toHaveLength(13);
    expect(server.assessments.map(({ traceId }) => traceId)).toEqual([
      'tr-france-1',
      'tr-france-1',
    ]);
    expect(result.reporterErrors).toHaveLength(1);
    expect(result.reporterErrors[0]?.message).toContain('11 of 13 assessments were not sent');
    expect(result.reporterErrors[0]?.message).toContain(
      'POST /api/3.0/mlflow/traces/tr-france-2/assessments returned 404',
    );
  });

  it.each([false, true])(
    'send every assessment when local reply parsing crosses the deadline (HTTP error=%s)',
    async (bad) => {
      const { server } = setup();
      let sent = 0;
      let elapsed = 0;
      const text = bad ? '{"error_code":"MISSING_TRACE"}' : '{"assessment_id":"timely"}';
      const clock = vi.spyOn(performance, 'now').mockImplementation(() => elapsed);
      const parse = JSON.parse;
      const decoder = vi.spyOn(JSON, 'parse').mockImplementation((value, reviver) => {
        if (value === text) elapsed = 101;
        return parse(value, reviver);
      });
      try {
        const reporter = mlflowReporter({
          host,
          experimentId: '7',
          requestTimeoutMs: 100,
          fetch: async (url, init) => {
            if (!url.endsWith('/assessments')) return server.fetch(url, init);
            return ++sent === 1
              ? { ok: !bad, status: bad ? 404 : 200, text: async () => text }
              : Response.json({});
          },
        });
        const { result } = await runWith(reporter);
        expect(elapsed).toBe(101);
        expect(result.reporterErrors.map(({ message }) => message)).toEqual(
          bad ? [expect.stringContaining('1 of 13 assessments were not sent')] : [],
        );
        if (bad) expect(result.reporterErrors[0]?.message).toContain('returned 404');
        expect(sent).toBe(13);
      } finally {
        decoder.mockRestore();
        clock.mockRestore();
      }
    },
  );

  it('stop when the server does not answer, because every other request would wait as long', async () => {
    const server = fakeMlflow({ experiments: [{ id: '7', name: 'evals' }] });
    let attempts = 0;
    const reporter = mlflowReporter({
      host,
      experimentId: '7',
      fetch: (url, init) => {
        if (!url.includes('/assessments')) return server.fetch(url, init);
        attempts++;
        return Promise.reject(new TypeError('fetch failed'));
      },
    });

    const { result } = await runWith(reporter);

    expect(attempts).toBe(1);
    expect(onlyRun(server).status).toBe('FINISHED');
    expect(result.reporterErrors).toHaveLength(1);
    expect(result.reporterErrors[0]?.message).toContain('13 of 13 assessments were not sent');
    expect(result.reporterErrors[0]?.message).toContain('fetch failed');
  });

  it('send no assessment when no trial has a trace', async () => {
    const { server, reporter } = setup();
    await runWith(reporter, passing('untraced', [{ id: 'a' }, { id: 'b' }]));

    expect(server.assessments).toEqual([]);
    expect(server.calls.some((call) => call.path.includes('/assessments'))).toBe(false);
  });
});
