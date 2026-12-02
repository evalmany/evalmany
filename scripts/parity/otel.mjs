// Property: the OpenTelemetry reporters export the same spans for the events of a generated run.
// The events are those of `histories.mjs`, with fractional offsets on the recorded spans, a trial
// that never gets TrialCompleted, a second run on the same reporter, and `genAi` on or off. Each
// language exports through its own in-memory provider. The comparison is the finished spans in the
// order they ended: name, ancestor names, start and end, attributes, events and status. Span and
// trace ids are omitted. Both providers sample every span and use the same caps, so an OTEL_* limit
// in the environment cannot drop a value on one side only.
// Generated label keys can contain lone surrogates: both reporters must refuse the same key.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import fc from 'fast-check';
import { otelReporter } from '../../packages/report-otel/dist/esm/index.js';
import { expectSame, okOf } from './check.mjs';
import { runArbitrary, runEvents } from './histories.mjs';
import { text } from './wire.mjs';

const requireFromReporter = createRequire(
  fileURLToPath(new URL('../../packages/report-otel/package.json', import.meta.url)),
);
const { AlwaysOnSampler, BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } =
  requireFromReporter('@opentelemetry/sdk-trace-base');
const requireFromExporter = createRequire(
  requireFromReporter.resolve('@opentelemetry/exporter-trace-otlp-proto'),
);
const { ProtobufTraceSerializer } = requireFromExporter('@opentelemetry/otlp-transformer');
const wireFixture = JSON.parse(
  readFileSync(new URL('../../spec/fixtures/otel-wire.json', import.meta.url), 'utf8'),
);

const NANOSECONDS_PER_SECOND = 1_000_000_000n;
const STATUS = ['UNSET', 'OK', 'ERROR'];
// Above anything a generated history sets on one span. The length stays unlimited, the SDK default.
const SPAN_LIMITS = {
  attributeCountLimit: 1024,
  attributeValueLengthLimit: Infinity,
  eventCountLimit: 1024,
  linkCountLimit: 1024,
  attributePerEventCountLimit: 1024,
  attributePerLinkCountLimit: 1024,
};

const names = text.filter((name) => name !== '');
const history = runArbitrary({
  words: text,
  evalName: names,
  caseIds: fc.uniqueArray(names, { minLength: 1, maxLength: 3 }),
}).map((chosen) => ({ ...chosen, complete: true }));

// Offsets that are not binary-exact, including the ones that cross a second and a half nanosecond.
const offset = fc.oneof(
  {
    weight: 3,
    arbitrary: fc.constantFrom(
      0,
      1,
      1.5,
      5e-7,
      1.5e-6,
      12.345678,
      0.001,
      999.9999995,
      1e-6,
      2.000000501,
      979.999999,
      980.000001,
    ),
  },
  { weight: 2, arbitrary: fc.double({ min: 0, max: 5000, noNaN: true }) },
  { weight: 1, arbitrary: fc.integer({ min: 0, max: 100_000 }) },
);
const timing = fc.record({
  start: fc.option(offset, { nil: undefined }),
  end: fc.option(offset, { nil: undefined }),
});
const generated = fc.record({
  run: history,
  genAi: fc.boolean(),
  offsets: fc.array(timing, { minLength: 1, maxLength: 8 }),
  dropTrial: fc.boolean(),
  secondRun: fc.boolean(),
});

/** Epoch nanoseconds as decimal text, from an OpenTelemetry time of seconds and nanoseconds. */
function nanoseconds(time) {
  return String(BigInt(time[0]) * NANOSECONDS_PER_SECOND + BigInt(time[1]));
}

/** JSON values. A list stays a list. */
function plain(value) {
  if (Array.isArray(value)) return value.map(plain);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, plain(item)]));
  }
  return value;
}

/** The finished spans in the order they ended, without span or trace ids. */
function project(spans) {
  const byId = new Map(spans.map((span) => [span.spanContext().spanId, span]));
  const ancestors = (span) => {
    const parentId = span.parentSpanContext?.spanId;
    const parent = parentId === undefined ? undefined : byId.get(parentId);
    return parent === undefined ? [] : [...ancestors(parent), parent.name];
  };
  return spans.map((span) => {
    const code = STATUS[span.status.code] ?? 'UNSET';
    const path = ancestors(span);
    return {
      name: span.name,
      parent: path.length === 0 ? null : path,
      startNs: nanoseconds(span.startTime),
      endNs: nanoseconds(span.endTime),
      attributes: plain(span.attributes),
      events: span.events.map((event) => ({
        name: event.name,
        timeNs: nanoseconds(event.time),
        attributes: plain(event.attributes),
      })),
      status: span.status.message === undefined ? { code } : { code, message: span.status.message },
    };
  });
}

