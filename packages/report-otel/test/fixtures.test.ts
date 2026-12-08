import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  type ReadableSpan,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import type { TrialkitEvent } from '@trialkit/core';
import { describe, expect, it, vi } from 'vitest';
import { type OtelTracer, otelReporter } from '../src/index.js';

// The events and the spans of spec/fixtures/otel-export are the ones that the Python tests read:
// both reporters export the same spans for the same events.
const FIXTURES = fileURLToPath(new URL('../../../spec/fixtures/otel-export/', import.meta.url));
const { otelExport: NAMES } = JSON.parse(
  readFileSync(new URL('../../../spec/fixtures/reporter-fixtures.json', import.meta.url), 'utf8'),
) as { otelExport: string[] };

interface Attributes {
  [key: string]: unknown;
}

/** A span as a fixture writes it. Times are epoch nanoseconds as text: a JSON number cannot hold them. */
interface FixtureSpan {
  name: string;
  /** The names of the ancestors, from the root; `null` for a span with no parent. */
  parent: string[] | null;
  startNs: string;
  endNs: string;
  attributes: Attributes;
  events: { name: string; timeNs: string; attributes: Attributes }[];
  status: { code: 'UNSET' | 'OK' | 'ERROR'; message?: string };
}

interface Fixture {
  genAi: boolean;
  spans: FixtureSpan[];
}

const NANOSECONDS_PER_SECOND = 1_000_000_000n;
const STATUS_CODES = ['UNSET', 'OK', 'ERROR'] as const;

function readFixture(name: string): Fixture {
  return JSON.parse(readFileSync(join(FIXTURES, `${name}.spans.json`), 'utf8')) as Fixture;
}

function eventsOf(name: string): TrialkitEvent[] {
  return readFileSync(join(FIXTURES, `${name}.events.jsonl`), 'utf8')
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line));
}

/** Epoch nanoseconds as text, from an OpenTelemetry time of seconds and nanoseconds. */
function nanoseconds(time: readonly [number, number]): string {
  return String(BigInt(time[0]) * NANOSECONDS_PER_SECOND + BigInt(time[1]));
}

/** The finished spans as fixtures write them, in the order in which they ended. */
function fixtureSpans(spans: readonly ReadableSpan[]): FixtureSpan[] {
  const byId = new Map(spans.map((span) => [span.spanContext().spanId, span]));
  const ancestors = (span: ReadableSpan): string[] => {
    const parentId = span.parentSpanContext?.spanId;
    const parent = parentId === undefined ? undefined : byId.get(parentId);
    return parent === undefined ? [] : [...ancestors(parent), parent.name];
  };
  return spans.map((span) => {
    const code = STATUS_CODES[span.status.code] ?? 'UNSET';
    const path = ancestors(span);
    return {
      name: span.name,
      parent: path.length === 0 ? null : path,
      startNs: nanoseconds(span.startTime),
      endNs: nanoseconds(span.endTime),
      attributes: { ...span.attributes },
      events: span.events.map((event) => ({
        name: event.name,
        timeNs: nanoseconds(event.time),
        attributes: { ...event.attributes },
      })),
      status: span.status.message === undefined ? { code } : { code, message: span.status.message },
    };
  });
}

async function exported(events: readonly TrialkitEvent[], genAi: boolean): Promise<FixtureSpan[]> {
  const exporter = new InMemorySpanExporter();
  const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
  try {
    const reporter = otelReporter({ tracer: provider.getTracer('fixture'), genAi });
    for (const event of events) await reporter.onEvent(event);
    // Spans are exported when they end; forceFlush waits for the export to finish.
    await provider.forceFlush();
    return fixtureSpans(exporter.getFinishedSpans());
  } finally {
    await provider.shutdown();
  }
}

describe('the shared OpenTelemetry export fixtures', () => {
  it.each(['.events.jsonl', '.spans.json'])('matches the inventory for %s', (suffix) => {
    const names = readdirSync(FIXTURES)
      .filter((file) => file.endsWith(suffix))
      .map((file) => file.slice(0, -suffix.length))
      .sort();
    expect(names).toEqual(NAMES);
  });

  it.each(NAMES)('exports the spans of %s in both modes', async (name) => {
    const fixture = readFixture(name);
    const events = eventsOf(name);
    const plain = await exported(events, false);
    const rich = await exported(events, true);
    const spans = fixture.genAi ? rich : plain;
    expect(spans).toEqual(fixture.spans);

    // A span names its parent by the names of its ancestors: two spans must not share a path.
    const paths = spans.map((span) => JSON.stringify([...(span.parent ?? []), span.name]));
    expect(new Set(paths).size).toBe(paths.length);
    for (const span of spans) {
      if (span.parent !== null) expect(paths).toContain(JSON.stringify(span.parent));
    }

    const withoutAttributes = (result: FixtureSpan[]) =>
      result.map((span) => ({ ...span, attributes: {} }));
    expect(withoutAttributes(rich)).toEqual(withoutAttributes(plain));
    for (const [index, span] of plain.entries()) {
      expect(rich[index]?.attributes).toMatchObject(span.attributes);
    }
  });

  it('hands the tracer an end that is no earlier than the start, whatever the tracer does', async () => {
    const provider = new BasicTracerProvider();
    try {
      const sdk: OtelTracer = provider.getTracer('fixture');
      const spans: { name: string; start: number; end: number }[] = [];
      const tracer: OtelTracer = {
        startSpan(...args) {
          const span = sdk.startSpan(...args);
          const end = span.end.bind(span);
          span.end = (time) => {
            spans.push({ name: args[0], start: Number(args[1]?.startTime), end: Number(time) });
            end(time);
          };
          return span;
        },
      };
      const reporter = otelReporter({ tracer });
      for (const event of eventsOf('timestamp-spellings')) await reporter.onEvent(event);
      const backwards = spans.find((span) => span.name === 'trialkit.run backwards');
      expect(backwards?.end).toBe(backwards?.start);
      for (const span of spans) expect(span.end).toBeGreaterThanOrEqual(span.start);
    } finally {
      await provider.shutdown();
    }
  });

  it('shuts down its provider if export fails', async () => {
    const failure = new Error('flush failed');
    const flush = vi
      .spyOn(BasicTracerProvider.prototype, 'forceFlush')
      .mockRejectedValueOnce(failure);
    const shutdown = vi.spyOn(BasicTracerProvider.prototype, 'shutdown');
    try {
      await expect(exported([], false)).rejects.toBe(failure);
      expect(shutdown).toHaveBeenCalledOnce();
    } finally {
      shutdown.mockRestore();
      flush.mockRestore();
    }
  });
});
