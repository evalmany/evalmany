import { Ajv2020 } from 'ajv/dist/2020.js';
import { describe, expect, it, vi } from 'vitest';
import { createSuite, createTestSuite } from '../src/adapter.js';
import { isMisuse } from '../src/errors.js';
import { consoleReporter, defineEval, runEval, type TrialContext } from '../src/index.js';
import { formatLogs, isLogEntry, LOG_ATTACHMENT, numberLog, snapshotLog } from '../src/logs.js';
import { validateSpans } from '../src/spans.js';
import { caseReport } from '../src/test-report.js';
import { trialContext } from '../src/testing.js';
import type { Attachment, TrialResult } from '../src/types.js';
import { isolatedTests } from './adapter-support.js';
import { memoryReporter, readSpec, revive } from './helpers.js';

/** The two steps of one `ctx.log` call: the copy of the data, then its place in the trial. */
const createLog = (
  message: unknown,
  data: unknown,
  sequence: number,
  offsetMs: number,
  priorBytes: number,
) => numberLog(snapshotLog(message, data), sequence, offsetMs, priorBytes);

interface LogGroup {
  count?: number;
  sequence?: number;
  offsetMs?: number;
  message: unknown;
  data?: unknown;
}

interface ExpectedLine {
  template?: string;
  prefix?: string;
  count?: number;
  start?: number;
  repeat?: { text: string; count: number };
  suffix?: string;
}

const bounds = readSpec<{
  format: { why: string; groups: LogGroup[]; lines: (string | ExpectedLine)[] }[];
  cases: {
    why: string;
    trials: { trial: number; groups: LogGroup[] }[];
    lines: (string | ExpectedLine)[];
  }[];
}>('fixtures/log-bounds.json');

function logAttachments(groups: LogGroup[]): Attachment[] {
  const entries: Attachment[] = [];
  for (const group of groups) {
    for (let index = 0; index < (group.count ?? 1); index++) {
      entries.push({
        name: LOG_ATTACHMENT,
        value: {
          sequence: group.sequence ?? entries.length + 1,
          offsetMs: group.offsetMs ?? 0,
          message: revive(group.message),
          ...(group.data !== undefined && { data: group.data }),
        },
      });
    }
  }
  return entries;
}

function expectedLines(lines: (string | ExpectedLine)[]): string[] {
  return lines.flatMap((line) => {
    if (typeof line === 'string') return [line];
    return Array.from({ length: line.count ?? 1 }, (_, index) => {
      const prefix = (line.template ?? line.prefix ?? '').replace(
        '{n}',
        String((line.start ?? 1) + index),
      );
      const repeated = line.repeat === undefined ? '' : line.repeat.text.repeat(line.repeat.count);
      return `${prefix}${repeated}${line.suffix ?? ''}`;
    });
  });
}

describe('shared log bounds', () => {
  it.each(bounds.format)('$why', ({ groups, lines }) => {
    expect(formatLogs(logAttachments(groups))).toEqual(expectedLines(lines));
  });

  it.each(bounds.cases)('$why', ({ trials, lines }) => {
    const results: TrialResult[] = trials.map(({ trial, groups }) => ({
      trial,
      outcome: 'fail',
      scores: [],
      durationMs: 0,
      attachments: logAttachments(groups),
    }));
    const report = caseReport(
      {
        caseId: 'bounded',
        tags: [],
        outcome: 'fail',
        trials: results,
        passes: 0,
        failures: results.length,
        errors: 0,
      },
      { needs: 1, declared: '' },
    );
    expect(report.case?.logs).toEqual(expectedLines(lines));
  });
});

