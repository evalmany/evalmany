import { expect, it } from 'vitest';
import type { CaseResult, TrialkitEvent } from '../src/index.js';
import { startRun } from '../src/run.js';
import { readSpec } from './helpers.js';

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
    () => trial.scores.push(trial.scores[0] as NonNullable<(typeof trial.scores)[0]>),
    () => Reflect.set(value, 'violations', fixture.attemptedValue),
    () => Reflect.set(value.items[0] as object, 'violations', fixture.attemptedValue),
    () => Reflect.set(attachment, 'name', 'changed'),
    () => trial.attachments.push(attachment),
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
  const events: TrialkitEvent[] = [];
  const queued: TrialkitEvent[] = [];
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
