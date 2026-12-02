import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createTestSuite } from '../src/adapter.js';
import { jsonlSink, runEval, type ScoreValue, type TrialkitEvent } from '../src/index.js';
import { readRuns } from '../src/node/index.js';
import { isolatedTests } from './adapter-support.js';
import { readSpec } from './helpers.js';

it('snapshots scorer and check data before a delayed reporter writes it', async () => {
  const fixture = readSpec<{ trialData: unknown[]; checkData: unknown }>(
    'fixtures/score-snapshot.json',
  );
  const data: Record<string, unknown> = {};
  const checkData: Record<string, unknown> = { phase: 'checked' };
  const gate = Promise.withResolvers<void>();
  const lines: string[] = [];
  const sink = jsonlSink({
    write: (line) => {
      lines.push(line);
    },
  });
  const result = await runEval(
    {
      name: 'snapshot',
      dataset: { cases: [{ id: 'a', input: 'a' }] },
      task: () => 'ok',
      trials: 2,
      earlyStop: false,
      scorers: [
        {
          name: 'pass',
          version: '1',
          score: ({ ctx }) => {
            data['trial'] = ctx.trial;
            return { value: 1, pass: true, data };
          },
        },
      ],
      checks: [
        { name: 'data', evaluate: () => ({ value: 1, pass: true, data: checkData }) },
        {
          name: 'mutate',
          evaluate: () => {
            data['self'] = data;
            checkData['self'] = checkData;
            gate.resolve();
            return { value: 1, pass: true };
          },
        },
      ],
    },
    {
      reporters: [
        {
          onEvent: async (event) => {
            if (event.type === 'RunStarted') await gate.promise;
            await sink.onEvent(event);
          },
        },
      ],
    },
  );
  expect(result.reporterErrors).toEqual([]);
  expect(result.summary.ok).toBe(true);
  expect(result.cases[0]?.trials.map((trial) => trial.scores[0]?.data)).toEqual(fixture.trialData);
  expect(result.checks[0]?.data).toEqual(fixture.checkData);
  const dir = await mkdtemp(join(tmpdir(), 'trialkit-score-'));
  try {
    const file = join(dir, 'run.jsonl');
    await writeFile(file, lines.join(''));
    const read = [];
    for await (const item of readRuns([file])) read.push(item);
    expect(read[0]?.problems).toEqual([]);
    expect(read[0]?.runs[0]?.complete).toBe(true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it.each(
  (['definition', 'body', 'check'] as const).flatMap((form) =>
    (['plain', 'toJSON'] as const).map((kind) => ({ form, kind })),
  ),
)('preserves $kind score data key order in $form reporters and JSONL', async ({ form, kind }) => {
  const fixture = readSpec<{ data: unknown; json: string }>('fixtures/score-key-order.json');
  let serializations = 0;
  const data =
    kind === 'plain'
      ? fixture.data
      : {
          toJSON() {
            serializations++;
            return fixture.data;
          },
        };
  const seen: unknown[] = [];
  const lines: string[] = [];
  const sink = jsonlSink({
    write: (line) => {
      lines.push(line);
    },
  });
  const reporter = {
    onEvent(event: TrialkitEvent) {
      if (event.type === 'TrialCompleted') {
        const score = event.scores.find((candidate) => candidate.name === 'order');
        if (score !== undefined) seen.push(score.data);
      } else if (event.type === 'CheckCompleted') seen.push(event.data);
      return sink.onEvent(event);
    },
  };
  const ordered = {
    name: 'order',
    version: '1',
    score: () => ({ value: 1, pass: true, data }),
  };
  if (form === 'body') {
    const suite = createTestSuite('order', { task: () => 'ok', reporters: [reporter] }, (test) => {
      test('a', async ({ score }) => {
        await score(ordered, 'ok');
      });
    });
    await isolatedTests(suite)[0]?.run();
    await suite.close();
  } else {
    await runEval(
      {
        name: 'order',
        dataset: { cases: [{ id: 'a', input: 'a' }] },
        task: () => 'ok',
        scorers:
          form === 'definition'
            ? [ordered]
            : [{ name: 'pass', version: '1', score: () => ({ value: 1, pass: true }) }],
        checks: form === 'check' ? [{ name: 'order', evaluate: () => ordered.score() }] : [],
      },
      { reporters: [reporter] },
    );
  }
  expect(seen.map((value) => JSON.stringify(value))).toEqual([fixture.json]);
  expect(seen[0]).not.toBe(fixture.data);
  expect(lines.join('')).toContain(`"data":${fixture.json}`);
  expect(serializations).toBe(kind === 'toJSON' ? 1 : 0);
});

it('keeps canonical first-problem validation for ordered score snapshots', async () => {
  const result = await runEval({
    name: 'invalid-order',
    dataset: { cases: [{ id: 'a', input: 'a' }] },
    task: () => 'ok',
    scorers: [
      {
        name: 'invalid',
        version: '1',
        score: () => ({ value: 1, pass: true, data: { z: NaN, a: Infinity } }),
      },
    ],
  });
  expect(result.cases[0]?.trials[0]).toMatchObject({ outcome: 'error', errorClass: 'misuse' });
  expect(result.cases[0]?.trials[0]?.error?.message).toContain('Infinity is not valid JSON');
});

it.each(
  (['definition', 'body', 'check'] as const).flatMap((form) =>
    (['getter', 'toJSON', 'throw'] as const).map((kind) => ({ form, kind })),
  ),
)(
  'classifies $kind $form results without counting validation errors as quality',
  async ({ form, kind }) => {
    const evaluate = (): ScoreValue => {
      if (kind === 'throw') throw new TypeError('evaluation failed');
      if (kind === 'getter')
        return Object.defineProperty({ value: 1, pass: true }, 'data', {
          get() {
            throw new TypeError('cannot read score data');
          },
        });
      return {
        value: 1,
        pass: true,
        data: {
          toJSON() {
            throw new TypeError('cannot serialize score data');
          },
        },
      };
    };
    const bad = { name: 'broken', version: '1', score: evaluate };
    const events: TrialkitEvent[] = [];
    const reporters = [
      {
        onEvent: (event: TrialkitEvent) => {
          events.push(event);
        },
      },
    ];
    const outcome = kind === 'throw' ? 'fail' : 'error';
    if (form === 'body') {
      const suite = createTestSuite('validation', { task: () => 'ok', reporters }, (test) => {
        test('a', async ({ score }) => {
          await score(bad, 'ok');
        });
      });
      expect((await isolatedTests(suite)[0]?.run())?.status).toBe('fail');
      await suite.close();
      const completed = events.find((event) => event.type === 'TrialCompleted');
      expect(completed).toMatchObject({
        outcome,
        ...(kind !== 'throw' && { errorClass: 'misuse' }),
      });
    } else {
      const result = await runEval(
        {
          name: 'validation',
          dataset: { cases: [{ id: 'a', input: 'a' }] },
          task: () => 'ok',
          scorers:
            form === 'definition'
              ? [bad]
              : [{ name: 'pass', version: '1', score: () => ({ value: 1, pass: true }) }],
          checks: form === 'check' ? [{ name: 'broken', evaluate }] : [],
        },
        { reporters },
      );
      const completed = form === 'check' ? result.checks[0] : result.cases[0]?.trials[0];
      expect(completed).toMatchObject({
        outcome,
        ...(kind !== 'throw' && { errorClass: 'misuse' }),
      });
      if (kind !== 'throw') expect(result.cases[0]?.failures).toBe(0);
    }
  },
);
