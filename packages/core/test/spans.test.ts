import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { createTestSuite } from '../src/adapter.js';
import { isMisuse } from '../src/errors.js';
import {
  defineEval,
  type EvalmanyEvent,
  infrastructureError,
  jsonlSink,
  modelCallsOf,
  type Reporter,
  runEval,
  type Scorer,
  type Span,
  type SpanAttributes,
  type Task,
  type TrialContext,
  toolCallsOf,
} from '../src/index.js';
import { readRuns } from '../src/node/index.js';
import { validateSpan, validateSpans } from '../src/spans.js';
import { trialContext } from '../src/testing.js';
import { describeValue } from '../src/util.js';
import { isolatedTests } from './adapter-support.js';
import { assertValidEvent, memoryReporter, nested, readSpec, revive } from './helpers.js';

const valid = readSpec<Span[]>('fixtures/spans/valid.json');
const invalid = readSpec<{ value: unknown; problem: string }[]>('fixtures/spans/invalid.json');
const projections = readSpec<{ toolCalls: unknown[]; modelCalls: unknown[] }>(
  'fixtures/spans/projections.json',
);
const forms = ['definition', 'test'] as const;
type Form = (typeof forms)[number];

function span(overrides: Partial<Span> = {}): Span {
  return { name: 'chat', spanId: 'one', attributes: {}, status: 'ok', ...overrides };
}

function isAppendProbe(value: unknown): boolean {
  let id = value;
  if (value !== null && typeof value === 'object' && 'spanId' in value) id = value.spanId;
  return typeof id === 'string' && id.startsWith('append-probe-');
}

/** Runs the same task through each public form, without a runner or a model call. */
async function record(
  form: Form,
  task: Task<string, string>,
  reporters: Reporter[],
  timeoutMs = 1000,
) {
  if (form === 'definition') {
    const result = await runEval(
      defineEval({
        name: 'agent',
        dataset: { cases: [{ id: 'case', input: 'question' }] },
        task,
        scorers: [{ name: 'done', version: '1', score: () => ({ value: 1, pass: true }) }],
      }),
      { reporters, trialTimeoutMs: timeoutMs },
    );
    expect(result.reporterErrors).toEqual([]);
    return;
  }
  const suite = createTestSuite(
    'agent',
    { task, reporters, trialTimeoutMs: timeoutMs },
    (evalIt) => {
      evalIt('case', async ({ run }) => {
        expect(await run('question')).toBe('answer');
      });
    },
  );
  for (const test of isolatedTests(suite)) await test.run();
  await suite.close();
}

function completed(spans: unknown): unknown {
  return {
    schemaVersion: 1,
    runId: 'span-fixture',
    time: '2026-01-01T00:00:00.000Z',
    type: 'TrialCompleted',
    caseId: 'case',
    trial: 1,
    outcome: 'pass',
    scores: [],
    durationMs: 0,
    spans,
  };
}

function caught(work: () => unknown): Error {
  try {
    work();
  } catch (error) {
    expect(error).toBeInstanceOf(TypeError);
    return error as Error;
  }
  throw new Error('expected the span validator to throw');
}

/** The UTF-8 bytes of the JSON of a value, as the span validator counts them. */
function jsonBytes(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).byteLength;
}

