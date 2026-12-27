import { expect, it } from 'vitest';
import { createTestSuite } from '../src/adapter.js';
import type { Attachment, CaseResult, EvalmanyEvent, Score } from '../src/index.js';
import { runEval, startRun } from '../src/run.js';
import { isolatedTests } from './adapter-support.js';
import { memoryReporter, readSpec } from './helpers.js';

interface Evidence {
  violations: number;
  items: { violations: number }[];
}
const fixture = readSpec<{
  scoreData: Evidence;
  attachment: Evidence;
  metric: number;
  attemptedValue: number;
  checkOutcome: string;
  ok: boolean;
  snapshot: { clean: number[]; violation: number[]; witness: number[] };
  scorerOutput: { output: string; expected: string; passes: boolean[] };
}>('fixtures/immutable-evidence.json');

function overwrite(row: CaseResult): void {
  const trial = row.trials[0];
  if (!trial) throw new Error('missing trial');
  const data = trial.scores[0]?.data as Evidence;
  const attachment = trial.attachments.find((item) => item.name === 'evidence');
  if (!attachment) throw new Error('missing attachment');
  const value = attachment.value as Evidence;
  const writes = [
    () => Reflect.set(data, 'violations', fixture.attemptedValue),
    () => Reflect.set(data.items[0] as object, 'violations', fixture.attemptedValue),
    () => data.items.push({ violations: fixture.attemptedValue }),
    () => Reflect.set(trial.scores[0] as object, 'pass', false),
    () => (trial.scores as Score[]).push(trial.scores[0] as Score),
    () => Reflect.set(value, 'violations', fixture.attemptedValue),
    () => Reflect.set(value.items[0] as object, 'violations', fixture.attemptedValue),
    () => Reflect.set(attachment, 'name', 'changed'),
    () => (trial.attachments as Attachment[]).push(attachment),
    () => Reflect.set(trial.metrics as object, 'violations', fixture.attemptedValue),
    () => Reflect.set(trial.usage as object, 'inputTokens', fixture.attemptedValue),
  ];
  for (const write of writes) {
    try {
      write();
    } catch (error) {
      if (!(error instanceof TypeError)) throw error;
    }
  }
}

it('keeps completed evidence immutable for later checks and queued reporters', async () => {
  const events: EvalmanyEvent[] = [];
  const queued: EvalmanyEvent[] = [];
  const gate = Promise.withResolvers<void>();
  const evalCase = { id: 'a', input: 'input' };
  const run = await startRun(
    {
      name: 'immutable evidence',
      dataset: { cases: [evalCase] },
      task: (input, ctx) => {
        ctx.attach('evidence', fixture.attachment);
        ctx.metric('violations', fixture.metric);
        ctx.addUsage({ inputTokens: 2 });
        return input;
      },
      scorers: [
        {
          name: 'evidence',
          version: '1',
          score: () => ({ value: 1, pass: true, data: fixture.scoreData }),
        },
      ],
      checks: [
        {
          name: 'attempt mutation',
          evaluate: (rows) => {
            overwrite(rows[0] as CaseResult);
            return { value: 1, pass: true };
          },
        },
        {
          name: 'no violations',
          evaluate: (rows) => ({
            value: 0,
            pass: (rows[0]?.trials[0]?.scores[0]?.data as Evidence | undefined)?.violations === 0,
          }),
        },
      ],
    },
    {
      reporters: [
        {
          onEvent: (event) => {
            events.push(event);
          },
        },
        {
          onEvent: async (event) => {
            await gate.promise;
            queued.push(event);
          },
        },
      ],
    },
  );
  const completed = await run.runCase(evalCase);
  overwrite(completed);
  const finishing = run.finish();
  gate.resolve();
  const result = await finishing;
  const trial = result.cases[0]?.trials[0];
  expect(trial?.scores[0]?.data).toEqual(fixture.scoreData);
  expect(trial?.scores).toHaveLength(1);
  expect(trial?.attachments.find((item) => item.name === 'evidence')?.value).toEqual(
    fixture.attachment,
  );
  expect(trial?.metrics).toEqual({ violations: fixture.metric });
  expect(trial?.usage?.inputTokens).toBe(2);
  expect(result.checks[1]?.outcome).toBe(fixture.checkOutcome);
  expect(result.summary.ok).toBe(fixture.ok);
  for (const delivered of [events, queued]) {
    const event = delivered.find((item) => item.type === 'TrialCompleted');
    expect(event?.type === 'TrialCompleted' && event.scores[0]?.data).toEqual(fixture.scoreData);
    const attachment = delivered.find(
      (item) => item.type === 'AttachmentAdded' && item.name === 'evidence',
    );
    expect(attachment?.type === 'AttachmentAdded' && attachment.value).toEqual(fixture.attachment);
  }
});

