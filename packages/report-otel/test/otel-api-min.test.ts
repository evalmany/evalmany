import { createRequire } from 'node:module';
import { infrastructureError, runEval } from '@evalmany/core';
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import { SpanStatusCode } from 'otel-api-min';
import { expect, it, vi } from 'vitest';
import { otelReporter } from '../src/index.js';

// Vitest hoists this factory before static imports, so load the floor API inside the factory.
vi.mock('@opentelemetry/api', async () => await import('otel-api-min'));

it('exports nested spans and error status with OpenTelemetry API 1.0.0', async () => {
  const manifest = createRequire(import.meta.url)('otel-api-min/package.json') as {
    version: string;
  };
  expect(manifest.version).toBe('1.0.0');
  expect(() => otelReporter()).not.toThrow();
  const exporter = new InMemorySpanExporter();
  const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
  try {
    const result = await runEval(
      {
        name: 'api-floor',
        dataset: {
          cases: [
            { id: 'pass', input: true },
            { id: 'error', input: false },
          ],
        },
        task: (input) => {
          if (!input) throw infrastructureError('offline');
          return 'answer';
        },
        scorers: [{ name: 'pass', version: '1', score: () => ({ value: 1, pass: true }) }],
      },
      { reporters: [otelReporter({ tracer: provider.getTracer('floor-test') })] },
    );
    expect(result.cases.map((item) => item.outcome)).toEqual(['pass', 'error']);
    await provider.forceFlush();
    const spans = exporter.getFinishedSpans();
    const root = spans.find((span) => span.name === 'evalmany.run api-floor');
    const caseSpan = spans.find((span) => span.name === 'evalmany.case error');
    const trial = spans.find((span) => span.name === 'evalmany.trial error #1');
    expect(root).toBeDefined();
    expect(caseSpan?.parentSpanContext?.spanId).toBe(root?.spanContext().spanId);
    expect(trial?.parentSpanContext?.spanId).toBe(caseSpan?.spanContext().spanId);
    expect(caseSpan?.status.code).toBe(SpanStatusCode.ERROR);
    expect(trial?.status.code).toBe(SpanStatusCode.ERROR);
  } finally {
    await provider.shutdown();
  }
});