describe('shared span fixtures', () => {
  it.each(valid.map((item, index) => [item.spanId, item, index] as const))(
    'accepts %s after its earlier spans',
    (_, item, index) => {
      const prior = valid.slice(0, index);
      const checked = validateSpan(
        item,
        new Set(prior.map((earlier) => earlier.spanId)),
        jsonBytes(prior),
      );
      expect(checked.span).toEqual(item);
      expect(checked.bytes).toBe(jsonBytes(valid.slice(0, index + 1)));
    },
  );

  it('validates valid.json inside TrialCompleted against the event schema', () => {
    expect(validateSpans(valid)).toEqual(valid);
    assertValidEvent(completed(valid));
  });

  it.each(invalid)('rejects the fixture: $problem', ({ value, problem }) => {
    const list = revive(value);
    const error = caught(() => validateSpans(list));
    expect(error.message).toBe(problem);
    expect(isMisuse(error)).toBe(true);
    expect(caught(() => assertValidEvent(completed(list))).message).toBe(problem);
  });

  for (const form of forms) {
    it.each(invalid)(
      `${form} records the first invalid append as misuse: $problem`,
      async ({ value, problem }) => {
        const reporter = memoryReporter();
        await record(
          form,
          (_input, ctx) => {
            for (const item of revive(value) as Span[]) ctx.span(item);
            return 'answer';
          },
          [reporter],
        );
        const trial = reporter.events.find((event) => event.type === 'TrialCompleted');
        expect(trial?.outcome).toBe('error');
        expect(trial?.error?.message).toBe(problem);
        expect(trial?.scores).toEqual([]);
      },
    );
  }

  it.each(projections.toolCalls)('projects tool call $spanId', (call) => {
    expect(toolCallsOf(valid)).toContainEqual(call);
  });
  it.each(projections.modelCalls)('projects model call $spanId', (call) => {
    expect(modelCallsOf(valid)).toContainEqual(call);
  });
  it('projects only the expected calls, in the original order', () => {
    expect(toolCallsOf(valid)).toEqual(projections.toolCalls);
    expect(modelCallsOf(valid)).toEqual(projections.modelCalls);
  });
});

