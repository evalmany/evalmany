import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { SpanStatusCode } from '@opentelemetry/api';
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  type ReadableSpan,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import type { TrialkitEvent } from '@trialkit/core';
import { expect, it } from 'vitest';
import { type OtelTracer, otelReporter } from '../src/index.js';

const STATUS = ['UNSET', 'OK', 'ERROR'];
const TRIAL = 'trialkit.trial case � 😀 #1';
const OWNERS = {
  labels: 'trialkit.run wire � 😀',
  scores: TRIAL,
  recorded: 'recorded � 😀',
};

interface WireFixture {
  events: TrialkitEvent[];
  usageCases: {
    name: string;
    usage?: { inputTokens: number | null; outputTokens: number | null } | null;
    tokens: Partial<Record<'input' | 'output', number>>;
  }[];
  timestampCases: TimestampFixture[];
  spans: Record<
    string,
    {
      attributes: Record<string, unknown>;
      genAiAttributes?: Record<string, unknown>;
      status: { code: string; message?: string };
      events: { name: string; attributes: Record<string, unknown> }[];
    }
  >;
}

interface TimestampFixture {
  name: string;
  time?: string;
  terminalTime?: string;
  start: number;
  end: number;
  logOffset?: number;
  startNs?: string;
  endNs?: string;
  errorAt?: string;
}

const WIRE = JSON.parse(
  readFileSync(new URL('../../../spec/fixtures/otel-wire.json', import.meta.url), 'utf8'),
) as WireFixture;

const require = createRequire(import.meta.url);
const { ProtobufTraceSerializer } = createRequire(
  require.resolve('@opentelemetry/exporter-trace-otlp-proto'),
)('@opentelemetry/otlp-transformer') as {
  ProtobufTraceSerializer: { serializeRequest(spans: ReadableSpan[]): Uint8Array };
};

function timestampEvents(row: TimestampFixture): TrialkitEvent[] {
  if (row.terminalTime !== undefined)
    return WIRE.events.flatMap<TrialkitEvent>((event) => {
      switch (event.type) {
        case 'RunStarted':
        case 'CaseStarted':
          return [event];
        case 'TrialStarted':
          return [{ ...event, time: row.time ?? event.time }];
        case 'RunCompleted':
          return [{ ...event, time: row.terminalTime ?? event.time }];
        default:
          return [];
      }
    });
  return WIRE.events.map((source) => {
    const event = { ...source, time: row.time ?? source.time };
    if (event.type === 'AttachmentAdded')
      return { ...event, value: { sequence: 1, offsetMs: row.logOffset ?? 0, message: 'wire' } };
    if (event.type === 'TrialCompleted')
      return {
        ...event,
        spans: [
          { name: 'ordinary', spanId: 'ordinary', status: 'ok', attributes: {} },
          {
            name: 'candidate',
            spanId: 'candidate',
            status: 'ok',
            start: row.start,
            end: row.end,
            attributes: {},
          },
        ],
      };
    return event;
  });
}

function nanos([seconds, remainder]: [number, number]): string {
  return (BigInt(seconds) * 1_000_000_000n + BigInt(remainder)).toString();
}

it.each(WIRE.timestampCases)('keeps the OTLP batch encodable: $name', async (row) => {
  const exporter = new InMemorySpanExporter();
  const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
  try {
    const reporter = otelReporter({ tracer: provider.getTracer('timestamps') });
    const deliver = async () => {
      for (const event of timestampEvents(row)) await reporter.onEvent(event);
    };
    if (row.errorAt === undefined) await deliver();
    else await expect(deliver()).rejects.toThrow(new RegExp(`${row.errorAt}.*OTLP uint64`));

    const spans = exporter.getFinishedSpans();
    expect(ProtobufTraceSerializer.serializeRequest(spans).byteLength).toBeGreaterThan(0);
    if (row.terminalTime !== undefined) {
      expect(spans.map((span) => span.name)).toEqual([
        TRIAL,
        'trialkit.case case � 😀',
        OWNERS.labels,
      ]);
      for (const span of spans) {
        expect(span.status.code).toBe(SpanStatusCode.ERROR);
        expect(nanos(span.endTime)).toBe(nanos(span.startTime));
      }
      return;
    }
    if (row.errorAt !== 'trial log offsetMs') {
      const siblings = spans.filter((span) => span.name === 'ordinary');
      expect(siblings).toHaveLength(1);
      const startTime = siblings[0]?.startTime;
      expect(startTime && nanos(startTime)).toBe(
        (BigInt(Date.parse(row.time ?? '2026-10-31T12:00:00.020Z')) * 1_000_000n).toString(),
      );
    }
    const candidate = spans.find((span) => span.name === 'candidate');
    if (row.errorAt === undefined) {
      expect(candidate && nanos(candidate.startTime)).toBe(row.startNs);
      expect(candidate && nanos(candidate.endTime)).toBe(row.endNs);
      const trial = spans.find((span) => span.name === TRIAL);
      expect(trial?.events.map((event) => nanos(event.time))).toEqual([row.endNs]);
    } else if (row.errorAt !== 'event time') {
      expect(candidate).toBeUndefined();
    }
  } finally {
    await provider.shutdown();
  }
});

const usageModes = WIRE.usageCases.flatMap((row) =>
  [false, true].map((genAi) => ({ ...row, genAi })),
);