it('records distinct getter values and permits shared values in run output and score data', async () => {
  const { clean, violation, witness } = fixture.snapshot;
  const payload = {
    get clean() {
      return [...clean];
    },
    get violation() {
      return [...violation];
    },
    witness,
    witness2: witness,
  };
  const reporter = memoryReporter();
  const result = await runEval(
    {
      name: 'snapshot identity',
      dataset: { cases: [{ id: 'a', input: 'a' }] },
      task: () => payload,
      scorers: [
        { name: 'evidence', version: '1', score: () => ({ value: 1, pass: true, data: payload }) },
      ],
      checks: [
        {
          name: 'no violations',
          evaluate: ([row]) => {
            const data = row?.trials[0]?.scores[0]?.data as typeof payload | undefined;
            return { value: 0, pass: data?.violation.some(Boolean) === false };
          },
        },
      ],
    },
    { reporters: [reporter] },
  );
  const recorded = { ...fixture.snapshot, witness2: witness };
  expect(result.checks[0]?.outcome).toBe('fail');
  expect(result.summary.ok).toBe(false);
  expect(reporter.events.find((event) => event.type === 'AttachmentAdded')?.value).toEqual({
    input: 'a',
    output: recorded,
  });
  expect(reporter.events.find((event) => event.type === 'TrialCompleted')?.scores[0]?.data).toEqual(
    recorded,
  );
});

it('gives each scorer the original task output even when a scorer assigns to its args', async () => {
  const { output, expected, passes } = fixture.scorerOutput;
  const reporter = memoryReporter();
  const seen: string[] = [];
  const result = await runEval(
    {
      name: 'isolated scorer arguments',
      dataset: { cases: [{ id: 'a', input: 'a', expected }] },
      task: () => output,
      scorers: [
        {
          name: 'normalized',
          version: '1',
          score: (args) => {
            args.output = args.output.trim();
            return { value: 1, pass: args.output === args.evalCase.expected };
          },
        },
        {
          name: 'strict',
          version: '1',
          score: (args) => {
            seen.push(args.output);
            return { value: 0, pass: args.output === args.evalCase.expected };
          },
        },
      ],
    },
    { reporters: [reporter] },
  );
  expect(seen).toEqual([output]);
  expect(result.cases[0]?.trials[0]?.scores.map((score) => score.pass)).toEqual(passes);
  expect(result.summary.ok).toBe(false);
  expect(reporter.events.find((event) => event.type === 'AttachmentAdded')?.value).toEqual({
    input: 'a',
    output,
  });
});

