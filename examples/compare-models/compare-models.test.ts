// `pnpm test` replays the cassettes: no network, no key, no fee. It does not gate on the answers of
// the models, because a case that a model gets wrong is a result of the comparison. It checks that
// the replay gives every case a verdict, and that it gives the outcomes of the latest recorded run.
// A cassette that no longer fits the prompt, the tickets, the questions or the checks fails here.
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { runInNewContext } from 'node:vm';
import {
  defineEval,
  type EvalmanyEvent,
  infrastructureError,
  runEval,
  type TrialCompleted,
} from '@evalmany/core';
import { readRuns } from '@evalmany/core/node';
import { replayFetch } from '@evalmany/replay';
import { exact } from '@evalmany/scorers';
import OpenAI from 'openai';
import { expect, it, vi } from 'vitest';
import {
  compareModels,
  historyDir,
  SETS,
  type SetName,
  withoutStacks,
  withoutVerdict,
} from './compare-models.ts';
import { clientFor } from './openrouter.ts';
import { routingEval } from './routing.eval.ts';

it.each(['', 'test-key'])('refuses a live or record client offline with key %j', (apiKey) => {
  vi.stubEnv('EVALMANY_OFFLINE', '1');
  vi.stubEnv('OPENROUTER_API_KEY', apiKey);
  try {
    expect(() => clientFor('live', 'unused.json', 'classify')).toThrow('EVALMANY_OFFLINE');
    expect(() => clientFor('record', 'unused.json', 'classify')).toThrow('EVALMANY_OFFLINE');
  } finally {
    vi.unstubAllEnvs();
  }
});

const CASE_OUTCOMES = { pass: true, fail: true, error: true, skip: true, xfail: true, xpass: true };
const CHECK_OUTCOMES = { pass: true, fail: true, error: true, skip: true };

/** The outcome and the trial counts of each case, and the outcome of each set check, of a run. */
function verdicts(
  cases: { caseId: string; outcome: string; passes: number; failures: number }[],
  checks: { name: string; outcome: string }[],
) {
  return {
    cases: Object.fromEntries(
      cases.map(({ caseId, outcome, passes, failures }) => [caseId, { outcome, passes, failures }]),
    ),
    checks: Object.fromEntries(checks.map(({ name, outcome }) => [name, outcome])),
  };
}

/** The verdicts of the latest recorded run of a model in a set. */
async function recordedVerdicts(set: SetName, model: string) {
  const runs = [];
  for await (const { file, runs: fileRuns, problems } of readRuns([historyDir(set, model)])) {
    expect(problems, file).toEqual([]);
    for (const run of fileRuns) {
      const rawTime = run.events[0]['time'];
      const time = typeof rawTime === 'string' ? Date.parse(rawTime) : Number.NaN;
      if (!Number.isFinite(time)) throw new Error(`${file}: invalid RunStarted time`);
      runs.push({ run, time });
    }
  }
  runs.sort((a, b) => a.time - b.time);
  const latest = runs.at(-1)?.run;
  expect(latest?.complete, `the latest run of ${model} is complete`).toBe(true);
  const cases: Parameters<typeof verdicts>[0] = [];
  const checks: Parameters<typeof verdicts>[1] = [];
  for (const event of latest?.events ?? []) {
    if (event.type === 'CaseCompleted') cases.push(recordedCase(event));
    else if (event.type === 'CheckCompleted') checks.push(recordedCheck(event));
  }
  return verdicts(cases, checks);
}

function recordedCase({
  caseId,
  outcome,
  passes,
  failures,
  runId,
}: Record<string, unknown>): Parameters<typeof verdicts>[0][number] {
  if (
    typeof caseId !== 'string' ||
    caseId === '' ||
    typeof outcome !== 'string' ||
    !Object.hasOwn(CASE_OUTCOMES, outcome) ||
    !count(passes) ||
    !count(failures)
  )
    throw new Error(`invalid CaseCompleted in ${runId}`);
  return { caseId, outcome, passes, failures };
}