/** Gives each recorded span the next offset, wrapping. An absent start or end is deleted. */
function applyOffsets(events, offsets) {
  let cursor = 0;
  return events.map((event) => {
    if (event.type !== 'TrialCompleted' || !Array.isArray(event.spans)) return event;
    const spans = event.spans.map((span) => {
      const chosen = offsets[cursor % offsets.length];
      cursor += 1;
      const next = { ...span };
      if (chosen.start === undefined) delete next.start;
      else next.start = chosen.start;
      if (chosen.end === undefined) delete next.end;
      else next.end = chosen.end;
      return next;
    });
    return { ...event, spans };
  });
}

/** Drops the last TrialCompleted, so that trial's span ends with its case or its run. */
function withoutLastTrial(events, drop) {
  if (!drop) return events;
  let last = -1;
  events.forEach((event, index) => {
    if (event.type === 'TrialCompleted') last = index;
  });
  if (last < 0) return events;
  return events.filter((_, index) => index !== last);
}

function eventsOf(chosen) {
  const first = runEvents(chosen.run, { runId: 'run-1', day: 1 });
  const second = chosen.secondRun ? runEvents(chosen.run, { runId: 'run-2', day: 2 }) : [];
  return withoutLastTrial(applyOffsets([...first, ...second], chosen.offsets), chosen.dropTrial);
}

/** The finished spans or the attribute-key refusal. Other export errors fail the property. */
async function typescriptSpans(events, genAi, projection = project) {
  const exporter = new InMemorySpanExporter();
  const provider = new BasicTracerProvider({
    sampler: new AlwaysOnSampler(),
    spanProcessors: [new SimpleSpanProcessor(exporter)],
    spanLimits: SPAN_LIMITS,
  });
  try {
    const reporter = otelReporter({ tracer: provider.getTracer('parity'), genAi });
    for (const event of events) await reporter.onEvent(event);
    await provider.forceFlush();
    return { ok: projection(exporter.getFinishedSpans()) };
  } catch (error) {
    if (error instanceof TypeError && error.message.startsWith('OpenTelemetry attribute key '))
      return { err: `${error.name}: ${error.message}` };
    throw error;
  } finally {
    await provider.shutdown();
  }
}

export function otelProperties(oracle) {
  return [
    {
      name: 'OpenTelemetry reporter: the same spans',
      runs: 100,
      seed: 20261123,
      arbitrary: generated,
      async predicate(chosen) {
        // The reporters get the events as JSON gives them: no `undefined`, and the same numbers.
        const events = JSON.parse(JSON.stringify(eventsOf(chosen)));
        const ts = await typescriptSpans(events, chosen.genAi);
        const py = await oracle.ask({ op: 'otel', events, genAi: chosen.genAi });
        expectSame(ts, py);
      },
    },
    {
      name: 'OpenTelemetry reporter: OTLP wire fields',
      runs: 1,
      seed: 20261123,
      arbitrary: fc.constant(null),
      async predicate() {
        for (const genAi of [false, true]) {
          const { ok: typescript, err } = await typescriptSpans(
            wireFixture.events,
            genAi,
            (spans) =>
              Buffer.from(ProtobufTraceSerializer.serializeRequest(spans)).toString('base64'),
          );
          assert.ok(typescript, err);
          const replies = okOf(
            await oracle.ask({ op: 'otelWire', events: wireFixture.events, genAi, typescript }),
          );
          const expected = Object.fromEntries(
            Object.entries(wireFixture.spans).map(
              ([name, { attributes, genAiAttributes, status, events }]) => [
                name,
                { attributes: { ...attributes, ...(genAi && genAiAttributes) }, status, events },
              ],
            ),
          );
          assert.deepEqual(replies.typescript, expected, `TypeScript OTLP, genAi=${genAi}`);
          assert.deepEqual(replies.python, expected, `Python OTLP, genAi=${genAi}`);
        }
      },
    },
  ];
}
