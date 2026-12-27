import { AssertionError } from 'node:assert';
import { describe, expect, it } from 'vitest';
import { type EvalmanyEvent, runEval, type TrialContext } from '../src/index.js';
import { equals, memoryReporter, single } from './helpers.js';

describe('ctx.attach', () => {
  /** The error that `ctx.attach` threw to the task, and the result of the run. */
  async function attachWith(name: unknown, value: unknown) {
    let thrown: unknown;
    const reporter = memoryReporter();
    const result = await runEval(
      single(
        async (_, ctx) => {
          try {
            ctx.attach(name as string, value);
          } catch (error) {
            thrown = error;
            throw error;
          }
          return 'right';
        },
        { name: 'attach' },
      ),
      { reporters: [reporter] },
    );
    return { thrown, result, events: reporter.events };
  }

  const selfHolder: unknown[] = [];
  selfHolder.push(selfHolder);

  it.each([
    ['a bigint', 1n, 'a bigint is not a JSON value'],
    ['a Map', new Map([['a', 1]]), 'a Map is not a JSON value'],
    ['a Set', new Set([1]), 'a Set is not a JSON value'],
    ['an Error', new Error('x'), 'an Error is not a JSON value'],
    ['a class instance', new (class Reply {})(), 'a Reply is not a JSON value'],
    ['a function', () => 1, 'a function is not a JSON value'],
    ['a symbol', Symbol('s'), 'a symbol is not a JSON value'],
    ['a NaN', Number.NaN, 'NaN is not valid JSON'],
    ['a NaN in an object', { a: [Number.NaN] }, 'NaN is not valid JSON'],
    ['an array that holds itself', selfHolder, 'a value contains a cycle'],
  ])('throws a TypeError for %s, where the task calls it', async (_, value, reason) => {
    const { thrown, result, events } = await attachWith('reply', value);

    expect(thrown).toBeInstanceOf(TypeError);
    expect((thrown as TypeError).message).toBe(
      `ctx.attach: the value of "reply" must be JSON: ${reason}`,
    );
    // The line of the task is in the stack of the error.
    expect((thrown as TypeError).stack).toContain('context-recording.test');
    expect(result.cases[0]?.outcome).toBe('error');
    // The task threw, so its call records the input alone.
    expect(result.cases[0]?.trials[0]?.attachments).toEqual([
      { name: 'run', value: { input: 'in' } },
    ]);
    // No event has the value, so a reporter has nothing that it cannot write.
    expect(
      events.flatMap((event) => (event.type === 'AttachmentAdded' ? [event.name] : [])),
    ).toEqual(['run']);
    expect(events.at(-1)?.type).toBe('RunCompleted');
  });

  it('lets the task handle the error and record a value that it converted', async () => {
    const result = await runEval(
      single(async (_, ctx) => {
        const reply = new Map([['text', 'hi']]);
        try {
          ctx.attach('reply', reply);
        } catch {
          ctx.attach('reply', Object.fromEntries(reply));
        }
        return 'right';
      }),
    );

    expect(result.cases[0]?.outcome).toBe('pass');
    expect(result.cases[0]?.trials[0]?.attachments).toEqual([
      { name: 'reply', value: { text: 'hi' } },
      { name: 'run', value: { input: 'in', output: 'right' } },
    ]);
  });

  it('takes a Date as its JSON text, a lone surrogate as an escape, and undefined as null', async () => {
    const reporter = memoryReporter();
    await runEval(
      single(async (_, ctx) => {
        ctx.attach('when', new Date(0));
        ctx.attach('cut', 'reply \ud83d');
        ctx.attach('nothing', undefined);
        return 'right';
      }),
      { reporters: [reporter] },
    );

    const values = reporter.events.flatMap((event) =>
      event.type === 'AttachmentAdded' ? [event.value] : [],
    );
    expect(values).toEqual([
      '1970-01-01T00:00:00.000Z',
      'reply \ud83d',
      null,
      { input: 'in', output: 'right' },
    ]);
  });

  it('records the run attachment as a snapshot of the input and the output of the call', async () => {
    const reporter = memoryReporter();
    const result = await runEval(
      {
        name: 'snapshot',
        dataset: { cases: [{ id: 'a', input: { messages: ['hi'] } }] },
        task: (input: { messages: string[] }) => ({ reply: input.messages.slice() }),
        // A scorer runs after the call and changes both values that the call recorded.
        scorers: [
          {
            name: 'mutates',
            version: '1',
            score: ({ evalCase, output }) => {
              evalCase.input.messages.push('later');
              output.reply.push('later');
              return { value: 1, pass: true };
            },
          },
        ],
      },
      { reporters: [reporter] },
    );

    const recorded = { input: { messages: ['hi'] }, output: { reply: ['hi'] } };
    expect(result.cases[0]?.trials[0]?.attachments).toEqual([{ name: 'run', value: recorded }]);
    const event = reporter.events.find((item) => item.type === 'AttachmentAdded');
    expect(event).toMatchObject({ name: 'run', value: recorded });
  });

  it('ends the trial in error when the task makes its input something that JSON cannot hold', async () => {
    const result = await runEval({
      name: 'cyclic input',
      dataset: { cases: [{ id: 'a', input: {} as { self?: unknown } }] },
      task: (input) => {
        input.self = input;
        return 'right';
      },
      scorers: [equals],
    });

    expect(result.cases[0]?.outcome).toBe('error');
    expect(result.cases[0]?.reason).toBe(
      'TypeError: run: the input must be JSON: a value contains a cycle',
    );
  });

  it.each([
    ['an Error', () => new Error('the task broke')],
    ['an AssertionError', () => new AssertionError({ message: 'the task broke' })],
  ])('keeps %s of a task that also made its input a cycle, as a fail', async (_, make) => {
    const result = await runEval({
      name: 'cyclic input then throw',
      dataset: { cases: [{ id: 'a', input: {} as { self?: unknown } }] },
      task: (input) => {
        input.self = input;
        throw make();
      },
      scorers: [equals],
    });

    expect(result.cases[0]?.outcome).toBe('fail');
    expect(result.cases[0]?.trials[0]?.error?.message).toBe('the task broke');
    // The call still records its input, as the reason that JSON cannot hold it.
    expect(result.cases[0]?.trials[0]?.attachments).toEqual([
      { name: 'run', value: { input: 'not JSON: a value contains a cycle' } },
    ]);
  });

  it.each([
    [
      'a task that threw records the fixed reason, not the message of the user',
      true,
      'fail',
      { name: 'run', value: { input: 'not JSON: the value could not be read' } },
    ],
    ['a task that returned is misuse with the fixed reason', false, 'error', undefined],
  ])('names an input whose toJSON throws: %s', async (_, throws, outcome, attachment) => {
    const result = await runEval({
      name: 'unreadable input',
      dataset: { cases: [{ id: 'a', input: {} as { toJSON?: () => never } }] },
      task: (input) => {
        input.toJSON = () => {
          throw new Error('secret message');
        };
        if (throws) throw new Error('the task broke');
        return 'right';
      },
      scorers: [equals],
    });

    expect(result.cases[0]?.outcome).toBe(outcome);
    expect(result.cases[0]?.trials[0]?.attachments ?? []).toEqual(attachment ? [attachment] : []);
    if (!throws) {
      expect(result.cases[0]?.reason).toBe(
        'TypeError: run: the input must be JSON: the value could not be read',
      );
    }
  });

  it.each<[string, () => unknown]>([
    [
      'a getter that throws',
      () => ({
        ok: true,
        get field(): never {
          throw new Error('secret message');
        },
      }),
    ],
    [
      'a toJSON that throws',
      () => ({
        ok: true,
        toJSON(): never {
          throw new Error('secret message');
        },
      }),
    ],
  ])('ends the trial in misuse error when core cannot read the output: %s', async (_, output) => {
    let scored = 0;
    const result = await runEval({
      name: 'unreadable output',
      dataset: { cases: [{ id: 'a', input: 'x' }] },
      task: output,
      scorers: [
        {
          name: 'reads-ok',
          version: '1',
          score: () => {
            scored++;
            return { value: 1, pass: true };
          },
        },
      ],
    });

    const trial = result.cases[0]?.trials[0];
    expect(result.cases[0]?.outcome).toBe('error');
    expect(trial?.errorClass).toBe('misuse');
    expect(trial?.error?.message).toBe('run: the output could not be read');
    expect(trial?.attachments).toEqual([]);
    expect(scored).toBe(0);
  });

  it('refuses a name that is not a string, and a value only after the name', async () => {
    const { thrown } = await attachWith(5, Number.NaN);

    expect(thrown).toBeInstanceOf(TypeError);
    expect((thrown as TypeError).message).toBe('ctx.attach: name must be a string, got 5');
  });

  it('does nothing after the trial ended, also for a value that is not JSON', async () => {
    const release = Promise.withResolvers<void>();
    const late = Promise.withResolvers<unknown>();
    // A real trial timeout ends the task before its late attachment.
    await runEval(
      single(async (_, ctx) => {
        await release.promise;
        try {
          ctx.attach('late', 1n);
          late.resolve(undefined);
        } catch (error) {
          late.resolve(error);
        }
        return 'right';
      }),
      { trialTimeoutMs: 10 },
    );
    release.resolve();

    expect(await late.promise).toBeUndefined();
  });
});
describe('token usage and metrics of a trial', () => {
  const recording = (record: (ctx: TrialContext) => void) =>
    single(async (_, ctx) => {
      record(ctx);
      return 'right';
    });

  it.each([[{ outputTokens: 5 }], [{ inputTokens: 5 }]])(
    'records the usage of a trial that reports one kind of token only: %j',
    async (usage) => {
      const result = await runEval(recording((ctx) => ctx.addUsage(usage)));
      const counted = { inputTokens: 0, outputTokens: 0, ...usage };
      expect(result.cases[0]?.trials[0]?.usage).toEqual(counted);
      expect(result.summary.usage).toEqual(counted);
    },
  );

  it.each([
    [{ inputTokens: 1, outputTokens: -1 }, '1, -1'],
    [
      { inputTokens: Number.MAX_VALUE, outputTokens: Number.MAX_VALUE },
      '1.7976931348623157e+308, 1.7976931348623157e+308',
    ],
  ])(
    'refuses counts whose output is negative, or whose sum is not finite: %j',
    async (usage, shown) => {
      const result = await runEval(recording((ctx) => ctx.addUsage(usage)));
      expect(result.cases[0]).toMatchObject({
        outcome: 'error',
        reason: `RangeError: addUsage: token counts must be finite and >= 0, got ${shown}`,
      });
    },
  );

  it('accepts zero counts, and records no usage and no metrics for a trial that has none', async () => {
    // The events as core made them: a JSON round trip would drop a key whose value is undefined.
    const events: EvalmanyEvent[] = [];
    const result = await runEval(
      recording((ctx) => ctx.addUsage({ inputTokens: 0, outputTokens: 0 })),
      { reporters: [{ onEvent: (event) => void events.push(event) }] },
    );
    const trial = result.cases[0]?.trials[0] ?? {};
    const completed = events.find((event) => event.type === 'TrialCompleted') ?? {};
    expect(result.cases[0]?.outcome).toBe('pass');
    for (const field of ['usage', 'metrics']) {
      expect([field, Object.hasOwn(trial, field), Object.hasOwn(completed, field)]).toEqual([
        field,
        false,
        false,
      ]);
    }
  });

  it('replaces the value of a metric that the trial records again', async () => {
    const reporter = memoryReporter();
    const result = await runEval(
      recording((ctx) => {
        ctx.metric('latencyMs', 12.5);
        ctx.metric('latencyMs', 13);
      }),
      { reporters: [reporter] },
    );
    expect(result.cases[0]?.trials[0]?.metrics).toEqual({ latencyMs: 13 });
    const completed = reporter.events.find((event) => event.type === 'TrialCompleted');
    expect(completed?.type === 'TrialCompleted' && completed.metrics).toEqual({ latencyMs: 13 });
  });
});
describe('ctx.traceId', () => {
  const settingTraceId = (value: unknown) =>
    single(async (_, ctx) => {
      // TypeScript forbids a value that is not a string, so cast, as JavaScript code would not.
      ctx.traceId = value as string;
      return 'right';
    });

  it.each([
    [42, '42'],
    [null, 'null'],
    [true, 'true'],
    [{ id: 'x' }, '{"id":"x"}'],
  ])(
    'ends the trial in error when the task sets %j, so no event is invalid',
    async (value, text) => {
      const reporter = memoryReporter(); // It checks each event against the schema.
      const result = await runEval(settingTraceId(value), { reporters: [reporter] });
      expect(result.cases[0]).toMatchObject({
        outcome: 'error',
        reason: `TypeError: ctx.traceId must be a string, got ${text}`,
      });
      expect(result.cases[0]?.trials[0]).not.toHaveProperty('traceId');
      expect(result.reporterErrors).toEqual([]);
    },
  );

  it('lets the task handle the error: the refused value does not replace the earlier one', async () => {
    const seen: unknown[] = [];
    const result = await runEval(
      single(async (_, ctx) => {
        ctx.traceId = 'first';
        try {
          ctx.traceId = 5 as unknown as string;
        } catch (error) {
          seen.push(error);
        }
        seen.push(ctx.traceId);
        return 'right';
      }),
    );
    expect(seen[0]).toBeInstanceOf(TypeError);
    expect(seen[1]).toBe('first');
    expect(result.cases[0]?.trials[0]).toMatchObject({ outcome: 'pass', traceId: 'first' });
  });

  it('is cleared by undefined', async () => {
    const result = await runEval(
      single(async (_, ctx) => {
        ctx.traceId = 'first';
        ctx.traceId = undefined as unknown as string;
        return 'right';
      }),
    );
    expect(result.cases[0]?.trials[0]).not.toHaveProperty('traceId');
  });

  it('accepts an empty string, which is a string', async () => {
    const result = await runEval(settingTraceId(''));
    expect(result.cases[0]?.trials[0]).toMatchObject({ outcome: 'pass', traceId: '' });
  });
});