it('seals a recorded score before returning it to the body', async () => {
  const reporter = memoryReporter();
  const scoreValue = { value: 1, pass: true };
  const suite = createTestSuite(
    'seal score',
    {
      task: (value: string) => value,
      reporters: [reporter],
      checks: [
        {
          name: 'original score',
          evaluate: (rows) => {
            const score = rows[0]?.trials[0]?.scores.find(({ name }) => name === 'body scorer');
            return { value: 1, pass: score?.value === 1 && score.pass };
          },
        },
      ],
    },
    (test) => {
      test('a', async (ctx) => {
        ctx.attach('evidence', { status: 'original' });
        const recorded = await ctx.score(
          { name: 'body scorer', version: '1', score: () => scoreValue },
          'answer',
        );
        Reflect.set(recorded, 'name', '');
        Reflect.set(recorded, 'value', -1);
        Reflect.set(recorded, 'pass', false);
        scoreValue.value = 0; // The user's ScoreValue is still mutable.
      });
    },
  );
  const tests = isolatedTests(suite);
  expect(await tests[0]?.run()).toMatchObject({ status: 'pass' });
  expect(await tests[1]?.run()).toMatchObject({ status: 'pass' });
  await suite.close();
  const trial = reporter.events.find((event) => event.type === 'TrialCompleted');
  expect(trial?.scores[0]).toMatchObject({ name: 'body scorer', value: 1, pass: true });
  expect(reporter.events.filter((event) => event.type === 'AttachmentAdded')).toHaveLength(1);
  expect(reporter.events.find((event) => event.type === 'CheckCompleted')?.outcome).toBe('pass');
});

it('gives each reporter its own policy and verdict evidence', async () => {
  const entered = Promise.withResolvers<void>();
  const proceed = Promise.withResolvers<void>();
  const observer = memoryReporter();
  let calls = 0;
  const result = await runEval(
    {
      name: 'separate reporter records',
      dataset: { cases: [{ id: 'a', input: 'a' }] },
      trials: 2,
      verdict: { atLeast: 2 },
      earlyStop: false,
      async task(_input, ctx) {
        const call = ++calls;
        if (call === 1) {
          entered.resolve();
          await proceed.promise;
        }
        ctx.addUsage({ inputTokens: 1 });
        return call;
      },
      scorers: [
        {
          name: 'first only',
          version: '1',
          score({ output, ctx }) {
            ctx.addUsage({ outputTokens: 1 });
            return { value: Number(output === 1), pass: output === 1 };
          },
        },
      ],
    },
    {
      reporters: [
        {
          async onEvent(event) {
            if (event.type === 'RunStarted') {
              await entered.promise;
              event.policy.trials = 1;
              if (typeof event.policy.verdict === 'object') event.policy.verdict.atLeast = 1;
              proceed.resolve();
            }
            if (event.type === 'CaseCompleted') event.outcome = 'pass';
            if (event.type === 'RunCompleted') {
              event.summary.ok = true;
              event.summary.cases.fail = 0;
              event.summary.checks.pass = 99;
              event.summary.usage.inputTokens = 99;
              if (event.summary.usageBy?.task) event.summary.usageBy.task.inputTokens = 99;
              if (event.summary.usageBy?.scorers) event.summary.usageBy.scorers.outputTokens = 99;
            }
          },
        },
        {
          async onEvent(event) {
            if (event.type === 'RunStarted') await proceed.promise;
            await observer.onEvent(event);
          },
        },
      ],
    },
  );
  expect(calls).toBe(2);
  expect(result.reporterErrors).toEqual([]);
  expect(result.cases[0]?.outcome).toBe('fail');
  expect(result.summary).toMatchObject({
    ok: false,
    cases: { fail: 1 },
    checks: { pass: 0 },
    usage: { inputTokens: 2, outputTokens: 2 },
    usageBy: { task: { inputTokens: 2 }, scorers: { outputTokens: 2 } },
  });
  expect(observer.events[0]).toMatchObject({
    type: 'RunStarted',
    policy: { trials: 2, verdict: { atLeast: 2 } },
  });
  expect(observer.events.find((event) => event.type === 'CaseCompleted')).toMatchObject({
    outcome: 'fail',
  });
  expect(observer.events.at(-1)).toMatchObject({
    type: 'RunCompleted',
    summary: result.summary,
  });
});
