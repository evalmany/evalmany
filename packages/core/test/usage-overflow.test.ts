import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { EventBus } from '../src/events.js';
import { jsonlSink, runEval, type TrialContext, type UsageInput } from '../src/index.js';
import { readRuns } from '../src/node/index.js';
import { readSpec } from './helpers.js';

const fixture = readSpec<{
  amount: number;
  fields: ('inputTokens' | 'outputTokens' | 'cachedInputTokens' | 'reasoningTokens' | 'cost')[];
  modes: ('calls' | 'trials' | 'attribution')[];
  runStop: {
    name: string;
    caseIds: string[];
    trials: number;
    errorRetries?: number;
    skipCase?: string;
    taskCalls: string[];
    outcomes: string[];
    stoppedBy?: string;
    clock?: { startedMs: number; skippedMs: number; durationMs: number };
    diagnostics?: {
      attachments: { name: string; value: unknown }[];
      log: { message: string; data: unknown };
      metrics: Record<string, number>;
      traceId: string;
      spans: Parameters<TrialContext['span']>[0][];
    };
  }[];
}>('fixtures/usage-overflow.json');

const doubles = readSpec<{
  rows: {
    name: string;
    trials: UsageInput[][];
    tokenBudget: number;
    usage: { inputTokens: number; outputTokens: number };
    stoppedBy?: string;
    outcomes?: string[];
    trialsOfA?: number;
  }[];
}>('fixtures/usage-doubles.json');

afterEach(() => vi.restoreAllMocks());

it.each(doubles.rows)('adds tokens as doubles in $name', async (row) => {
  let trial = 0;
  const result = await runEval(
    {
      name: 'doubles',
      dataset: { cases: ['a', 'b', 'c'].map((id) => ({ id, input: id })) },
      trials: row.trials.length,
      earlyStop: false,
      task: (id: string, ctx: TrialContext) => {
        if (id === 'a') for (const call of row.trials[trial++] ?? []) ctx.addUsage(call);
        return 'ok';
      },
      scorers: [{ name: 'pass', version: '1', score: () => ({ value: 1, pass: true }) }],
    },
    { tokenBudget: row.tokenBudget },
  );
  expect(result.summary.usage).toMatchObject(row.usage);
  expect(result.summary.stoppedBy).toBe(row.stoppedBy);
  expect(result.cases[0]?.trials).toHaveLength(row.trialsOfA ?? row.trials.length);
  expect(result.cases.map((item) => item.outcome)).toEqual(
    row.outcomes ?? ['pass', 'pass', 'pass'],
  );
});

