import { describe, expect, it } from 'vitest';
import { isMisuse } from '../src/errors.js';
import { jsonlSink, runEval } from '../src/index.js';
import { type ReadableSpan, type SpanContext, spansOf } from '../src/otel.js';
import { readSpec } from './helpers.js';

interface FixtureSpan {
  name: string;
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  startNs: string;
  endNs: string;
  statusCode: number;
  ended?: boolean;
  attributes: Record<string, unknown>;
}

interface Fixture {
  originMs: number;
  originNs: string;
  originAfterStartMs: number;
  originAfterStartNs: string;
  source: FixtureSpan[];
  expected: { withoutOrigin: unknown[]; withOrigin: unknown[] };
  invalid: { title: string; spans: FixtureSpan[] }[];
  encodedAttributes: {
    title: string;
    key: string;
    arrays?: number;
    digits?: number;
    suffix?: string;
    error?: string;
    literal?: boolean;
  }[];
}

const fixture = readSpec<Fixture>('fixtures/otel-spans.json');
const TRACE_ID = '4bf92f3577b34da6a3ce929d0e0e4736';
const NANOSECONDS_PER_SECOND = 1_000_000_000n;
const invalidReasons: Record<string, string> = {
  'unfinished span': 'spansOf: readableSpans[0].ended must be true, got false',
  'invalid span id':
    'spansOf: readableSpans[0].spanContext().spanId must be a non-zero 16-digit lowercase hex string, got "not-a-span-id"',
  'end before start': 'spansOf: readableSpans[0].endTime must not precede startTime',
  'invalid status': 'spansOf: readableSpans[0].status.code must be 0, 1 or 2, got 9',
  'multiple traces':
    'spansOf: spanContext().traceId must be one trace id, got "70d8a13a4a9e12d6f86e2b2e0e5a2c1d"',
  'duplicate span ids':
    'spansOf: spanContext().spanId must be a unique span id, got "00000000000000b6"',
  'parent cycle': 'spansOf: parent spans contain a cycle',
};

function readable(): ReadableSpan {
  return {
    name: 'operation',
    spanContext: () => ({ traceId: TRACE_ID, spanId: '0000000000000001' }),
    startTime: [1, 0],
    endTime: [1, 1],
    status: { code: 1 },
    attributes: {},
    ended: true,
  };
}

/** A local processor's finished SDK-shaped span, including fields the converter must ignore. */
class CapturedSpan implements ReadableSpan {
  readonly name: string;
  readonly parentSpanContext: SpanContext | undefined;
  readonly startTime: readonly [number, number];
  readonly endTime: readonly [number, number];
  readonly status: { readonly code: number };
  readonly attributes: Record<string, unknown>;
  readonly ended: boolean;
  readonly resource = { attributes: { 'service.name': 'outside-core' } };
  readonly events = [{ name: 'ignored event' }];
  readonly links = [{ context: { traceId: TRACE_ID, spanId: '00000000000000ef' } }];
  private readonly context: SpanContext;

  constructor(sourceSpan: FixtureSpan) {
    this.name = sourceSpan.name;
    this.context = { traceId: sourceSpan.traceId, spanId: sourceSpan.spanId };
    this.parentSpanContext =
      sourceSpan.parentSpanId === undefined
        ? undefined
        : { traceId: sourceSpan.traceId, spanId: sourceSpan.parentSpanId };
    this.startTime = hrTime(sourceSpan.startNs);
    this.endTime = hrTime(sourceSpan.endNs);
    this.status = { code: sourceSpan.statusCode };
    this.attributes = structuredClone(sourceSpan.attributes);
    this.ended = sourceSpan.ended ?? true;
  }

  spanContext(): SpanContext {
    return this.context;
  }
}

function hrTime(text: string): [number, number] {
  const nanoseconds = BigInt(text);
  return [
    Number(nanoseconds / NANOSECONDS_PER_SECOND),
    Number(nanoseconds % NANOSECONDS_PER_SECOND),
  ];
}

function captured(rows: readonly FixtureSpan[]): CapturedSpan[] {
  return rows.map((row) => new CapturedSpan(structuredClone(row)));
}

function source(index: number, attributes: Record<string, unknown> = {}): FixtureSpan {
  const time = 1_700_000_000_000_000_000n + BigInt(index);
  return {
    name: `operation ${index}`,
    traceId: TRACE_ID,
    spanId: index.toString(16).padStart(16, '0'),
    startNs: time.toString(),
    endNs: (time + 1n).toString(),
    statusCode: 1,
    attributes,
  };
}

function caught(work: () => unknown): Error {
  try {
    work();
  } catch (error) {
    expect(error).toBeInstanceOf(TypeError);
    return error as Error;
  }
  throw new Error('expected spansOf to throw');
}

