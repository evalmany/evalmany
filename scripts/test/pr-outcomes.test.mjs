import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import {
  generateOutcomes,
  histories,
  outcomesDir,
  withoutStacks,
} from '../../examples/history/outcomes/generate.mjs';
import { compareRuns, readHistory } from '../../packages/cli/src/index.js';
import { scratchFolders } from './helpers.mjs';

const signals = vi.hoisted(() => new Map());
vi.mock('@evalmany/core/node', async (original) => {
  const real = await original();
  return {
    ...real,
    jsonlFile(options) {
      const reporter = real.jsonlFile(options);
      return {
        ...reporter,
        onEvent(event, signal) {
          if (event.type === 'RunStarted') signals.set(event.runId, signal);
          else expect(signal).toBe(signals.get(event.runId));
          return reporter.onEvent(event, signal);
        },
      };
    },
  };
});

const scratch = scratchFolders();
const json = (file) => JSON.parse(readFileSync(file, 'utf8'));

it('rebuilds the committed cassette and histories offline, with distinct fail and error outcomes', async () => {
  const root = scratch('evalmany-pr-outcomes-');
  const results = await generateOutcomes(root);
  expect([...signals.keys()]).toEqual(histories.map((outcome) => `pr-outcomes-${outcome}`));
  expect([...signals.values()].every((signal) => signal instanceof AbortSignal)).toBe(true);
  expect(results.base.summary.ok).toBe(true);
  expect(results.regression.summary.cases).toMatchObject({ pass: 2, fail: 1, error: 0 });
  expect(results['provider-outage'].summary.cases).toMatchObject({ pass: 2, fail: 0, error: 1 });
  expect(results['replay-miss'].summary.cases).toMatchObject({ pass: 2, fail: 0, error: 1 });

  const login = (result) => result.cases.find(({ caseId }) => caseId === 'login');
  expect(login(results['provider-outage']).trials[0].error.message).toContain('HTTP 503');
  expect(login(results['provider-outage']).trials[0].errorClass).toBe('infrastructure');
  expect(login(results['replay-miss']).trials[0].error.message).toContain('No recording matches');
  expect(login(results['replay-miss']).trials[0].errorClass).toBe('infrastructure');
  for (const name of histories) {
    expect(results[name].datasetHash).toBe(results.base.datasetHash);
    expect(results[name].cases.map(({ caseId, inputHash }) => ({ caseId, inputHash }))).toEqual(
      results.base.cases.map(({ caseId, inputHash }) => ({ caseId, inputHash })),
    );
  }
  const stale = 'The committed outcomes are stale: run pnpm generate:outcomes';
  expect(json(join(root, 'cassette.json')), stale).toEqual(
    json(join(outcomesDir, 'cassette.json')),
  );

  for (const name of histories) {
    const files = readdirSync(join(root, name));
    expect(files, stale).toEqual(readdirSync(join(outcomesDir, name)));
    for (const file of files) {
      const text = readFileSync(join(root, name, file), 'utf8');
      expect(text, stale).toBe(readFileSync(join(outcomesDir, name, file), 'utf8'));
      expect(text).not.toContain('"stack"');
    }
  }
});

it.each([
  [
    'regression',
    { compared: 3, inputChanged: 0, uncounted: 0 },
    ['refund'],
    [],
    ['quality-regression'],
    null,
  ],
  [
    'provider-outage',
    { compared: 2, inputChanged: 0, uncounted: 1 },
    [],
    ['login'],
    ['errors-infrastructure', 'coverage'],
    'HTTP 503',
  ],
  [
    'replay-miss',
    { compared: 2, inputChanged: 0, uncounted: 1 },
    [],
    ['login'],
    ['errors-infrastructure', 'coverage'],
    'No recording matches',
  ],
])(
  'gates %s for the documented reason',
  async (name, coverage, tagged, errored, categories, message) => {
    const base = await readHistory([join(outcomesDir, 'base')]);
    const head = await readHistory([join(outcomesDir, name)]);
    const comparison = compareRuns(base.runs, head.runs);
    expect(comparison.failed).toBe(true);
    expect(comparison.failureCategories).toEqual(categories);
    expect(comparison.coverage).toMatchObject({ baseline: 3, ...coverage });
    expect(comparison.evals).toHaveLength(1);
    expect(comparison.evals[0].failure.cases).toEqual(tagged);
    expect(comparison.evals[0].failure.errored).toEqual(errored);
    expect(comparison.evals[0].failureCategories).toEqual(categories);
    expect(comparison.evals[0].cases.inputChanged).toEqual([]);
    if (message) {
      expect(comparison.evals[0].errors).toEqual([
        {
          kind: 'case',
          name: 'login',
          errorClass: 'infrastructure',
          message: expect.stringContaining(message),
        },
      ]);
    } else {
      expect(comparison.evals[0].errors).toEqual([]);
    }
    expect(comparison.evals[0].rates.paired.cases).toBe(coverage.compared);
    expect(comparison.evals[0].rates.paired.baseTrials).toBe(coverage.compared * 3);
    expect(comparison.evals[0].rates.paired.headTrials).toBe(coverage.compared * 3);
  },
);

it('withoutStacks removes nested stacks without changing the original error or other events', async () => {
  const events = [];
  let closed = false;
  const { signal } = new AbortController();
  const reporter = withoutStacks({
    onEvent: (event, given) => {
      expect(given).toBe(signal);
      events.push(event);
    },
    close: () => {
      closed = true;
    },
  });
  const error = {
    name: 'Error',
    message: 'HTTP 503',
    stack: 'local path',
    cause: { name: 'Error', message: 'provider down', stack: 'nested local path' },
  };
  const trial = { type: 'TrialCompleted', error };
  const completed = { type: 'CaseCompleted', caseId: 'login', outcome: 'error' };
  await reporter.onEvent(trial, signal);
  await reporter.onEvent(completed, signal);
  await reporter.close();
  expect(events).toEqual([
    {
      type: 'TrialCompleted',
      error: {
        name: 'Error',
        message: 'HTTP 503',
        cause: { name: 'Error', message: 'provider down' },
      },
    },
    completed,
  ]);
  expect(error.stack).toBe('local path');
  expect(error.cause.stack).toBe('nested local path');
  expect(events[1]).toBe(completed);
  expect(closed).toBe(true);
});
