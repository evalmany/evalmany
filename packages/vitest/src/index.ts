import { AsyncLocalStorage } from 'node:async_hooks';
import { createRequire } from 'node:module';
import { relative, sep } from 'node:path';
import type { EvalDefinition, TrialPolicy } from '@trialkit/core';
import {
  bindSuiteDefaults,
  createSuite,
  createSuiteScopes,
  createTestSuite,
  createTrialHooks,
  type EvalIt,
  type EvalOptions,
  type Suite,
  type SuiteOptions,
  type TestReport,
  type TrialHooks,
} from '@trialkit/core/adapter';
import { createEvalMatchers, withDefaultReporters } from '@trialkit/core/node';
import { afterAll, describe, expect, type RunnerTask, type RunnerTestSuite, test } from 'vitest';

export type { EvalIt, EvalOptions, EvalTestContext, SuiteOptions } from '@trialkit/core/adapter';

/** The parts of the Vitest test context that the adapter uses. Vitest 4 and 5 have all of them. */
interface TestContext {
  /** Aborts when the test times out, or when Vitest cancels the run. */
  signal: AbortSignal;
  skip(note: string): never;
  annotate(message: string, type: string): Promise<unknown>;
  expect: typeof expect;
  /**
   * The running test: `expect.soft` records its failures in `result.errors` and sets `result.state`
   * to `fail`, and Vitest lets a test annotate only while the state is `run`.
   */
  task: {
    id: string;
    result?: { state?: string; errors?: unknown[] };
  };
}

/**
 * A timeout of 0 turns off the Vitest timeout, for a test and for a hook, in Vitest 4 and 5. A case
 * runs up to `trials + errorRetries` trials, and a reporter may upload when it closes, so the
 * default `testTimeout` (5 s) and `hookTimeout` (10 s) would stop a model call or a slow reporter.
 * Bound each trial with `trialTimeoutMs` instead.
 */
const NO_TIMEOUT = 0;

const { evalMatchers: sharedMatchers, withinTrial } = createEvalMatchers();
const activeExpect = new AsyncLocalStorage<typeof expect>();
const scopeForFile = createSuiteScopes();
const requireHere = createRequire(import.meta.url);
const evalTask = Symbol('Trialkit eval test');
const fileCounts = new WeakMap<RunnerTestSuite, Map<string, number | null>>();

/**
 * An opt-in async matcher that records a scorer in the running trial. Register it with
 * `expect.extend(evalMatchers)` in the app's test setup, then await `expect(output).toPass(...)`.
 */
export const evalMatchers = sharedMatchers;

/** Uses the running concurrent test's expect. In a serial test, returns the given expect. */
export function testExpect<E extends (...args: never[]) => unknown>(runnerExpect: E): E {
  return (activeExpect.getStore() ?? runnerExpect) as E;
}

/**
 * Options that Vitest 4 and 5 accept. The trial policy owns repeats, so the runner does not
 * retry or repeat. Disable shuffle and inherited concurrency so that the set checks run last.
 */
const SUITE_OPTIONS = {
  concurrent: false,
  shuffle: false,
  retry: 0,
  repeats: 0,
  timeout: NO_TIMEOUT,
};

/** Declares a Vitest suite from test bodies; `declare` runs immediately. */
export function describeEval<I, O>(
  name: string,
  options: EvalOptions<I, O>,
  declare: (it: EvalIt<I, O>) => void,
): void {
  declareSuite(createTestSuite(name, withDefaultReporters(options), declare, describeEval));
}

/** Declares a Vitest suite from an eval definition. */
export function evalSuite<I, O, E>(
  definition: EvalDefinition<I, O, E>,
  options: SuiteOptions = {},
): void {
  declareSuite(createSuite(definition, withDefaultReporters(options), evalSuite));
}

/** Binds shared trial-policy defaults to this pair of suite declaration functions. */
export function withDefaults(defaults: TrialPolicy): {
  describeEval: typeof describeEval;
  evalSuite: typeof evalSuite;
} {
  return bindSuiteDefaults(defaults, declareSuite, withDefaultReporters);
}