describe('trial logs', () => {
  it('recognizes the shared payloads and rejects malformed ones', () => {
    const fixture = readSpec<{ logs: unknown[]; invalidLogs: unknown[]; spans: unknown[] }>(
      'fixtures/trace-view.json',
    );
    const schema = new Ajv2020({ strict: false }).compile(readSpec('schemas/log.schema.json'));
    expect(fixture.logs.every((entry) => schema(entry))).toBe(true);
    expect(fixture.invalidLogs.some((entry) => schema(entry))).toBe(false);
    expect(fixture.logs.every(isLogEntry)).toBe(true);
    expect(fixture.invalidLogs.some(isLogEntry)).toBe(false);
    expect(createLog('before <lookup>', { count: 3 }, 1, 0.5, 0).entry).toEqual(fixture.logs[0]);
    expect(validateSpans(fixture.spans)).toHaveLength(3);
  });

  it('serializes stateful data once and brands serialization failures as misuse', () => {
    let calls = 0;
    const changing = { toJSON: () => (++calls === 1 ? { count: 1 } : null) };
    expect(createLog('once', changing, 1, 0, 0).entry.data).toEqual({ count: 1 });
    expect(calls).toBe(1);
    const invalid = [
      { toJSON: () => null },
      {
        toJSON: () => {
          throw new Error('broken');
        },
      },
      {
        get broken(): never {
          throw new Error('broken');
        },
      },
      { nested: { lost: undefined } },
      { nested: [() => 1] },
      { nested: [Symbol('lost')] },
      { nested: [NaN] },
      { nested: Array(1) },
      { nested: { [Symbol('lost')]: 1 } },
    ];
    for (const data of invalid) {
      let caught: unknown;
      try {
        createLog('bad', data, 1, 0, 0);
      } catch (error) {
        caught = error;
      }
      expect(isMisuse(caught)).toBe(true);
      expect(String(caught)).toContain('ctx.log');
    }
  });

  it('refuses hidden object and array properties that JSON would discard', () => {
    const hiddenObject = Object.defineProperty({}, 'hidden', { value: 1 });
    const hiddenArray = Object.defineProperty([1], 'hidden', { value: 1 });
    const extraArray = Object.assign([1], { extra: 1 });
    for (const data of [hiddenObject, hiddenArray, extraArray]) {
      let error: unknown;
      try {
        createLog('bad', data, 1, 0, 0);
      } catch (caught) {
        error = caught;
      }
      expect(isMisuse(error)).toBe(true);
    }
  });

  it('classifies serialization errors at the live call and keeps the next sequence', async () => {
    const reporter = memoryReporter();
    const result = await runEval(
      defineEval({
        name: 'bad log data',
        dataset: {
          cases: [
            { id: 'caught', input: 1 },
            { id: 'uncaught', input: 2 },
          ],
        },
        task(_input, ctx) {
          if (ctx.caseId === 'caught') {
            try {
              ctx.log('bad', { lost: undefined });
            } catch (error) {
              expect(isMisuse(error)).toBe(true);
            }
            ctx.log('kept');
            return 1;
          }
          ctx.log('bad', {
            toJSON() {
              throw new Error('broken');
            },
          });
          return 1;
        },
        scorers: [{ name: 'ok', version: '1', score: () => ({ value: 1, pass: true }) }],
      }),
      { reporters: [reporter] },
    );
    expect(result.cases.map((item) => item.outcome)).toEqual(['pass', 'error']);
    const logs = reporter.events.flatMap((event) =>
      event.type === 'AttachmentAdded' && event.name === LOG_ATTACHMENT ? [event.value] : [],
    );
    expect(logs).toMatchObject([{ sequence: 1, message: 'kept' }]);
  });

  it('includes the skipped trial logs in both adapter forms without leaking cases', async () => {
    const task = (_input: number, ctx: TrialContext) => {
      ctx.log(`evidence ${ctx.caseId} ${ctx.trial}`);
      if (ctx.trial === 3) ctx.skip('stop');
      return 1;
    };
    const definition = defineEval({
      name: 'skipped-diagnostic-definition',
      dataset: {
        cases: [
          { id: 'bad', input: 1 },
          { id: 'other', input: 2 },
        ],
      },
      task,
      trials: 3,
      earlyStop: false,
      scorers: [{ name: 'bad', version: '1', score: () => ({ value: 0, pass: false }) }],
    });
    const suite = createSuite(definition, { concurrency: 2 });
    const [bad, other] = await Promise.all(isolatedTests(suite).map((test) => test.run()));
    await suite.close();
    expect(bad?.case?.logs?.join('\n')).toContain('evidence bad 3');
    expect(bad?.case?.logs?.join('\n')).not.toContain('evidence other');
    expect(other?.case?.logs?.join('\n')).toContain('evidence other 3');

    const form = createTestSuite(
      'skipped-diagnostic-form',
      {
        task,
        trials: 3,
        earlyStop: false,
      },
      (evalIt) => {
        evalIt('bad', async (ctx) => {
          await ctx.run(1);
          throw new Error('failed');
        });
      },
    );
    const result = await isolatedTests(form)[0]?.run();
    await form.close();
    expect(result?.case?.logs?.join('\n')).toContain('evidence bad 3');
  });

  it.each(
    readSpec<{ cases: { why: string; elapsedMs: number; offsetMs: number }[] }>(
      'fixtures/log-offsets.json',
    ).cases,
  )('rounds recorded log offsets: $why', ({ elapsedMs, offsetMs }) => {
    const clock = vi.spyOn(performance, 'now').mockReturnValueOnce(0).mockReturnValue(elapsedMs);
    try {
      const ctx = trialContext();
      ctx.log('started');
      expect(ctx.attachments[0]?.value).toMatchObject({ offsetMs });
    } finally {
      clock.mockRestore();
    }
  });

  it('snapshots data, records sequence and monotonic offsets, and ignores late calls', async () => {
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => 100);
    const reporter = memoryReporter();
    let saved: TrialContext | undefined;
    const data = { list: ['original'] };
    try {
      const result = await runEval(
        defineEval({
          name: 'logs',
          dataset: { cases: [{ id: 'c', input: 1 }] },
          task(_input, ctx) {
            saved = ctx;
            clock.mockReturnValue(112.5);
            ctx.log('first', data);
            data.list[0] = 'changed';
            ctx.log('second', null);
            return 1;
          },
          scorers: [{ name: 'ok', version: '1', score: () => ({ value: 1, pass: true }) }],
        }),
        { reporters: [reporter] },
      );
      expect(result.summary.ok).toBe(true);
      saved?.log(7 as unknown as string);
      const logs = reporter.events.flatMap((event) =>
        event.type === 'AttachmentAdded' && event.name === LOG_ATTACHMENT ? [event.value] : [],
      );
      expect(logs).toEqual([
        { sequence: 1, offsetMs: 12.5, message: 'first', data: { list: ['original'] } },
        { sequence: 2, offsetMs: 12.5, message: 'second' },
      ]);
      const completed = reporter.events.find((event) => event.type === 'TrialCompleted');
      expect(completed).toBeDefined();
      expect(completed && Object.hasOwn(completed, 'logs')).toBe(false);
      expect(reporter.events.findIndex((event) => event.type === 'TrialStarted')).toBeLessThan(
        reporter.events.findIndex(
          (event) => event.type === 'AttachmentAdded' && event.name === LOG_ATTACHMENT,
        ),
      );
      expect(
        reporter.events.findIndex(
          (event) => event.type === 'AttachmentAdded' && event.name === LOG_ATTACHMENT,
        ),
      ).toBeLessThan(reporter.events.findIndex((event) => event.type === 'TrialCompleted'));
    } finally {
      clock.mockRestore();
    }
  });

  it('exposes log to the test form and retains logs before a skip', async () => {
    const reporter = memoryReporter();
    const suite = createTestSuite('logs', { task: () => 1, reporters: [reporter] }, (evalIt) => {
      evalIt('skip', (ctx) => {
        ctx.log('before skip');
        ctx.skip('not ready');
      });
    });
    await isolatedTests(suite)[0]?.run();
    await expect(suite.close()).rejects.toThrow('no case ran to a verdict');
    expect(
      reporter.events.some(
        (event) => event.type === 'AttachmentAdded' && event.name === LOG_ATTACHMENT,
      ),
    ).toBe(true);
    expect(reporter.events.some((event) => event.type === 'TrialCompleted')).toBe(false);
  });

  it('gives only failed cases bounded trial logs to runner adapters', async () => {
    const suite = createTestSuite('diagnostics', { task: () => 1 }, (evalIt) => {
      evalIt('passes', (ctx) => {
        ctx.log('passing evidence');
      });
      evalIt('fails', (ctx) => {
        ctx.log('failure evidence');
        throw new Error('wrong');
      });
    });
    const tests = isolatedTests(suite);
    const passing = await tests[0]?.run();
    const failed = await tests[1]?.run();
    await suite.close();
    expect(passing?.case?.logs).toBeUndefined();
    expect(failed?.case?.logs?.join('\n')).toContain('failure evidence');
    expect(failed?.case?.logs?.join('\n')).not.toContain('passing evidence');
  });

  it('prints logs only in verbose console summaries', async () => {
    const quiet: string[] = [];
    const verbose: string[] = [];
    await runEval(
      defineEval({
        name: 'console',
        dataset: { cases: [{ id: 'c', input: 1 }] },
        task(_input, ctx) {
          ctx.log('console evidence');
          return 1;
        },
        scorers: [{ name: 'ok', version: '1', score: () => ({ value: 1, pass: true }) }],
      }),
      {
        reporters: [
          consoleReporter({ write: (line) => quiet.push(line) }),
          consoleReporter({ verbose: true, write: (line) => verbose.push(line) }),
        ],
      },
    );
    expect(quiet.join()).not.toContain('console evidence');
    expect(verbose.join()).toContain('console evidence');
  });

  it('enforces the count in the live context without consuming rejected entries', async () => {
    const result = await runEval(
      defineEval({
        name: 'limits',
        dataset: { cases: [{ id: 'c', input: 1 }] },
        task(_input, ctx) {
          expect(() => ctx.log(7 as unknown as string)).toThrow(/message/);
          for (let i = 0; i < 1000; i++) ctx.log('entry');
          expect(() => ctx.log('excess')).toThrow(/1000/);
          return 1;
        },
        scorers: [{ name: 'ok', version: '1', score: () => ({ value: 1, pass: true }) }],
      }),
    );
    const entries = result.cases[0]?.trials[0]?.attachments.filter(
      (item) => item.name === LOG_ATTACHMENT,
    );
    expect(entries).toHaveLength(1000);
    expect(
      entries?.flatMap((item) => (isLogEntry(item.value) ? [item.value.sequence] : [])),
    ).toEqual(Array.from({ length: 1000 }, (_, i) => i + 1));
  });

  it('rejects excess total bytes without consuming the next sequence', async () => {
    const result = await runEval(
      defineEval({
        name: 'bytes',
        dataset: { cases: [{ id: 'c', input: 1 }] },
        task(_input, ctx) {
          let rejected = false;
          for (let i = 0; i < 40; i++) {
            try {
              ctx.log('x'.repeat(8000));
            } catch (error) {
              expect(isMisuse(error)).toBe(true);
              expect(String(error)).toContain('262144');
              rejected = true;
              break;
            }
          }
          expect(rejected).toBe(true);
          ctx.log('small');
          return 1;
        },
        scorers: [{ name: 'ok', version: '1', score: () => ({ value: 1, pass: true }) }],
      }),
    );
    const entries =
      result.cases[0]?.trials[0]?.attachments.flatMap((item) =>
        item.name === LOG_ATTACHMENT && isLogEntry(item.value) ? [item.value] : [],
      ) ?? [];
    expect(entries.at(-1)).toMatchObject({ sequence: entries.length, message: 'small' });
  });

  it('keeps logs before a timeout and ignores later calls', async () => {
    const reporter = memoryReporter();
    let saved: TrialContext | undefined;
    // This test exercises the real trial timer; the task waits on a never-settling promise.
    const result = await runEval(
      defineEval({
        name: 'timeout',
        dataset: { cases: [{ id: 'c', input: 1 }] },
        async task(_input, ctx) {
          saved = ctx;
          ctx.log('before timeout');
          await new Promise(() => {});
          return 1;
        },
        scorers: [{ name: 'ok', version: '1', score: () => ({ value: 1, pass: true }) }],
      }),
      { reporters: [reporter], trialTimeoutMs: 10 },
    );
    saved?.log(7 as unknown as string, Symbol('invalid'));
    expect(result.cases[0]?.outcome).toBe('error');
    expect(
      reporter.events.filter(
        (event) => event.type === 'AttachmentAdded' && event.name === LOG_ATTACHMENT,
      ),
    ).toHaveLength(1);
  });

  it.each(
    readSpec<{
      cases: {
        why: string;
        data?: { text?: number; depth?: number; textBytes?: number };
        sequence: number;
        offsetMs: number;
        priorBytes: number;
        problem: string;
      }[];
    }>('fixtures/log-validation-order.json').cases.map((row) => [row.why, row] as const),
  )('reports the first problem in the order of the fixture: %s', (_, row) => {
    const { data } = row;
    let value: unknown;
    if (data?.depth !== undefined) {
      value = 'y'.repeat(data.textBytes ?? 1);
      for (let level = 0; level < data.depth; level++) value = [value];
    } else if (data?.text !== undefined) value = { x: 'y'.repeat(data.text) };
    expect(() => createLog('m', value, row.sequence, row.offsetMs, row.priorBytes)).toThrow(
      new TypeError(row.problem),
    );
  });

  it('rejects invalid data, depth, byte and count limits as misuse without consuming a sequence', () => {
    const bad = [7, NaN, Symbol('bad')];
    expect(() => createLog(bad[0], undefined, 1, 0, 0)).toThrow(/message/);
    for (const value of bad.slice(1)) {
      try {
        createLog('bad', value, 1, 0, 0);
        throw new Error('accepted');
      } catch (error) {
        expect(isMisuse(error)).toBe(true);
      }
    }
    let deep: unknown = 'x';
    for (let i = 0; i < 498; i++) deep = [deep];
    expect(createLog('deep', deep, 1, 0, 0).entry.sequence).toBe(1);
    expect(() => createLog('deep', [deep], 1, 0, 0)).toThrow(/depth|nested/);
    const base = JSON.stringify({ sequence: 1, offsetMs: 0, message: '' }).length;
    expect(createLog('a'.repeat(8192 - base), null, 1, 0, 0).bytes).toBe(8192);
    expect(() => createLog('a'.repeat(8193 - base), null, 1, 0, 0)).toThrow(/8192/);
    expect(() => createLog('☃'.repeat(3000), null, 1, 0, 0)).toThrow(/8192/);
    const surrogate = createLog('\ud800', { '\udfff': '\ud800' }, 1, 0, 0);
    expect(JSON.stringify(surrogate.entry)).toContain('\\ud800');
    expect(surrogate.bytes).toBe(
      new TextEncoder().encode(JSON.stringify(surrogate.entry)).byteLength,
    );
    expect(() => createLog('a', null, 1001, 0, 0)).toThrow(/1000/);
    expect(() => createLog('a', null, 1, 0, 262144)).toThrow(/262144/);
  });
});