it.each(usageModes)('maps $name usage before serialization (genAi=$genAi)', async (row) => {
  const { genAi, tokens, usage } = row;
  const inputs =
    usage === undefined
      ? WIRE.events
      : WIRE.events.map((event) =>
          event.type === 'TrialCompleted' ? ({ ...event, usage } as TrialkitEvent) : event,
        );
  const original = JSON.stringify(inputs);
  const expectedTokens: Record<string, number> = {};
  for (const [key, value] of Object.entries(tokens)) {
    expectedTokens[`trialkit.tokens.${key}`] = value;
    if (genAi) expectedTokens[`gen_ai.usage.${key}_tokens`] = value;
  }
  const exporter = new InMemorySpanExporter();
  const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
  try {
    const sdk: OtelTracer = provider.getTracer('wire');
    const tokenWrites: Record<string, unknown> = {};
    const tracer: OtelTracer = {
      startSpan(...args) {
        const span = sdk.startSpan(...args);
        if (args[0] === TRIAL) {
          const setAttribute = span.setAttribute.bind(span);
          span.setAttribute = (key, value) => {
            if (key.startsWith('trialkit.tokens.') || key.startsWith('gen_ai.usage.'))
              tokenWrites[key] = value;
            setAttribute(key, value);
          };
        }
        return span;
      },
    };
    const reporter = otelReporter({ tracer, genAi });
    for (const event of inputs) await reporter.onEvent(event);
    expect(tokenWrites).toStrictEqual(expectedTokens);
    const spans = exporter.getFinishedSpans();
    const expected = Object.fromEntries(
      Object.entries(WIRE.spans).map(([name, { attributes, genAiAttributes, status, events }]) => [
        name,
        {
          attributes: {
            ...attributes,
            ...(genAi && genAiAttributes),
            ...(name === TRIAL && expectedTokens),
          },
          status,
          events,
        },
      ]),
    );
    expect(spans).toHaveLength(Object.keys(expected).length);
    expect(
      Object.fromEntries(
        spans.map(({ name, attributes, events, status }) => [
          name,
          {
            attributes,
            events: events.map((event) => ({ name: event.name, attributes: event.attributes })),
            status: {
              code: STATUS[status.code],
              ...(status.message !== undefined && { message: status.message }),
            },
          },
        ]),
      ),
    ).toEqual(expected);
    expect(JSON.stringify(inputs)).toBe(original);
  } finally {
    await provider.shutdown();
  }
});

interface KeyFixture {
  name: string;
  target: 'labels' | 'scores' | 'recorded';
  keys: string[];
  error?: string;
  typescriptError?: string;
}

const KEY_FIXTURES = JSON.parse(
  readFileSync(new URL('../../../spec/fixtures/otel-wire-keys.json', import.meta.url), 'utf8'),
) as KeyFixture[];

function eventsWithKeys(row: KeyFixture): TrialkitEvent[] {
  const values = Object.fromEntries(row.keys.map((key, index) => [key, String(index)]));
  return WIRE.events.map((event): TrialkitEvent => {
    if (row.target === 'labels' && event.type === 'RunStarted') return { ...event, labels: values };
    if (event.type !== 'TrialCompleted') return event;
    if (row.target === 'scores') {
      const { error, ...rest } = event;
      return {
        ...rest,
        outcome: 'pass',
        usage: { inputTokens: 2, outputTokens: 3 },
        scores: row.keys.map((name, index) => ({ name, version: '1', value: index, pass: true })),
      };
    }
    if (row.target !== 'recorded') return event;
    return {
      ...event,
      spans: (event.spans ?? []).map((span, index) =>
        index === 0 ? { ...span, attributes: values } : span,
      ),
    };
  });
}

function expectStartOnly(span: ReadableSpan | undefined, error: string, genAi: boolean): void {
  expect(span?.status).toEqual({
    code: SpanStatusCode.ERROR,
    message: `reporter stopped: ${error}`,
  });
  expect(span?.attributes).toEqual({
    'trialkit.case_id': 'case � 😀',
    'trialkit.trial': 1,
    ...(genAi && { 'gen_ai.operation.name': 'invoke_agent' }),
  });
  expect(span?.events.map(({ name, attributes }) => ({ name, attributes }))).toEqual(
    WIRE.spans[TRIAL]?.events,
  );
}

function expectOwnedKeys(span: ReadableSpan | undefined, { keys, target }: KeyFixture): void {
  for (const [index, key] of keys.entries()) {
    let attribute = key;
    if (target === 'labels') attribute = `trialkit.label.${key}`;
    else if (target === 'scores') attribute = `trialkit.score.${key}.value`;
    expect(span?.attributes[attribute]).toBe(target === 'scores' ? index : String(index));
  }
}

const keyModes = KEY_FIXTURES.flatMap((row) => [false, true].map((genAi) => ({ ...row, genAi })));

it.each(keyModes)('preserves $name (genAi=$genAi)', async (row) => {
  const events = eventsWithKeys(row);
  const original = JSON.stringify(events);
  const exporter = new InMemorySpanExporter();
  const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
  try {
    const reporter = otelReporter({ tracer: provider.getTracer('keys'), genAi: row.genAi });
    let problem: unknown;
    try {
      for (const event of events) await reporter.onEvent(event);
    } catch (error) {
      problem = error;
    }
    expect(JSON.stringify(events)).toBe(original);
    const spans = exporter.getFinishedSpans();
    const owner = spans.find((span) => span.name === OWNERS[row.target]);
    const expectedError = row.typescriptError ?? row.error;
    if (expectedError !== undefined) {
      expect(problem).toBeInstanceOf(TypeError);
      expect(problem instanceof Error ? problem.message : undefined).toBe(expectedError);
      if (row.target === 'labels') expect(spans).toEqual([]);
      if (row.target === 'scores') expectStartOnly(owner, expectedError, row.genAi);
      if (row.target === 'recorded') expect(owner).toBeUndefined();
      return;
    }
    expect(problem).toBeUndefined();
    expectOwnedKeys(owner, row);
  } finally {
    await provider.shutdown();
  }
});
