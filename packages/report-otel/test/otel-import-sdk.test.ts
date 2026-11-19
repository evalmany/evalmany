import { readFileSync } from 'node:fs';
import {
  type Attributes,
  ROOT_CONTEXT,
  SpanStatusCode,
  TraceFlags,
  type Tracer,
  trace,
} from '@opentelemetry/api';
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  type ReadableSpan as ReadableSpan212,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import { jsonlSink, runEval, type Span } from '@trialkit/core';
import { spansOf } from '@trialkit/core/otel';
import {
  BasicTracerProvider as BasicTracerProvider28,
  InMemorySpanExporter as InMemorySpanExporter28,
  type ReadableSpan as ReadableSpan28,
  SimpleSpanProcessor as SimpleSpanProcessor28,
} from 'otel-sdk-2.8';
import { describe, expect, it } from 'vitest';

interface FixtureSpan {
  name: string;
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  startNs: string;
  endNs: string;
  statusCode: number;
  attributes: Record<string, unknown>;
}

interface Fixture {
  originMs: number;
  source: FixtureSpan[];
  expected: { withoutOrigin: unknown[]; withOrigin: unknown[] };
}

const fixture = JSON.parse(
  readFileSync(new URL('../../../spec/fixtures/otel-spans.json', import.meta.url), 'utf8'),
) as Fixture;

const NANOSECONDS_PER_SECOND = 1_000_000_000n;

function hrTime(text: string): [number, number] {
  const nanoseconds = BigInt(text);
  return [
    Number(nanoseconds / NANOSECONDS_PER_SECOND),
    Number(nanoseconds % NANOSECONDS_PER_SECOND),
  ];
}

/** Returns the fixture trace id and span ids in source order, one span id per started span. */
function fixtureIds(): { generateTraceId(): string; generateSpanId(): string } {
  const traceId = fixture.source[0]?.traceId;
  if (traceId === undefined) throw new Error('otel fixture has no source span');
  const spanIds = fixture.source.map((span) => span.spanId);
  return {
    generateTraceId: () => traceId,
    generateSpanId: () => {
      const spanId = spanIds.shift();
      if (spanId === undefined) throw new Error('otel fixture id generator ran out of span ids');
      return spanId;
    },
  };
}

function sdkAttributes(value: Record<string, unknown>): Attributes {
  const attributes: Attributes = {};
  for (const [key, raw] of Object.entries(value)) {
    if (typeof raw === 'string' || typeof raw === 'number' || typeof raw === 'boolean') {
      attributes[key] = raw;
    } else {
      throw new Error(`otel fixture attribute ${key} is not an SDK attribute value`);
    }
  }
  return attributes;
}

/**
 * Starts and ends each fixture span in source order. Parents are `setSpanContext` ids, including
 * the external parent that is not itself a span, so the finished list is still child-before-parent.
 */
function record(tracer: Tracer): void {
  const traceId = fixture.source[0]?.traceId;
  if (traceId === undefined) throw new Error('otel fixture has no source span');
  for (const source of fixture.source) {
    const parent =
      source.parentSpanId === undefined
        ? ROOT_CONTEXT
        : trace.setSpanContext(ROOT_CONTEXT, {
            traceId,
            spanId: source.parentSpanId,
            traceFlags: TraceFlags.SAMPLED,
          });
    const span = tracer.startSpan(
      source.name,
      { startTime: hrTime(source.startNs), attributes: sdkAttributes(source.attributes) },
      parent,
    );
    if (source.statusCode === SpanStatusCode.OK) span.setStatus({ code: SpanStatusCode.OK });
    if (source.statusCode === SpanStatusCode.ERROR) span.setStatus({ code: SpanStatusCode.ERROR });
    span.end(hrTime(source.endNs));
  }
}

async function expectJsonl(imported: readonly Span[]): Promise<void> {
  const lines: string[] = [];
  const result = await runEval(
    {
      name: 'otel-sdk-import',
      dataset: { cases: [{ id: 'only', input: 'question' }] },
      task: (_input, ctx) => {
        for (const span of imported) ctx.span(span);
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
    .find((event) => event.type === 'TrialCompleted');
  expect(completed?.spans).toEqual(fixture.expected.withOrigin);
}

async function capture212(): Promise<ReadableSpan212[]> {
  const exporter = new InMemorySpanExporter();
  const provider = new BasicTracerProvider({
    idGenerator: fixtureIds(),
    spanProcessors: [new SimpleSpanProcessor(exporter)],
  });
  try {
    record(provider.getTracer('trialkit-otel-import'));
    await provider.forceFlush();
    return exporter.getFinishedSpans().slice();
  } finally {
    await provider.shutdown();
  }
}

async function capture28(): Promise<ReadableSpan28[]> {
  const exporter = new InMemorySpanExporter28();
  const provider = new BasicTracerProvider28({
    idGenerator: fixtureIds(),
    spanProcessors: [new SimpleSpanProcessor28(exporter)],
  });
  try {
    record(provider.getTracer('trialkit-otel-import'));
    await provider.forceFlush();
    return exporter.getFinishedSpans().slice();
  } finally {
    await provider.shutdown();
  }
}

describe('real OpenTelemetry SDK 2.12.0', () => {
  it('imports the shared fixture and persists it to JSONL', async () => {
    const spans = await capture212();
    expect(spans.map((span) => span.name)).toEqual(fixture.source.map((span) => span.name));
    const imported = spansOf(spans, { origin: fixture.originMs });
    expect(spansOf(spans)).toEqual(fixture.expected.withoutOrigin);
    expect(imported).toEqual(fixture.expected.withOrigin);
    await expectJsonl(imported);
  });
});

describe('real OpenTelemetry SDK 2.8.0', () => {
  it('imports the shared fixture and persists it to JSONL', async () => {
    const spans = await capture28();
    expect(spans.map((span) => span.name)).toEqual(fixture.source.map((span) => span.name));
    const imported = spansOf(spans, { origin: fixture.originMs });
    expect(spansOf(spans)).toEqual(fixture.expected.withoutOrigin);
    expect(imported).toEqual(fixture.expected.withOrigin);
    await expectJsonl(imported);
  });
});
