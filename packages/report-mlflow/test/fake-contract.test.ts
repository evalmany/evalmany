import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { mlflowReporter } from '../src/index.js';
import { type FakeMlflow, fakeMlflow } from './fake-mlflow.js';
import { host, runWith } from './helpers.js';

const fixture: {
  keyCharacter: string;
  keyLimit: number;
  paramCharacter: string;
  paramLimit: number;
  tagCharacter: string;
  tagLimit: number;
  assessmentTimes: { field: string; time: string; status: number }[];
} = JSON.parse(
  readFileSync(new URL('../../../spec/fixtures/mlflow-fake.json', import.meta.url), 'utf8'),
);
async function post(server: FakeMlflow, path: string, body: unknown) {
  return server.fetch(`${host}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: new AbortController().signal,
    redirect: 'manual',
  });
}

async function started(truncateLongValues = true): Promise<FakeMlflow> {
  const server = fakeMlflow({ experiments: [{ id: '7', name: 'evals' }], truncateLongValues });
  expect((await post(server, '/api/2.0/mlflow/runs/create', { experiment_id: '7' })).status).toBe(
    200,
  );
  return server;
}

describe('MLflow fake validation', () => {
  it('treats null repeated fields and optional assessment times as absent', async () => {
    const server = await started();
    expect(
      (await post(server, '/api/2.0/mlflow/runs/create', { experiment_id: '7', tags: null }))
        .status,
    ).toBe(200);
    expect(
      (
        await post(server, '/api/2.0/mlflow/runs/log-batch', {
          run_id: 'run-1',
          metrics: null,
          params: null,
          tags: null,
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await post(server, '/api/3.0/mlflow/traces/t/assessments', {
          assessment: {
            assessment_name: 'a',
            source: { source_type: 'CODE', source_id: 's' },
            feedback: { value: 1 },
            create_time: null,
            last_update_time: null,
            metadata: null,
            trace_id: null,
          },
        })
      ).status,
    ).toBe(200);
  });

  it.each(fixture.assessmentTimes)(
    'validates $field precision: $time',
    async ({ field, time, status }) => {
      const server = await started();
      const reply = await post(server, '/api/3.0/mlflow/traces/t/assessments', {
        assessment: {
          assessment_name: 'a',
          source: { source_type: 'CODE', source_id: 's' },
          feedback: { value: 1 },
          [field]: time,
        },
      });
      expect(reply.status).toBe(status);
    },
  );

  it('counts Unicode code points in keys', async () => {
    const server = await started();
    const log = (key: string) =>
      post(server, '/api/2.0/mlflow/runs/log-batch', {
        run_id: 'run-1',
        tags: [{ key, value: 'v' }],
      });
    expect((await log(fixture.keyCharacter.repeat(fixture.keyLimit))).status).toBe(200);
    expect((await log(fixture.keyCharacter.repeat(fixture.keyLimit + 1))).status).toBe(400);
  });

  it.each([true, false])('models long values with truncation %s', async (truncateLongValues) => {
    const server = await started(truncateLongValues);
    const response = await post(server, '/api/2.0/mlflow/runs/log-batch', {
      run_id: 'run-1',
      params: [{ key: 'p', value: fixture.paramCharacter.repeat(fixture.paramLimit + 1) }],
      tags: [{ key: 't', value: fixture.tagCharacter.repeat(fixture.tagLimit + 1) }],
    });
    expect(response.status).toBe(truncateLongValues ? 200 : 400);
    const run = server.runs[0];
    if (truncateLongValues) {
      expect(Array.from(run?.params.get('p') ?? '')).toHaveLength(fixture.paramLimit);
      expect(run?.tags.get('t')).toHaveLength(fixture.tagLimit);
    } else {
      expect(run?.params.size).toBe(0);
      expect(run?.tags.size).toBe(0);
    }
  });

  it.each([true, false])(
    'handles a long reporter label with truncation %s',
    async (truncateLongValues) => {
      const server = fakeMlflow({ experiments: [{ id: '7', name: 'evals' }], truncateLongValues });
      const reporter = mlflowReporter({ host, experimentId: '7', fetch: server.fetch });
      const value = fixture.tagCharacter.repeat(fixture.tagLimit + 1);
      const { result } = await runWith(reporter, undefined, { labels: { long: value } });
      if (truncateLongValues) {
        expect(result.reporterErrors).toEqual([]);
        expect(server.runs[0]?.tags.get('trialkit.label.long')).toHaveLength(fixture.tagLimit);
      } else {
        expect(result.reporterErrors).toHaveLength(1);
        expect(server.runs).toHaveLength(0);
      }
    },
  );
});