function count(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function recordedCheck({
  name,
  outcome,
  runId,
}: Record<string, unknown>): Parameters<typeof verdicts>[1][number] {
  if (
    typeof name !== 'string' ||
    name === '' ||
    typeof outcome !== 'string' ||
    !Object.hasOwn(CHECK_OUTCOMES, outcome)
  )
    throw new Error(`invalid CheckCompleted in ${runId}`);
  return { name, outcome };
}

it.each(Object.keys(SETS) as SetName[])(
  'replays the latest recorded run of each model in %s',
  async (set) => {
    const labels = new Map<string, Record<string, string>>();
    const results = await compareModels(set, 'replay', (model) => [
      {
        onEvent(event) {
          if (event.type === 'RunStarted') labels.set(model, event.labels);
        },
      },
    ]);
    expect(Object.keys(results)).toEqual(SETS[set].models);
    for (const [model, result] of Object.entries(results)) {
      expect(labels.get(model)).toEqual({
        model: `replay:${model}`,
        env: process.env['CI'] ? 'ci' : 'local',
      });
      expect(withoutVerdict(result), `the cases of ${model} without a verdict`).toEqual([]);
      expect(
        verdicts(result.cases, result.checks),
        `the replay of ${model} against its latest recorded run`,
      ).toEqual(await recordedVerdicts(set, model));
    }
  },
);

it('records the served model and the price of every trial of the routing set', async () => {
  const results = await compareModels('routing', 'replay');
  for (const [model, result] of Object.entries(results)) {
    for (const { caseId, trials } of result.cases) {
      for (const { trial, metrics, attachments } of trials) {
        const where = `${model}, ${caseId}, trial ${trial}`;
        const { costUsd } = metrics ?? {};
        expect(costUsd, `the price of ${where}`).toBeTypeOf('number');
        expect(
          attachments.find(({ name }) => name === 'servedModel')?.value,
          `the served model of ${where}`,
        ).toBeTypeOf('string');
      }
    }
  }
});

it('ends a trial in error, not fail, when the reply has no price, so the script fails', async () => {
  // The provider left out `usage.cost`: the answer is right, but the measurement is not complete.
  const fetch: typeof globalThis.fetch = async () =>
    Response.json({
      id: 'r',
      object: 'chat.completion',
      created: 0,
      model: 'some/model',
      choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'x' } }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    });
  const client = new OpenAI({
    apiKey: 'fake',
    baseURL: 'http://fake.invalid/v1',
    fetch,
    maxRetries: 0,
  });
  const result = await runEval(routingEval(client, 'some/model'));
  expect(new Set(result.cases.map(({ outcome }) => outcome))).toEqual(new Set(['error']));
  expect(withoutVerdict(result)).toHaveLength(result.cases.length);
  expect(result.cases[0]?.reason).toMatch(/^InfrastructureError: The reply has no usage\.cost/);
});

const erroredTrial: TrialCompleted = {
  schemaVersion: 1,
  runId: 'run',
  time: '2026-01-01T00:00:00.000Z',
  type: 'TrialCompleted',
  caseId: 'case',
  trial: 1,
  outcome: 'error',
  scores: [],
  durationMs: 1,
  error: {
    name: 'TypeError',
    message: 'fetch failed',
    stack:
      'TypeError: fetch failed\n    at file:///C:/Users/ada/app/node_modules/openai/index.js:1:1',
    cause: {
      name: 'Error',
      message: 'read ECONNRESET',
      stack: 'Error: read ECONNRESET\n    at /home/ada/app/net.js:2:2',
      cause: {
        name: 'Error',
        message: 'socket hang up',
        stack: 'Error: socket hang up\n    at /Users/ada/x.js:3:3',
      },
    },
  },
};

it('writes no stack to a history, not even the stack of a cause', async () => {
  const written: EvalmanyEvent[] = [];
  const { signal } = new AbortController();
  await withoutStacks({
    onEvent: (event, given) => {
      expect(given).toBe(signal);
      written.push(event);
    },
  }).onEvent(erroredTrial, signal);
  expect(written).toStrictEqual([
    {
      ...erroredTrial,
      error: {
        name: 'TypeError',
        message: 'fetch failed',
        cause: {
          name: 'Error',
          message: 'read ECONNRESET',
          cause: { name: 'Error', message: 'socket hang up' },
        },
      },
    },
  ]);
});

it('passes an event without an error on as it is, and closes the reporter that it wraps', async () => {
  const written: EvalmanyEvent[] = [];
  let closed = 0;
  const reporter = withoutStacks({
    onEvent: (event) => void written.push(event),
    close: () => void closed++,
  });
  const started: EvalmanyEvent = {
    schemaVersion: 1,
    runId: 'run',
    time: '2026-01-01T00:00:00.000Z',
    type: 'TrialStarted',
    caseId: 'case',
    trial: 1,
  };
  const { error: _error, ...withoutError } = erroredTrial;
  const passed: TrialCompleted = { ...withoutError, outcome: 'pass' };
  await reporter.onEvent(started);
  await reporter.onEvent(passed);
  await reporter.close?.();
  expect(written).toStrictEqual([started, passed]);
  expect(closed).toBe(1);
});

it('executes the guide expected-only replay case edit without rerecording', async () => {
  const guide = readFileSync(new URL('../../docs/guide.md', import.meta.url), 'utf8');
  const section = guide.split('## Record and replay model replies')[1] ?? '';
  const code = /```ts\n(\/\/ Expected-only case edits[\s\S]*?)```/.exec(section)?.[1];
  if (code === undefined) throw new Error('missing expected-only replay example');
  const source = stripTypeScriptTypes(code.replace(/^import .*;\r?\n/gm, ''));
  await runInNewContext(`(async () => { ${source} })()`, {
    defineEval,
    runEval,
    infrastructureError,
    replayFetch,
    exact,
    expect,
  });
});
