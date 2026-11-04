import { describe, expect, it } from 'vitest';
import { isMisuse } from '../src/errors.js';
import { jsonl, runEval } from '../src/index.js';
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
  originAfterStartMs: number;
  source: FixtureSpan[];
  expected: { withoutOrigin: unknown[]; withOrigin: unknown[] };
  invalid: { title: string; spans: FixtureSpan[] }[];
}

const fixture = readSpec<Fixture>('fixtures/otel-spans.json');
const TRACE_ID = '4bf92f3577b34da6a3ce929d0e0e4736';
const NANOSECONDS_PER_SECOND = 1_000_000_000n;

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

  it('keeps nonstandard and unrelated JSON-looking strings literal', () => {
    const spans = spansOf(captured(fixture.source));
    expect(spans[1]?.attributes['gen_ai.system_instructions']).toBe('NaN');
    expect(spans[5]?.attributes['gen_ai.tool.call.result']).toBe('Infinity');
    expect(spans[5]?.attributes['lookalike.json']).toBe('["do not decode"]');
  });

  it('lets the core validator reject a valid JSON exponent that decodes to infinity', () => {
    const error = caught(() =>
      spansOf([new CapturedSpan(source(1, { 'gen_ai.tool.call.arguments': '1e999' }))]),
    );
    expect(isMisuse(error)).toBe(true);
    expect(error.message).toContain('Infinity');
  });

  it.each(fixture.invalid)('rejects $title', ({ spans }) => {
    const error = caught(() => spansOf(captured(spans)));
    expect(isMisuse(error)).toBe(true);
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
          jsonl({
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
