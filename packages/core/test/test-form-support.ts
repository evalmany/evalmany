import { beforeEach, vi } from 'vitest';
import type * as adapter from '../src/adapter.js';
import type { EvalOptions, Suite, TestReport, TrialHooks } from '../src/adapter.js';
import type { TrialContext, TrialkitEvent } from '../src/index.js';

export let createTestSuite: typeof adapter.createTestSuite;
beforeEach(async () => {
  // Each test is a separate declaration scope; a static import would share its suite registry.
  vi.resetModules();
  ({ createTestSuite } = await import('../src/adapter.js'));
});

// The test form (`describeEval` in the adapters). The shared fixtures (trial-outcomes.json,
// run-attachment.json, input-hash.json, the testForm block of dataset-hash.json) pin what a trial
// records; these tests cover the declaration, the trial loop and the test errors.

/** The app's entry: it labels a ticket, and fails on an empty one. */
export async function classify(text: string, ctx: TrialContext): Promise<string> {
  ctx.signal.throwIfAborted();
  if (text === '') throw new Error('empty ticket');
  return text.includes('charged') ? 'billing' : 'bug';
}

/** An assertion error, as a runner's `expect` throws one. */
export function assertion(message: string): Error {
  return Object.assign(new Error(message), { name: 'AssertionError' });
}

/** Resolves when the signal aborts. */
export function aborted(signal: AbortSignal): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  signal.addEventListener('abort', () => resolve(), { once: true });
  return promise;
}

/** The suite of an eval of `classify`, with these options. */
export function suiteOf(
  declare: Parameters<typeof createTestSuite<string, string>>[2],
  options: Partial<EvalOptions<string, string>> = {},
): Suite {
  return createTestSuite('classify', { task: classify, ...options }, declare);
}

/** Runs the test with this name, as a runner does. */
export async function execute(
  suite: Suite,
  name: string,
  hooks?: TrialHooks,
  signal?: AbortSignal,
): Promise<TestReport> {
  const test = suite.tests.find((candidate) => candidate.name === name);
  if (test === undefined) throw new Error(`no test "${name}"`);
  return test.run(signal, hooks);
}

/** The error of a report that fails its test. */
export function errorOfReport(report: TestReport): Error {
  if (report.status !== 'fail') throw new Error(`the test did not fail: ${JSON.stringify(report)}`);
  return report.error;
}

export function eventsOf(events: TrialkitEvent[], type: TrialkitEvent['type']): TrialkitEvent[] {
  return events.filter((event) => event.type === type);
}

/**
 * Resolves after two turns of the event loop. Node.js reports an unhandled rejection after the
 * microtasks of a turn, so a test that looks for one waits for this; the second turn also covers a
 * rejection that a callback of the first turn makes. No time passes.
 */
export async function nextTurn(): Promise<void> {
  for (let turn = 0; turn < 2; turn++) {
    const { promise, resolve } = Promise.withResolvers<void>();
    setImmediate(resolve);
    await promise;
  }
}
