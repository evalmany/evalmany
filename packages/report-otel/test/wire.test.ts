import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  type ReadableSpan,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import type { TrialkitEvent } from '@trialkit/core';
import { expect, it } from 'vitest';
import { otelReporter } from '../src/index.js';

// Use the protobuf serializer of the installed official exporter, not a JSON approximation.
const require = createRequire(import.meta.url);
const exporterRequire = createRequire(require.resolve('@opentelemetry/exporter-trace-otlp-proto'));
const { ProtobufTraceSerializer } = exporterRequire('@opentelemetry/otlp-transformer') as {
  ProtobufTraceSerializer: { serializeRequest(spans: ReadableSpan[]): Uint8Array };
};

interface WireFixture {
  events: TrialkitEvent[];
  spanCount: number;
  mapped: {
    recordedName: string;
    scalar: string;
    strings: string[];
    logMessage: string;
    statusMessage: string;
    taskTraceId: string;
    runLabel: string;
  };
  wireText: string[];
}

it.each([false, true])(
  'encodes all shared wire text without losing a sibling (genAi=%s)',
  async (genAi) => {
    const fixture = JSON.parse(
      readFileSync(new URL('../../../spec/fixtures/otel-wire.json', import.meta.url), 'utf8'),
    ) as WireFixture;
    const original = JSON.stringify(fixture.events);
    const exporter = new InMemorySpanExporter();
    const provider = new BasicTracerProvider({
      spanProcessors: [new SimpleSpanProcessor(exporter)],
    });
    try {
      const reporter = otelReporter({ tracer: provider.getTracer('wire'), genAi });
      for (const event of fixture.events) await reporter.onEvent(event);
      const spans = exporter.getFinishedSpans();
      expect(spans).toHaveLength(fixture.spanCount);
      const recorded = spans.find((span) => span.attributes['scalar'] !== undefined);
      const trial = spans.find((span) => span.attributes['trialkit.trial'] !== undefined);
      const run = spans.find((span) => span.attributes['trialkit.eval'] !== undefined);
      expect({
        recordedName: recorded?.name,
        scalar: recorded?.attributes['scalar'],
        strings: recorded?.attributes['strings'],
        logMessage: trial?.events[0]?.attributes?.['trialkit.log.message'],
        statusMessage: trial?.status.message,
        taskTraceId: trial?.attributes['trialkit.task_trace_id'],
        runLabel: run?.attributes['trialkit.label.wire'],
      }).toEqual(fixture.mapped);
      const wire = Buffer.from(ProtobufTraceSerializer.serializeRequest(spans));
      // Each field has distinct text, so a dropped name, scalar, list item or event fails here.
      for (const text of fixture.wireText)
        expect(wire.includes(Buffer.from(text)), text).toBe(true);
      expect(JSON.stringify(fixture.events)).toBe(original);
    } finally {
      await provider.shutdown();
    }
  },
);

interface KeyFixture {
  name: string;
  target: 'labels' | 'scores' | 'recorded';
  keys: string[];
  error?: string;
}

const KEY_FIXTURES = JSON.parse(
  readFileSync(new URL('../../../spec/fixtures/otel-wire-keys.json', import.meta.url), 'utf8'),
) as KeyFixture[];

it.each(KEY_FIXTURES)('preserves attribute key identity: $name', async (row) => {
  const fixture = JSON.parse(
    readFileSync(new URL('../../../spec/fixtures/otel-wire.json', import.meta.url), 'utf8'),
  ) as WireFixture;
  const values = Object.fromEntries(row.keys.map((key, index) => [key, String(index)]));
  const events = fixture.events.map((event): TrialkitEvent => {
    if (row.target === 'labels' && event.type === 'RunStarted') return { ...event, labels: values };
    if (event.type !== 'TrialCompleted') return event;
    if (row.target === 'scores')
      return {
        ...event,
        scores: row.keys.map((name, index) => ({ name, version: '1', value: index, pass: false })),
      };
    if (row.target !== 'recorded') return event;
    return {
      ...event,
      spans: (event.spans ?? []).map((span, index) =>
        index === 0 ? { ...span, attributes: values } : span,
      ),
    };
  });
  const original = JSON.stringify(events);
  const exporter = new InMemorySpanExporter();
  const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
  try {
    const reporter = otelReporter({ tracer: provider.getTracer('keys') });
    let problem: unknown;
    try {
      for (const event of events) await reporter.onEvent(event);
    } catch (error) {
      problem = error;
    }
    expect(JSON.stringify(events)).toBe(original);
    if (row.error !== undefined) {
      expect(problem).toBeInstanceOf(TypeError);
      expect((problem as Error).message).toBe(row.error);
      if (row.target === 'labels') expect(exporter.getFinishedSpans()).toEqual([]);
      return;
    }
    expect(problem).toBeUndefined();
    const spans = exporter.getFinishedSpans();
    const wire = Buffer.from(ProtobufTraceSerializer.serializeRequest(spans));
    for (const [index, key] of row.keys.entries()) {
      let attribute = key;
      if (row.target === 'labels') attribute = `trialkit.label.${key}`;
      else if (row.target === 'scores') attribute = `trialkit.score.${key}.value`;
      expect(
        spans.some(
          (span) =>
            span.attributes[attribute] === (row.target === 'scores' ? index : String(index)),
        ),
      ).toBe(true);
      expect(wire.includes(Buffer.from(attribute))).toBe(true);
    }
  } finally {
    await provider.shutdown();
  }
});
