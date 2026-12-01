import { defineEval } from '@trialkit/core';
import { describe, expect, it } from 'vitest';
import { type Entry, LIMITS, type Metric } from '../src/client.js';
import { mlflowReporter } from '../src/index.js';
import { fakeMlflow, latestMetrics } from './fake-mlflow.js';
import {
  batchParts,
  bodyOf,
  callsTo,
  exact,
  LOG,
  onlyRun,
  politeness,
  runWith,
} from './helpers.js';

const metric = (i: number): Metric => ({ key: `m${i}`, value: i, timestamp: 1, step: 0 });
const entry = (kind: string, i: number): Entry => ({ key: `${kind}${i}`, value: String(i) });
const many = <T>(count: number, make: (i: number) => T): T[] =>
  Array.from({ length: count }, (_, i) => make(i));

describe('batches', () => {
  it('has no call for nothing to log', () => {
    expect(batchParts({}, 'run-id')).toEqual([]);
  });

  it('keeps what fits in one call', () => {
    const metrics = many(800, metric);
    const params = many(100, (i) => entry('p', i));
    const tags = many(100, (i) => entry('t', i));

    expect(batchParts({ metrics, params, tags }, 'run-id')).toEqual([{ metrics, params, tags }]);
  });

  it('leaves out the empty kinds', () => {
    expect(batchParts({ tags: [entry('t', 0)] }, 'run-id')).toEqual([{ tags: [entry('t', 0)] }]);
  });

  it('splits 1001 metrics after 1000', () => {
    const parts = batchParts({ metrics: many(1001, metric) }, 'run-id');

    expect(parts.map((part) => part.metrics?.length)).toEqual([1000, 1]);
  });

  it('counts params and tags in the total of 1000 entries', () => {
    const parts = batchParts(
      {
        metrics: many(801, metric),
        params: many(100, (i) => entry('p', i)),
        tags: many(100, (i) => entry('t', i)),
      },
      'run-id',
    );

    expect(parts.map((part) => part.metrics?.length)).toEqual([800, 1]);
    expect(parts.map((part) => part.params?.length)).toEqual([100, undefined]);
  });

  it('splits more than the limits into calls that each stay inside them, and keeps the order', () => {
    const metrics = many(2500, metric);
    const params = many(250, (i) => entry('p', i));
    const tags = many(250, (i) => entry('t', i));

    const parts = batchParts({ metrics, params, tags }, 'run-id');

    expect(parts).toHaveLength(3);
    for (const { metrics: m = [], params: p = [], tags: t = [] } of parts) {
      expect(m.length).toBeLessThanOrEqual(LIMITS.metrics);
      expect(p.length).toBeLessThanOrEqual(LIMITS.params);
      expect(t.length).toBeLessThanOrEqual(LIMITS.tags);
      expect(m.length + p.length + t.length).toBeLessThanOrEqual(LIMITS.total);
    }
    expect(parts.flatMap((part) => part.metrics ?? [])).toEqual(metrics);
    expect(parts.flatMap((part) => part.params ?? [])).toEqual(params);
    expect(parts.flatMap((part) => part.tags ?? [])).toEqual(tags);
  });

  it('does not change what it was given', () => {
    const metrics = many(1500, metric);
    batchParts({ metrics }, 'run-id');
    expect(metrics).toHaveLength(1500);
  });
});

describe('a run with more to log than one call takes', () => {
  it('logs 1200 metrics for 200 tags in more than one call, and loses none', async () => {
    const server = fakeMlflow({ experiments: [{ id: '7', name: 'evals' }] });
    const reporter = mlflowReporter({
      host: 'http://mlflow.test',
      experimentId: '7',
      fetch: server.fetch,
    });
    const wide = defineEval({
      name: 'wide',
      dataset: {
        id: 'wide-v1',
        cases: many(200, (i) => ({ id: `c${i}`, input: 'x', expected: 'x', tags: [`t${i}`] })),
      },
      task: async (input: string) => input,
      scorers: [exact],
    });

    // The fake refuses a call that is over a limit of the real server.
    const { result } = await runWith(reporter, wide);

    expect(result.reporterErrors).toEqual([]);
    const run = onlyRun(server);
    // 12 counts and tokens, 6 overall rate metrics, and 6 for each of the 200 tags.
    expect(Object.keys(latestMetrics(run))).toHaveLength(12 + 6 + 6 * 200);
    expect(run.metrics).toHaveLength(12 + 6 + 6 * 200);
    const withMetrics = callsTo(server, 'POST', LOG).filter((call) => 'metrics' in bodyOf(call));
    expect(withMetrics.length).toBeGreaterThan(1);
    expect(run.status).toBe('FINISHED');
    expect(run.tags.get('trialkit.ok')).toBe('true');
  });

  it('logs 120 judge params in more than one call', async () => {
    const server = fakeMlflow({ experiments: [{ id: '7', name: 'evals' }] });
    const reporter = mlflowReporter({
      host: 'http://mlflow.test',
      experimentId: '7',
      fetch: server.fetch,
    });
    const judged = defineEval({
      name: 'judged',
      dataset: { id: 'j', cases: [{ id: 'a', input: 'x', expected: 'x' }] },
      task: async (input: string) => input,
      scorers: many(40, (i) => ({ ...politeness, name: `judge-${i}` })),
    });

    const { result } = await runWith(reporter, judged);

    expect(result.reporterErrors).toEqual([]);
    const run = onlyRun(server);
    // 7 params of the run, and 3 for each of the 40 judges.
    expect(run.params.size).toBe(7 + 120);
    expect(run.params.get('judge.judge-39.promptHash')).toBe('sha256:abc');
    expect(run.status).toBe('FINISHED');
  });
});