describe('span validation boundaries', () => {
  it('does linear ID work when appending longer chains', () => {
    const originalSome = Array.prototype.some;
    const originalHas = Set.prototype.has;
    const measure = (size: number) => {
      let operations = 0;
      let bestMs = Number.POSITIVE_INFINITY;
      for (let round = 0; round < 3; round++) {
        const ctx = trialContext();
        let work = 0;
        const some = vi.spyOn(Array.prototype, 'some').mockImplementation(function (
          this: unknown[],
          predicate,
          thisArg,
        ) {
          return originalSome.call(this, (value, index, array) => {
            if (isAppendProbe(value)) work++;
            return predicate.call(thisArg, value, index, array);
          });
        });
        const has = vi.spyOn(Set.prototype, 'has').mockImplementation(function (
          this: Set<unknown>,
          value,
        ) {
          if (isAppendProbe(value)) work++;
          return originalHas.call(this, value);
        });
        const started = performance.now();
        try {
          for (let index = 0; index < size; index++) {
            ctx.span(
              span({
                spanId: `append-probe-${index}`,
                ...(index > 0 && { parentSpanId: `append-probe-${index - 1}` }),
              }),
            );
          }
          bestMs = Math.min(bestMs, performance.now() - started);
          operations = work;
        } finally {
          some.mockRestore();
          has.mockRestore();
        }
        expect(ctx.spans).toHaveLength(size);
      }
      return { operations, bestMs };
    };
    const small = measure(64);
    const large = measure(256);
    console.info('span append work/timing', { small, large });
    expect(small.operations).toBeGreaterThanOrEqual(63);
    expect(large.operations).toBeLessThanOrEqual(small.operations * 8);
  });

  it('does not reserve an ID or parent after a rejected append', () => {
    const ctx = trialContext();
    expect(() => ctx.span(span({ spanId: 'retry', start: 2, end: 1 }))).toThrow(
      'end must be >= start',
    );
    expect(() => ctx.span(span({ spanId: 'child', parentSpanId: 'retry' }))).toThrow(
      'parentSpanId must name an earlier span',
    );
    ctx.span(span({ spanId: 'retry' }));
    ctx.span(span({ spanId: 'child', parentSpanId: 'retry' }));
    expect(ctx.spans.map((item) => item.spanId)).toEqual(['retry', 'child']);
  });

  it('accepts 1000 spans and rejects the next append', () => {
    const list = revive({ $spanList: { count: 1000 } }) as Span[];
    const checked = validateSpans(list);
    expect(checked).toHaveLength(1000);
    expect(
      caught(() =>
        validateSpan(span(), new Set(checked.map((item) => item.spanId)), jsonBytes(checked)),
      ).message,
    ).toBe('ctx.span: spans length must be at most 1000, got 1001');
  });

  it.each(['x', 'é', '𐀀', '\ud83d'])(
    'counts compact UTF-8 bytes including escapes, brackets and commas: %j',
    (text) => {
      const first = span({ attributes: { text } });
      const last = span({ spanId: 'two', attributes: { text: '' } });
      const overhead = new TextEncoder().encode(JSON.stringify([first, last])).byteLength;
      const boundary = { ...last, attributes: { text: 'x'.repeat(1_048_576 - overhead) } };
      const list = [first, boundary];
      expect(new TextEncoder().encode(JSON.stringify(list))).toHaveLength(1_048_576);
      expect(validateSpans(list)).toHaveLength(2);
      boundary.attributes.text += 'x';
      expect(caught(() => validateSpans(list)).message).toBe(
        'ctx.span: spans must not exceed 1048576 UTF-8 bytes, got 1048577',
      );
    },
  );

  it.each(['arrays', 'objects'] as const)(
    'accepts attribute depth 496 and rejects 497 %s',
    (of) => {
      expect(
        validateSpans([span({ attributes: { nested: nested(496, of) } as SpanAttributes })]),
      ).toHaveLength(1);
      expect(
        caught(() =>
          validateSpans([span({ attributes: { nested: nested(497, of) } as SpanAttributes })]),
        ).message,
      ).toBe('ctx.span: attributes exceed 500 JSON levels, got 501');
      expect(
        caught(() =>
          validateSpans([span({ attributes: { nested: nested(100_000, of) } as SpanAttributes })]),
        ).message,
      ).toBe('ctx.span: attributes exceed 500 JSON levels, got 501');
    },
  );

  it('counts Unicode code points in both ids and permits non-nested parent times', () => {
    const id = '𐀀'.repeat(64);
    const checked = validateSpans([
      span({ spanId: id, start: 10, end: 11 }),
      span({ spanId: 'child', parentSpanId: id, start: 0, end: 100 }),
    ]);
    expect(checked[1]?.parentSpanId).toBe(id);
    for (const field of ['spanId', 'parentSpanId']) {
      const long = `${id}𐀀`;
      expect(caught(() => validateSpans([{ ...span(), [field]: long }])).message).toBe(
        `ctx.span: ${field} must be a string of 1 to 64 characters, got ${describeValue(long)}`,
      );
    }
  });

  it.each(['start', 'end'])('checks every invalid %s value', (field) => {
    for (const value of [
      -1,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      '0',
      true,
      {},
    ]) {
      expect(caught(() => validateSpans([{ ...span(), [field]: value }])).message).toBe(
        `ctx.span: ${field} must be a finite number >= 0, got ${describeValue(value)}`,
      );
    }
  });

  it('omits null and undefined optional fields from the snapshot', () => {
    const checked = validateSpans([{ ...span(), parentSpanId: null, start: null, end: undefined }]);
    expect(checked).toEqual([span()]);
    expect(Object.keys(checked[0] ?? {})).toEqual(['name', 'spanId', 'attributes', 'status']);
  });

  it('accepts explicit undefined optional fields in the public Span type', () => {
    const input: Span = span({ parentSpanId: undefined, start: undefined, end: undefined });
    expect(validateSpans([input])).toEqual([span()]);
  });

  it('describes marker-like keys without changing their text', () => {
    const key = '\0NaN';
    expect(
      caught(() => validateSpans([span({ attributes: { [key]: Symbol('value') } as never })]))
        .message,
    ).toBe('ctx.span: attributes["\\u0000NaN"] must be a JSON value, got Symbol(value)');
  });

  it.each(
    [undefined, null, [], new (class {})()].map((value) => [describeValue(value), value] as const),
  )('refuses a span that is not a plain object: %s', (_, value) => {
    expect(caught(() => validateSpans([value])).message).toBe(
      `ctx.span: span must be an object, got ${describeValue(value)}`,
    );
  });

  it.each(
    [undefined, null, '', 1, Symbol('name'), Object.create(null)].map(
      (value) => [describeValue(value), value] as const,
    ),
  )('refuses an invalid name: %s', (_, name) => {
    expect(caught(() => validateSpans([{ ...span(), name }])).message).toBe(
      `ctx.span: name must be a non-empty string, got ${describeValue(name)}`,
    );
  });

  it.each(
    [undefined, null, [], new (class {})()].map((value) => [describeValue(value), value] as const),
  )('refuses attributes that are not a plain object: %s', (_, attributes) => {
    expect(caught(() => validateSpans([{ ...span(), attributes }])).message).toBe(
      `ctx.span: attributes must be an object, got ${describeValue(attributes)}`,
    );
  });

  it.each(
    [
      undefined,
      () => undefined,
      Symbol('value'),
      1n,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      new Date(0),
      new Map(),
      new (class {})(),
    ].map((value) => [describeValue(value), value] as const),
  )('refuses non-JSON attribute values: %s', (_, bad) => {
    expect(caught(() => validateSpans([{ ...span(), attributes: { bad } }])).message).toBe(
      `ctx.span: attributes["bad"] must be a JSON value, got ${describeValue(bad)}`,
    );
  });

  it('rejects cycles and lone surrogate keys at any depth, but preserves shared JSON and string values', () => {
    const cyclic: { self?: unknown } = {};
    cyclic.self = cyclic;
    expect(caught(() => validateSpans([{ ...span(), attributes: { cyclic } }])).message).toMatch(
      /^ctx.span: attributes\["cyclic"\]\["self"\] must be a JSON value, got /,
    );
    expect(
      caught(() => validateSpans([{ ...span(), attributes: { list: [{ '\ud83d': 1 }] } }])).message,
    ).toBe('ctx.span: attributes key must not contain a lone surrogate, got "\\ud83d"');
    const shared = { text: '\ud83d' };
    expect(validateSpans([span({ attributes: { left: shared, right: shared } })])).toEqual([
      span({ attributes: { left: shared, right: shared } }),
    ]);
  });

  it('copies null-prototype and other-realm JSON objects without changing special keys', () => {
    const attributes = runInNewContext(
      'JSON.parse(\'{"__proto__":{"x":1},"constructor":false}\')',
    ) as SpanAttributes;
    expect(validateSpans([span({ attributes })])[0]?.attributes).toEqual(attributes);
    const plain = Object.assign(Object.create(null), span({ attributes: Object.create(null) }));
    expect(validateSpans([plain])).toEqual([span()]);
  });

  it('accepts prototype-like ids and keeps constructor attributes as data', () => {
    const list = validateSpans([
      span({ spanId: '__proto__', attributes: { constructor: 'data' } }),
      span({ spanId: 'child', parentSpanId: '__proto__' }),
    ]);
    const { constructor: recordedConstructor } = list[0]?.attributes ?? {};
    expect(recordedConstructor).toBe('data');
    expect(list[1]?.parentSpanId).toBe('__proto__');
  });
});