function declareSuite(suite: Suite): void {
  const path = expect.getState().testPath;
  const tests = suite.testsFor(scopeForFile(path));
  // Each suite gets its own copy: Vitest keeps a reference to the options object.
  describe(suite.name, { ...SUITE_OPTIONS }, () => {
    let selected = false;
    for (const { name, mode, setChecks, run } of tests) {
      const concurrent = suite.concurrent && !setChecks;
      const register = concurrent ? test.concurrent : test;
      const declareTest = mode === undefined ? register : register[mode];
      // Vitest aborts the signal when it cancels the run: the case then stops its work.
      declareTest(name, { meta: { [evalTask]: true } as RunnerTask['meta'] }, async (ctx) => {
        if (!selected) {
          // Vitest resolves `only` and name filters before the first test starts.
          const parent = ctx.task.suite as NonNullable<typeof ctx.task.suite>;
          suite.select(
            parent.tasks
              .filter(
                (task) => task.type === 'test' && (task.mode === 'run' || task.mode === 'only'),
              )
              .map((task) => task.name),
            testTarget(path, parent),
          );
          selected = true;
        }
        const report = await run(ctx.signal, trialHooks(ctx, concurrent));
        await settle(report, ctx);
      });
    }
    afterAll(() => suite.close(), NO_TIMEOUT);
  });
}

function testTarget(
  path: string | undefined,
  parent: RunnerTestSuite,
): Parameters<Suite['select']>[1] {
  if (!path) return undefined;
  const file = relative(process.cwd(), path).split(sep).join('/');
  if (!file) return undefined;
  const { version } = requireHere('vitest/package.json') as { version: string };
  const separator = version.startsWith('4.') ? ' ' : ' > ';
  const prefix = groupName(parent, separator) + separator;
  const counts = fileCounts.get(parent.file) ?? collectNames(parent.file, separator);
  return (caseId) => {
    const name = prefix + caseId;
    const count = counts.get(name);
    if (count === null) return undefined;
    return { runner: 'vitest', file, name, ...(count && count > 1 && { selectorMatches: count }) };
  };
}

function groupName(group: RunnerTestSuite, separator: string): string {
  const names: string[] = [];
  for (let suite: RunnerTestSuite | undefined = group; suite; suite = suite.suite)
    names.unshift(suite.name);
  return names.join(separator);
}

function collectNames(file: RunnerTestSuite, separator: string): Map<string, number | null> {
  const counts = new Map<string, number | null>();
  const queue = [{ suite: file, prefix: '' }];
  for (let group = queue.pop(); group; group = queue.pop()) {
    for (const task of group.suite.tasks) {
      const name = group.prefix + task.name;
      if (task.type === 'suite') {
        queue.push({ suite: task, prefix: name + separator });
        continue;
      }
      if (task.mode !== 'run' && task.mode !== 'only') continue;
      const count = counts.get(name);
      counts.set(name, evalTask in task.meta && count !== null ? (count ?? 0) + 1 : null);
    }
  }
  fileCounts.set(file, counts);
  return counts;
}

/** Maps the report to the test: the trial counts as an annotation, then the outcome. */
async function settle(report: TestReport, ctx: TestContext): Promise<void> {
  if (report.case !== undefined) await ctx.annotate(report.case.trials, 'trials');
  if (report.status === 'fail' && report.case?.logs?.length)
    await ctx.annotate(report.case.logs.join('\n'), 'logs');
  if (report.status === 'fail') throw report.error;
  // `ctx.skip` throws, so nothing follows it.
  if (report.status === 'skip') return ctx.skip(report.message);
  if (report.warning !== undefined) await ctx.annotate(report.warning, 'warning');
}

/** What the runner gives the trials of one test-form case. */
function trialHooks(ctx: TestContext, concurrent: boolean): TrialHooks {
  const local = concurrent ? ctx.expect : undefined;
  return createTrialHooks({
    expect: local ?? expect,
    withinTrial: local
      ? (matcher, body) => activeExpect.run(local, withinTrial, matcher, body)
      : withinTrial,
    ...(local && { snapshotCount: () => localSnapshotCount(ctx.task.id) }),
    refused() {
      // Vitest stores soft failures on the test and refuses annotations while it is failed.
      const { result } = ctx.task;
      if (!result?.errors?.length) return undefined;
      result.errors = [];
      result.state = 'run';
      return 'expect.soft';
    },
  });
}

/** Vitest stores its snapshot counters by test ID in shared file state. */
function localSnapshotCount(testId: string): number {
  // A hook can create local expect before Vitest sets the file's snapshot state.
  const state = expect.getState().snapshotState;
  return (
    (state?.added.get(testId) ?? 0) +
    (state?.matched.get(testId) ?? 0) +
    (state?.unmatched.get(testId) ?? 0) +
    (state?.updated.get(testId) ?? 0)
  );
}
