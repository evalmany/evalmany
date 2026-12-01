import { readFileSync } from 'node:fs';
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import type { TrialkitEvent } from '@trialkit/core';
import { expect, it } from 'vitest';
import { otelReporter } from '../src/index.js';

const limits = JSON.parse(
  readFileSync(new URL('../../../spec/fixtures/otel-span-limits.json', import.meta.url), 'utf8'),
) as {
  defaultLogCount: number;
  logCount: number;
  checks: number;
  labels: number;
  scores: number;
  eventLimit: number;
  attributeLimit: number;
};
const base = readFileSync(
  new URL('../../../spec/fixtures/otel-export/logs.events.jsonl', import.meta.url),
  'utf8',
)
  .trim()
  .split('\n')
  .map((line) => JSON.parse(line) as TrialkitEvent);

function eventsForLimits(logCount: number): TrialkitEvent[] {
  return base.flatMap((event): TrialkitEvent[] => {
    if (event.type === 'AttachmentAdded' || ('trial' in event && event.trial !== 1)) return [];
    switch (event.type) {
      case 'RunStarted':
        return [
          {
            ...event,
            labels: Object.fromEntries(
              Array.from({ length: limits.labels }, (_, i) => [`label${i}`, `value${i}`]),
            ),
          },
        ];
      case 'TrialCompleted':
        return [
          {
            ...event,
            scores: Array.from({ length: limits.scores }, (_, i) => ({
              name: `score${i}`,
              version: '1',
              value: i / limits.scores,
              pass: true,
            })),
          },
        ];
      case 'RunCompleted':
        return [
          ...Array.from(
            { length: limits.checks },
            (_, i): TrialkitEvent => ({
              schemaVersion: 1,
              type: 'CheckCompleted',
              runId: event.runId,
              time: event.time,
              name: `check${i}`,
              outcome: 'pass',
              value: i,
              reason: `reason${i}`,
            }),
          ),
          event,
        ];
      case 'TrialStarted':
        return [
          event,
          ...Array.from(
            { length: logCount },
            (_, index): TrialkitEvent => ({
              schemaVersion: 1,
              type: 'AttachmentAdded',
              runId: event.runId,
              time: event.time,
              caseId: event.caseId,
              trial: event.trial,
              name: 'trialkit.log.v1',
              value: {
                sequence: index + 1,
                offsetMs: 0,
                message: `log${index + 1}`,
                data: { index: index + 1 },
              },
            }),
          ),
        ];
      default:
        return [event];
    }
  });
}

async function exportWithLimits(configured: boolean) {
  const exporter = new InMemorySpanExporter();
  const provider = new BasicTracerProvider({
    spanProcessors: [new SimpleSpanProcessor(exporter)],
    ...(configured && {
      spanLimits: {
        eventCountLimit: limits.eventLimit,
        attributeCountLimit: limits.attributeLimit,
        attributePerEventCountLimit: 4,
      },
    }),
  });
  const reporter = otelReporter({ tracer: provider.getTracer('limits') });
  const logCount = configured ? limits.logCount : limits.defaultLogCount;
  try {
    for (const event of eventsForLimits(logCount)) await reporter.onEvent(event);
    await provider.forceFlush();
    return exporter.getFinishedSpans();
  } finally {
    await provider.shutdown();
  }
}

it('demonstrates default SDK truncation without a reporter error', async () => {
  const spans = await exportWithLimits(false);
  const trial = spans.find((span) => span.name === 'trialkit.trial a #1');
  const run = spans.find((span) => span.name === 'trialkit.run logs');
  expect(trial?.events).toHaveLength(128);
  expect(run?.events).toHaveLength(128);
  expect(trial?.droppedEventsCount).toBe(1);
  expect(run?.droppedEventsCount).toBe(1);
  expect(trial?.droppedAttributesCount).toBe(15);
  expect(run?.droppedAttributesCount).toBe(26);
});

it('exports every accepted log, check, label and score with configured SDK limits', async () => {
  const spans = await exportWithLimits(true);
  const trial = spans.find((span) => span.name === 'trialkit.trial a #1');
  const run = spans.find((span) => span.name === 'trialkit.run logs');
  expect(trial?.events.map((event) => event.attributes?.['trialkit.log.sequence'])).toEqual(
    Array.from({ length: limits.logCount }, (_, i) => i + 1),
  );
  expect(run?.events.map((event) => event.attributes?.['trialkit.check.name'])).toEqual(
    Array.from({ length: limits.checks }, (_, i) => `check${i}`),
  );
  for (let i = 0; i < limits.checks; i++) {
    expect(run?.events[i]?.attributes).toEqual({
      'trialkit.check.name': `check${i}`,
      'trialkit.check.outcome': 'pass',
      'trialkit.check.value': i,
      'trialkit.check.reason': `reason${i}`,
    });
  }
  for (let i = 0; i < limits.labels; i++)
    expect(run?.attributes[`trialkit.label.label${i}`]).toBe(`value${i}`);
  for (let i = 0; i < limits.scores; i++) {
    expect(trial?.attributes[`trialkit.score.score${i}.value`]).toBe(i / limits.scores);
    expect(trial?.attributes[`trialkit.score.score${i}.pass`]).toBe(true);
  }
  expect(trial?.droppedEventsCount).toBe(0);
  expect(run?.droppedEventsCount).toBe(0);
  expect(trial?.droppedAttributesCount).toBe(0);
  expect(run?.droppedAttributesCount).toBe(0);
});