describe('toolCalls flags', () => {
  it('tells an absent attribute from a null one', () => {
    const tool = { 'gen_ai.operation.name': 'execute_tool', 'gen_ai.tool.name': 'lookup' };
    const list = [
      span({ spanId: 'absent', attributes: tool }),
      span({
        spanId: 'null',
        attributes: {
          ...tool,
          'gen_ai.tool.call.arguments': null,
          'gen_ai.tool.call.result': null,
        },
      }),
    ];
    expect(
      toolCallsOf(list).map(({ hasArguments, hasResult }) => [hasArguments, hasResult]),
    ).toEqual([
      [false, false],
      [true, true],
    ]);
  });
});

describe('span projections', () => {
  it('keeps malformed semantic attributes and missing values as null, without changing positions', () => {
    const list = [
      span({ attributes: { 'gen_ai.operation.name': 'invoke_agent' } }),
      span({
        spanId: 'two',
        status: 'error',
        attributes: { 'gen_ai.operation.name': 'execute_tool', 'gen_ai.tool.name': 4 },
      }),
      span({
        spanId: 'three',
        attributes: {
          'gen_ai.operation.name': 'execute_tool',
          'gen_ai.tool.name': '',
          'gen_ai.tool.call.arguments': false,
          'gen_ai.tool.call.result': 0,
        },
      }),
      span({
        spanId: 'four',
        name: 'generated',
        attributes: { 'gen_ai.operation.name': 'generate_content', 'gen_ai.request.model': 1 },
      }),
      span({
        spanId: 'five',
        attributes: { 'gen_ai.operation.name': 'chat', 'gen_ai.request.model': '' },
      }),
    ];
    expect(toolCallsOf(list)).toEqual([
      {
        name: null,
        arguments: null,
        hasArguments: false,
        result: null,
        hasResult: false,
        spanId: 'two',
        index: 1,
        error: true,
      },
      {
        name: '',
        arguments: false,
        hasArguments: true,
        result: 0,
        hasResult: true,
        spanId: 'three',
        index: 2,
      },
    ]);
    expect(modelCallsOf(list)).toEqual([
      { name: 'generated', model: null, spanId: 'four', index: 3 },
      { name: 'chat', model: '', spanId: 'five', index: 4 },
    ]);
    expect(toolCallsOf([])).toEqual([]);
    expect(modelCallsOf([])).toEqual([]);
  });
});