it.each(fixture.fields.flatMap((field) => fixture.modes.map((mode) => ({ field, mode }))))(
  'refuses cumulative $field overflow across $mode without corrupting counters',
  async ({ field, mode }) => {
    const usage: UsageInput = { inputTokens: 1, outputTokens: 0, [field]: fixture.amount };
    const lines: string[] = [];
    const result = await runEval(
      {
        name: 'overflow',
        dataset: { cases: [{ id: 'a', input: 'a' }] },
        trials: mode === 'trials' ? 2 : 1,
        earlyStop: false,
        task: (_: string, ctx: TrialContext) => {
          ctx.addUsage(usage);
          if (mode === 'calls') ctx.addUsage(usage);
          return 'ok';
        },
        scorers: [
          {
            name: 'pass',
            version: '1',
            score: ({ ctx }) => {
              if (mode === 'attribution') ctx.addUsage(usage);
              return { value: 1, pass: true };
            },
          },
        ],
      },
      {
        reporters: [
          jsonlSink({
            write: (line) => {
              lines.push(line);
            },
          }),
        ],
      },
    );
    expect(result.summary.ok).toBe(false);
    expect(result.reporterErrors).toEqual([]);
    expect(result.summary.usage[field]).toBe(fixture.amount);
    if (field !== 'inputTokens') expect(result.summary.usage.inputTokens).toBe(1);
    expect(result.cases[0]?.trials.at(-1)).toMatchObject({
      outcome: 'error',
      errorClass: 'misuse',
    });
    const events = lines.map((line) => JSON.parse(line) as { type: string });
    expect(events.at(-1)?.type).toBe('RunCompleted');
    expect(lines.join('')).not.toMatch(/:null/);
    const dir = await mkdtemp(join(tmpdir(), 'trialkit-usage-'));
    try {
      const file = join(dir, 'run.jsonl');
      await writeFile(file, lines.join(''));
      const histories = [];
      for await (const item of readRuns([file])) histories.push(item);
      expect(histories[0]?.problems).toEqual([]);
      expect(histories[0]?.runs[0]?.complete).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
);

it('checks input plus output totals before accepting either field', async () => {
  const result = await runEval({
    name: 'total',
    dataset: { cases: [{ id: 'a', input: 'a' }] },
    task: (_: string, ctx: TrialContext) => {
      ctx.addUsage({ inputTokens: fixture.amount });
      ctx.addUsage({ outputTokens: fixture.amount });
      return 'ok';
    },
    scorers: [{ name: 'pass', version: '1', score: () => ({ value: 1, pass: true }) }],
  });
  expect(result.summary.ok).toBe(false);
  expect(result.summary.usage).toEqual({ inputTokens: fixture.amount, outputTokens: 0 });
  expect(result.cases[0]?.trials[0]).toMatchObject({ outcome: 'error', errorClass: 'misuse' });
});

it.each(fixture.runStop)('usage overflow $name', async (row) => {
  const calls: string[] = [];
  const lines: string[] = [];
  const clock = row.clock;
  let now = clock?.startedMs ?? 0;
  if (clock !== undefined) {
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const emit = EventBus.prototype.emit;
    vi.spyOn(EventBus.prototype, 'emit').mockImplementation(function (
      this: EventBus,
      input,
      started,
    ) {
      // Restore the clock after the synthetic duration is captured, before run completion.
      if (input.type === 'TrialCompleted' && input.caseId === row.skipCase) now = clock.startedMs;
      emit.call(this, input, started);
    });
  }
  const result = await runEval(
    {
      name: 'refused',
      dataset: { cases: row.caseIds.map((id) => ({ id, input: id })) },
      trials: row.trials,
      errorRetries: row.errorRetries ?? 0,
      earlyStop: false,
      verdict: { atLeast: 1 },
      task: (input, ctx) => {
        calls.push(input);
        ctx.addUsage({ inputTokens: 1, cost: input === 'c' ? 0 : fixture.amount });
        if (input !== row.skipCase) return 'ok';
        if (clock !== undefined) now = clock.skippedMs;
        const diagnostics = row.diagnostics;
        if (diagnostics === undefined) return ctx.skip('after usage');
        for (const { name, value } of diagnostics.attachments) ctx.attach(name, value);
        ctx.log(diagnostics.log.message, diagnostics.log.data);
        for (const [name, value] of Object.entries(diagnostics.metrics)) ctx.metric(name, value);
        ctx.traceId = diagnostics.traceId;
        for (const span of diagnostics.spans) ctx.span(span);
        return ctx.skip('after usage');
      },
      scorers: [{ name: 'pass', version: '1', score: () => ({ value: 1, pass: true }) }],
    },
    {
      reporters: [
        jsonlSink({
          write: (line) => {
            lines.push(line);
          },
        }),
      ],
    },
  );
  expect(calls).toEqual(row.taskCalls);
  expect(result.cases.map((evalCase) => evalCase.outcome)).toEqual(row.outcomes);
  expect(result.summary.stoppedBy).toBe(row.stoppedBy);
  expect(result.summary.ok).toBe(false);
  expect(result.summary.usage.cost).toBe(fixture.amount);
  expect(result.reporterErrors).toEqual([]);
  const refused = result.cases.find((evalCase) => evalCase.outcome === 'error')?.trials.at(-1);
  expect(refused).toMatchObject({ outcome: 'error', errorClass: 'misuse' });
  expect(refused?.usage).toBeUndefined();
  const events = lines.map((line) => JSON.parse(line) as { type: string; caseId?: string });
  expect(
    events.filter((event) => event.type === 'CaseCompleted').map((event) => event.caseId),
  ).toEqual(row.caseIds);
  if (row.diagnostics !== undefined) {
    const { attachments, log, metrics, traceId, spans } = row.diagnostics;
    expect(
      refused?.attachments.filter((attachment) => attachment.name !== 'trialkit.log.v1'),
    ).toEqual(attachments);
    expect(
      refused?.attachments.find((attachment) => attachment.name === 'trialkit.log.v1')?.value,
    ).toMatchObject(log);
    expect(refused).toMatchObject({ metrics, traceId, spans });
    expect(
      events.find((event) => event.type === 'TrialCompleted' && event.caseId === row.skipCase),
    ).toMatchObject({ metrics, traceId, spans });
  }
  if (clock !== undefined) expect(refused?.durationMs).toBe(clock.durationMs);
  const dir = await mkdtemp(join(tmpdir(), 'trialkit-usage-stop-'));
  try {
    const file = join(dir, 'run.jsonl');
    await writeFile(file, lines.join(''));
    const histories = [];
    for await (const item of readRuns([file])) histories.push(item);
    expect(histories[0]?.problems).toEqual([]);
    expect(histories[0]?.runs[0]?.complete).toBe(true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
