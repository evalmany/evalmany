import { AsyncLocalStorage } from 'node:async_hooks';
import { type Context, type ContextManager, context, ROOT_CONTEXT } from '@opentelemetry/api';
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import { defineEval, runEval } from '@trialkit/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { otelReporter } from '../src/index.js';

/**
 * A context manager made of `AsyncLocalStorage`, as `@opentelemetry/context-async-hooks` makes one.
 * That package is no dependency here, and `startActiveSpan` needs a manager to keep a span active.
 */
class StorageContextManager implements ContextManager {
  readonly #storage = new AsyncLocalStorage<Context>();

  active(): Context {
    return this.#storage.getStore() ?? ROOT_CONTEXT;
  }

  with<A extends unknown[], F extends (...args: A) => ReturnType<F>>(
    ctx: Context,
    fn: F,
    thisArg?: ThisParameterType<F>,
    ...args: A
  ): ReturnType<F> {
    return this.#storage.run(ctx, () => fn.call(thisArg, ...args));
  }

  bind<T>(_ctx: Context, target: T): T {
    return target;
  }

  enable(): this {
    return this;
  }

  disable(): this {
    return this;
  }
}

describe('the run span', () => {
  const exporter = new InMemorySpanExporter();
  const provider = new BasicTracerProvider({
    spanProcessors: [new SimpleSpanProcessor(exporter)],
  });
  const definition = defineEval({
    name: 'echo',
    dataset: { id: 'd', cases: [{ id: 'a', input: 'x' }] },
    task: async (input: string) => input,
    scorers: [{ name: 'exact', version: '1', score: () => ({ value: 1, pass: true }) }],
  });

  // The API keeps the global context manager for the whole process: each test puts it back.
  beforeEach(() => {
    context.setGlobalContextManager(new StorageContextManager());
  });
  afterEach(() => {
    context.disable();
    exporter.reset();
  });

  it('is a child of the span that is active when the run starts', async () => {
    const tracer = provider.getTracer('test');

    await tracer.startActiveSpan('ci-job', async (active) => {
      await runEval(definition, { reporters: [otelReporter({ tracer })] });
      active.end();
    });

    await provider.forceFlush();
    const spans = exporter.getFinishedSpans();
    const job = spans.find((span) => span.name === 'ci-job');
    const run = spans.find((span) => span.name === 'trialkit.run echo');
    expect(job).toBeDefined();
    expect(run?.parentSpanContext?.spanId).toBe(job?.spanContext().spanId);
    expect(run?.spanContext().traceId).toBe(job?.spanContext().traceId);
    // The case span is a child of the run span, not of the active span.
    const kase = spans.find((span) => span.name === 'trialkit.case a');
    expect(kase?.parentSpanContext?.spanId).toBe(run?.spanContext().spanId);
  });

  it('has no parent when no span is active', async () => {
    const tracer = provider.getTracer('test');

    await runEval(definition, { reporters: [otelReporter({ tracer })] });

    await provider.forceFlush();
    const run = exporter.getFinishedSpans().find((span) => span.name === 'trialkit.run echo');
    expect(run).toBeDefined();
    expect(run?.parentSpanContext).toBeUndefined();
  });
});