describe.each(forms)('%s span recording', (form) => {
  it.each(['deep', 'cycle'] as const)(
    'refuses %s attributes without partially appending',
    async (kind) => {
      const reporter = memoryReporter();
      const cyclic: { self?: unknown } = {};
      cyclic.self = cyclic;
      await record(
        form,
        (_input, ctx) => {
          const value = kind === 'deep' ? nested(10_000, 'objects') : cyclic;
          const error = caught(() => ctx.span(span({ attributes: { value } as SpanAttributes })));
          expect(isMisuse(error)).toBe(true);
          expect(error.message).toMatch(
            kind === 'deep' ? /exceed 500 JSON levels/ : /must be a JSON value/,
          );
          expect(ctx.spans).toEqual([]);
          return 'answer';
        },
        [reporter],
      );
      expect(reporter.events.find((event) => event.type === 'TrialCompleted')?.outcome).toBe(
        'pass',
      );
    },
  );

  it.each([false, true])(
    'supplies an isolated scorer span list on every trial; recorded=%s',
    async (recorded) => {
      const views: (readonly Span[])[] = [];
      const task: Task<string, string> = (_input, ctx) => {
        expect(ctx.spans).toEqual([]);
        if (recorded) ctx.span(span());
        return 'answer';
      };
      const scorer: Scorer<string, string> = {
        name: 'spans',
        version: '1',
        score: ({ ctx, spans, output }) => {
          expect(spans).toBe(ctx.spans);
          expect(spans).toEqual(recorded ? [span()] : []);
          expect(output).toBe('answer');
          views.push(ctx.spans);
          return { value: 1, pass: true };
        },
      };
      if (form === 'definition') {
        const result = await runEval({
          name: 'agent',
          dataset: {
            cases: [
              { id: 'first', input: 'one' },
              { id: 'second', input: 'two' },
            ],
          },
          task,
          trials: 2,
          scorers: [scorer],
        });
        expect(result.summary.ok).toBe(true);
      } else {
        const suite = createTestSuite('agent', { task, trials: 2 }, (evalIt) => {
          for (const name of ['first', 'second']) {
            evalIt(name, async (ctx) => {
              await ctx.score(scorer, await ctx.run(name));
            });
          }
        });
        for (const test of isolatedTests(suite))
          expect(await test.run()).toMatchObject({ status: 'pass' });
        await suite.close();
      }
      expect(views).toHaveLength(4);
      expect(new Set(views).size).toBe(4);
    },
  );

  it('snapshots the input and exposes a live read-only view at every depth', async () => {
    const reporter = memoryReporter();
    const nestedInput = { list: ['original'] };
    const input = span({ attributes: { nested: nestedInput } });
    await record(
      form,
      (_input, ctx) => {
        const view = ctx.spans;
        expect(view).toEqual([]);
        ctx.span(input);
        input.name = 'changed';
        nestedInput.list[0] = 'changed';
        expect(view).toEqual([span({ attributes: { nested: { list: ['original'] } } })]);
        // Exercise JavaScript mutations of the read-only TypeScript view.
        const mutableView = view as Span[];
        expect(() => mutableView.push(span())).toThrow(TypeError);
        expect(Reflect.set(view[0] as Span, 'name', 'changed')).toBe(false);
        const attributes = view[0]?.attributes;
        expect(Reflect.set(attributes ?? {}, 'added', 1)).toBe(false);
        expect(Reflect.deleteProperty(view, '0')).toBe(false);
        expect(Reflect.defineProperty(view, '0', { value: span() })).toBe(false);
        expect(Reflect.setPrototypeOf(view, null)).toBe(false);
        expect(Reflect.preventExtensions(view)).toBe(false);
        const { nested: nestedSnapshot } = attributes ?? {};
        if (
          nestedSnapshot === null ||
          typeof nestedSnapshot !== 'object' ||
          !('list' in nestedSnapshot)
        ) {
          throw new Error('the nested span snapshot is missing');
        }
        const { list: snapshotList } = nestedSnapshot;
        if (!Array.isArray(snapshotList)) throw new Error('the nested snapshot list is missing');
        expect(() => snapshotList.push('changed')).toThrow(TypeError);
        ctx.span(span({ spanId: 'two' }));
        expect(view).toHaveLength(2);
        return 'answer';
      },
      [reporter],
    );
    const trial = reporter.events.find((event) => event.type === 'TrialCompleted');
    expect(trial?.outcome).toBe('pass');
    expect(trial?.spans?.[0]?.name).toBe('chat');
    expect(trial?.spans?.[0]?.attributes).toEqual({ nested: { list: ['original'] } });
  });

  it('does not partially append or reserve an id after validation fails', async () => {
    const reporter = memoryReporter();
    await record(
      form,
      (_input, ctx) => {
        ctx.span(span());
        expect(() => ctx.span(span({ spanId: 'two', start: 2, end: 1 }))).toThrow(TypeError);
        expect(ctx.spans).toEqual([span()]);
        ctx.span(span({ spanId: 'two' }));
        return 'answer';
      },
      [reporter],
    );
    expect(reporter.events.find((event) => event.type === 'TrialCompleted')?.spans).toEqual([
      span(),
      span({ spanId: 'two' }),
    ]);
  });

  it('omits spans when none were recorded, and does not infer usage from span attributes', async () => {
    const empty = memoryReporter();
    await record(form, () => 'answer', [empty]);
    expect(empty.events.find((event) => event.type === 'TrialCompleted')).not.toHaveProperty(
      'spans',
    );
    const reporter = memoryReporter();
    await record(
      form,
      (_input, ctx) => {
        ctx.span(span({ attributes: { 'gen_ai.usage.input_tokens': 1000 } }));
        return 'answer';
      },
      [reporter],
    );
    expect(reporter.events.find((event) => event.type === 'TrialCompleted')).not.toHaveProperty(
      'usage',
    );
    expect(reporter.events.find((event) => event.type === 'RunCompleted')?.summary.usage).toEqual({
      inputTokens: 0,
      outputTokens: 0,
    });
  });

  it.each(['pass', 'error'] as const)(
    'ignores calls after a trial ends in %s without reading their input',
    async (outcome) => {
      const reporter = memoryReporter();
      let saved: TrialContext | undefined;
      await record(
        form,
        (_input, ctx) => {
          saved = ctx;
          ctx.span(span());
          if (outcome === 'error') throw infrastructureError('offline');
          return 'answer';
        },
        [reporter],
      );
      let reads = 0;
      const late = {
        get name() {
          reads++;
          throw new Error('must not read after end');
        },
      };
      saved?.span(late as unknown as Span);
      saved?.span(span({ spanId: 'late' }));
      expect(reads).toBe(0);
      expect(saved?.spans).toEqual([span()]);
      const trial = reporter.events.find((event) => event.type === 'TrialCompleted');
      expect(trial?.outcome).toBe(outcome);
      expect(trial?.spans).toEqual([span()]);
    },
  );

  it('ignores the task that resumes after its timeout', { timeout: 5_000 }, async () => {
    const reporter = memoryReporter();
    const release = Promise.withResolvers<void>();
    const timeoutMs = 1;
    let resumed = false;
    let reads = 0;
    // Hold the clock until the task starts. The test form requires a real wake timer.
    vi.useFakeTimers({ toFake: ['performance'] });
    onTestFinished(() => {
      // Let an outstanding trial expire even if it never entered the task.
      vi.advanceTimersByTime(timeoutMs + 1);
      vi.useRealTimers();
    });
    await record(
      form,
      async (_input, ctx) => {
        ctx.span(span());
        vi.advanceTimersByTime(timeoutMs + 1);
        await release.promise;
        ctx.span({
          get name() {
            reads++;
            return '';
          },
        } as Span);
        resumed = true;
        return 'answer';
      },
      [reporter],
      timeoutMs,
    );
    release.resolve();
    // The task awaited the latch first, so its continuation runs before this one.
    await release.promise;
    expect(resumed, 'task did not finish its late span call').toBe(true);
    expect(reads).toBe(0);
    const trial = reporter.events.find((event) => event.type === 'TrialCompleted');
    expect(trial?.outcome).toBe('error');
    expect(trial?.error?.name).toBe('TimeoutError');
    expect(trial?.spans).toEqual([span()]);
  });

  it.each(['fixtures', 'depth', 'error'] as const)(
    'round-trips %s spans through JSON Lines and readRuns',
    async (kind) => {
      const spans =
        kind === 'depth'
          ? [span({ attributes: { nested: nested(496, 'arrays') } as SpanAttributes })]
          : valid;
      const dir = await mkdtemp(join(tmpdir(), 'evalmany-spans-'));
      onTestFinished(() => rm(dir, { recursive: true, force: true }));
      const file = join(dir, 'spans.jsonl');
      const lines: string[] = [];
      await record(
        form,
        (_input, ctx) => {
          for (const item of spans) ctx.span(item);
          if (kind === 'error') throw infrastructureError('offline');
          return 'answer';
        },
        [
          jsonlSink({
            write(line) {
              lines.push(line);
            },
          }),
        ],
      );
      const events = lines.map((line) => JSON.parse(line) as EvalmanyEvent);
      for (const event of events) assertValidEvent(event);
      expect(events.find((event) => event.type === 'TrialCompleted')?.spans).toEqual(spans);
      expect(events.find((event) => event.type === 'TrialCompleted')?.outcome).toBe(
        kind === 'error' ? 'error' : 'pass',
      );
      await writeFile(file, lines.join(''));
      const found = [];
      for await (const item of readRuns([file])) found.push(item);
      expect(found).toHaveLength(1);
      expect(found[0]?.problems).toEqual([]);
      expect(found[0]?.runs[0]?.complete).toBe(true);
      const returnedTrial = found[0]?.runs[0]?.events.find(
        (event) => event.type === 'TrialCompleted',
      );
      expect(returnedTrial?.['spans']).toEqual(spans);
    },
  );
});