describe('OpenTelemetry spansOf', () => {
  it('normalizes the shared SDK fixture with and without a trial origin', () => {
    expect(spansOf(captured(fixture.source))).toEqual(fixture.expected.withoutOrigin);
    expect(spansOf(captured(fixture.source), { origin: fixture.originMs })).toEqual(
      fixture.expected.withOrigin,
    );
  });

  it('takes the origin in nanoseconds, like Python origin_ns', () => {
    expect(spansOf(captured(fixture.source), { originNs: BigInt(fixture.originNs) })).toEqual(
      fixture.expected.withOrigin,
    );
    const error = caught(() =>
      spansOf(captured(fixture.source), { originNs: BigInt(fixture.originAfterStartNs) }),
    );
    expect(error.message).toContain('origin must not be after a span start');
  });

  it('rounds a relative time once, also when the offset is 2^53 nanoseconds or more', () => {
    const span = (start: [number, number], end: [number, number]) =>
      ({ ...readable(), startTime: start, endTime: end }) as never;
    // 2^53 + 1 nanoseconds: converting to a double first would give 9007199254.740992.
    const [first] = spansOf([span([1_700_000_000, 0], [1_709_007_199, 254_740_993])], {
      originNs: 1_700_000_000_000_000_000n,
    });
    expect(first).toMatchObject({ start: 0, end: 9007199254.740993 });
  });

  it.each([
    ['a number', { originNs: 1 }, 'originNs must be a bigint >= 0'],
    ['negative', { originNs: -1n }, 'originNs must be a bigint >= 0'],
    ['with origin', { origin: 1, originNs: 1n }, 'origin and originNs must be set one at a time'],
  ])('refuses an origin in nanoseconds that is %s', (_, options, message) => {
    const error = caught(() => spansOf([], options as never));
    expect(isMisuse(error)).toBe(true);
    expect(error.message).toContain(message);
  });

  it('keeps nonstandard and unrelated JSON-looking strings literal', () => {
    const spans = spansOf(captured(fixture.source));
    expect(spans[1]?.attributes['gen_ai.system_instructions']).toBe('NaN');
    expect(spans[5]?.attributes['gen_ai.tool.call.result']).toBe('Infinity');
    expect(spans[5]?.attributes['lookalike.json']).toBe('["do not decode"]');
  });

  it.each(fixture.encodedAttributes)('handles encoded attributes: $title', (row) => {
    const text =
      row.arrays === undefined
        ? '1'.repeat(row.digits ?? 0)
        : `${'['.repeat(row.arrays)}${']'.repeat(row.arrays)}${row.suffix ?? ''}`;
    const span = new CapturedSpan(source(1, { [row.key]: text }));
    if (row.literal) {
      expect(spansOf([span])[0]?.attributes[row.key]).toBe(text);
    } else {
      const error = caught(() => spansOf([span]));
      expect(isMisuse(error)).toBe(true);
      expect(error.message).toContain(row.error);
    }
  });

  it('lets the core validator reject a valid JSON exponent that decodes to infinity', () => {
    const error = caught(() =>
      spansOf([new CapturedSpan(source(1, { 'gen_ai.tool.call.arguments': '1e999' }))]),
    );
    expect(isMisuse(error)).toBe(true);
    expect(error.message).toContain('Infinity');
  });

  it.each(fixture.invalid)('rejects $title for its specific reason', ({ title, spans }) => {
    const error = caught(() => spansOf(captured(spans)));
    expect(isMisuse(error)).toBe(true);
    expect(error.message).toBe(invalidReasons[title]);
  });

  it.each([
    ['span collection', () => spansOf(null as never), 'readableSpans must be an array'],
    ['options', () => spansOf([], null as never), 'options must be an object'],
    ['negative origin', () => spansOf([], { origin: -1 }), 'origin must be a finite number >= 0'],
    [
      'unsafe origin',
      () => spansOf([], { origin: Number.MAX_SAFE_INTEGER + 1 }),
      'origin must be a finite number with safe millisecond precision',
    ],
    ['span', () => spansOf([null as never]), 'readableSpans[0] must be a ReadableSpan'],
    [
      'spanContext function',
      () => spansOf([{ ...readable(), spanContext: 3 } as never]),
      'readableSpans[0].spanContext must be a function',
    ],
    [
      'spanContext result',
      () => spansOf([{ ...readable(), spanContext: () => null } as never]),
      'readableSpans[0].spanContext() must be a span context',
    ],
    [
      'trace id',
      () =>
        spansOf([
          { ...readable(), spanContext: () => ({ traceId: 'bad', spanId: '0000000000000001' }) },
        ]),
      'spanContext().traceId must be a non-zero 32-digit lowercase hex string',
    ],
    [
      'parent trace',
      () =>
        spansOf([
          {
            ...readable(),
            parentSpanContext: {
              traceId: '70d8a13a4a9e12d6f86e2b2e0e5a2c1d',
              spanId: '0000000000000002',
            },
          },
        ]),
      'parentSpanContext.traceId must be the span trace id',
    ],
    [
      'time pair',
      () => spansOf([{ ...readable(), startTime: [1] } as never]),
      'startTime must be an HrTime pair',
    ],
    [
      'seconds',
      () => spansOf([{ ...readable(), startTime: [-1, 0] }]),
      'startTime[0] must be a safe integer >= 0',
    ],
    [
      'nanoseconds',
      () => spansOf([{ ...readable(), startTime: [1, 1_000_000_000] }]),
      'startTime[1] must be an integer from 0 through 999999999',
    ],
    [
      'attributes',
      () => spansOf([{ ...readable(), attributes: null } as never]),
      'attributes must be an object',
    ],
    [
      'attribute key',
      () => spansOf([{ ...readable(), attributes: { [Symbol('bad')]: 1 } }]),
      'attributes key must be a string',
    ],
    [
      'status',
      () => spansOf([{ ...readable(), status: null } as never]),
      'status must be an object',
    ],
  ] as const)('rejects invalid %s with the relevant reason', (_, call, reason) => {
    const error = caught(call);
    expect(isMisuse(error)).toBe(true);
    expect(error.message).toContain(reason);
  });

  it('rejects an origin after the first source start and accepts no spans', () => {
    const error = caught(() =>
      spansOf(captured(fixture.source), { origin: fixture.originAfterStartMs }),
    );
    expect(error.message).toContain('origin must not be after a span start');
    expect(spansOf([])).toEqual([]);
  });

  it('drops only top-level undefined attributes', () => {
    const [span] = captured([fixture.source[2] as FixtureSpan]);
    if (span === undefined) throw new Error('fixture needs a model span');
    span.attributes['omitted'] = undefined;
    const [imported] = spansOf([span]);
    expect(imported?.attributes).not.toHaveProperty('omitted');
  });

  it('snapshots attributes before the source processor mutates them', () => {
    const [span] = captured([source(1, { nested: { value: 1 }, values: ['first'] })]);
    if (span === undefined) throw new Error('source span is missing');
    const [imported] = spansOf([span]);
    if (imported === undefined) throw new Error('imported span is missing');
    const nested = span.attributes['nested'] as { value: number };
    const values = span.attributes['values'] as string[];
    nested.value = 2;
    values.push('second');
    expect(imported.attributes).toEqual({ nested: { value: 1 }, values: ['first'] });
    expect(Object.isFrozen(imported.attributes)).toBe(true);
  });

  it('refuses the span after the limit before it reads that span or any later one', () => {
    let reads = 0;
    const counted = Array.from({ length: 1002 }, (_, index) => ({
      ...readable(),
      spanContext: () => ({
        traceId: TRACE_ID,
        spanId: (index + 1).toString(16).padStart(16, '0'),
      }),
      get attributes() {
        reads++;
        return {};
      },
    }));

    expect(caught(() => spansOf(counted)).message).toBe(
      'spansOf: spans length must be at most 1000, got 1001',
    );
    expect(reads).toBe(1000);
  });

  it('keeps core count, byte and depth limits after conversion', () => {
    const tooMany = Array.from({ length: 1001 }, (_, index) => new CapturedSpan(source(index + 1)));
    expect(caught(() => spansOf(tooMany)).message).toContain('at most 1000');

    expect(
      caught(() => spansOf([new CapturedSpan(source(1, { text: 'x'.repeat(1_048_576) }))])).message,
    ).toContain('1048576');

    let nested: unknown = [];
    for (let level = 1; level < 497; level++) nested = [nested];
    expect(caught(() => spansOf([new CapturedSpan(source(1, { nested }))])).message).toContain(
      'attributes exceed 500 JSON levels',
    );
  });

  it('records imported spans through ctx.span and preserves them in JSON Lines', async () => {
    const lines: string[] = [];
    const result = await runEval(
      {
        name: 'otel-import',
        dataset: { cases: [{ id: 'only', input: 'question' }] },
        task: (_input, ctx) => {
          for (const span of spansOf(captured(fixture.source), { origin: fixture.originMs })) {
            ctx.span(span);
          }
          return 'answer';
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
    expect(result.cases[0]?.trials[0]?.spans).toEqual(fixture.expected.withOrigin);
    const completed = lines
      .map((line) => JSON.parse(line) as { type: string; spans?: unknown })
      .find(({ type }) => type === 'TrialCompleted');
    expect(completed?.spans).toEqual(fixture.expected.withOrigin);
  });
});
