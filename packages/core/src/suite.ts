// The part of `createSuite` and `createTestSuite` that does not depend on the form of the eval: the
// tests, the one run of each test, the order of the cases and the set checks, and close().
import { misuse } from './brands.js';
import type { StartRunOptions } from './options.js';
import type { OpenRun } from './run.js';
import { checksReport, problems, type TestReport } from './test-report.js';
import { describeValue } from './text.js';
import type { EvalCase, Score } from './types.js';

// The suites that each test file declared and did not close yet, by file. It is the one state that
// core keeps in a module: a runner declares the suites of a file in calls that share no object, and
// a second suite with the eval name and the labels of an open one must fail where it is declared.
// The entry of a file ends when all its suites close.
const declarations = new Map<string, { identities: Set<string>; open: number }>();

function registerSuite(
  name: string,
  labels: Readonly<Record<string, string>> | undefined,
  declared: string,
): (() => void) | undefined {
  const first = declared.split('\n', 1)[0] ?? '';
  const file =
    first.match(/\((.+):\d+:\d+\)$/)?.[1] ?? first.match(/^\s*at (?:async )?(.+):\d+:\d+$/)?.[1];
  if (file === undefined) return undefined;
  const values = labels ?? {};
  const labelText = JSON.stringify(values, Object.keys(values).sort());
  const identity = JSON.stringify([name, labelText]);
  const scope = declarations.get(file) ?? { identities: new Set<string>(), open: 0 };
  if (scope.identities.has(identity)) {
    throw misuse(
      new TypeError(
        `eval ${describeValue(name)} has two suites with the same labels ${labelText} in ${file}; give each eval a unique name or labels`,
      ),
    );
  }
  scope.identities.add(identity);
  scope.open++;
  declarations.set(file, scope);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    scope.open--;
    if (scope.open === 0) declarations.delete(file);
  };
}

/**
 * The options of `evalSuite` in every runner adapter: the options of `startRun` except `signal`,
 * plus `name` and `concurrency`. Definition suites can run cases ahead of their runner tests.
 * The runner selects their names before the first case starts. Vitest, Jest and node:test
 * give a suite with no `reporters` one `jsonlFile` that writes to
 * `eval-results/` (`withDefaultReporters` in `@trialkit/core/node`).
 */
export interface SuiteOptions extends Omit<StartRunOptions, 'signal'> {
  /**
   * The suite name. Default: the eval name. Set it when one file runs the same eval several times,
   * for example once per model, so each suite has its own name in the test output.
   */
  name?: string | undefined;
  /** Cases that run at the same time, as in `runEval`. Default: 1. Definition form only. */
  concurrency?: number | undefined;
}

/** The name of the last test of a suite whose eval has set checks. */
export const CHECKS_TEST = 'set checks';

/** A runner feature that does not combine with trials (design section 10). */
export type RefusedFeature = 'expect.soft' | 'expect.assertions' | 'snapshot';

/**
 * The part of a running trial that an opt-in runner matcher uses. It routes a matcher through
 * `score`, so it records and ends the trial exactly as a direct score call does.
 */
export interface MatcherContext {
  score(scorer: unknown, output: unknown, expected?: unknown): Promise<Score>;
  /** Throws a marked misuse error that ends the trial in `error`. */
  reject(message: string): never;
}

/**
 * What the runner's test gives to the trials of a test-form case. The adapter knows its runner, so
 * it can tell when a trial used a runner feature that does not combine with trials.
 */
export interface TrialHooks {
  /**
   * Runs the body while this trial's matcher is current. The runner adapter uses an async context,
   * so a continuation of an ended trial cannot score a later trial with the same test name.
   */
  withinTrial?(matcher: MatcherContext, body: () => Promise<unknown>): Promise<unknown>;
  /**
   * Called after each trial of a test-form case, when the body ended. Returns the feature that the
   * trial used, or `undefined`. The case then ends in `error`, with a message that says why.
   */
  afterTrial?(): RefusedFeature | undefined;
}

/** One test of a suite: a case, or the set checks. */
export interface SuiteTest {
  /** The case id, or `set checks`. */
  readonly name: string;
  /**
   * `only` or `skip` for a case of the test form that `it.only` or `it.skip` declared: the adapter
   * declares the test with the `only` or the `skip` of its runner. Absent for the other tests.
   */
  readonly mode?: 'only' | 'skip';
  /**
   * Runs the test and returns what the runner does with it (`TestReport`). `signal` is the abort
   * signal of the runner's test. With definition-form look-ahead it aborts all in-flight cases;
   * otherwise it stops this case only. `hooks` let the adapter
   * check each trial of a test-form case. A test runs once. A second call, for example when the
   * runner retries the test, gets the first result. The promise rejects when the test cannot run:
   * the run did not start, the case ran after `set checks`, or `filter` threw.
   */
  run(signal?: AbortSignal, hooks?: TrialHooks): Promise<TestReport>;
}

/** The tests of one eval, for a runner. `createSuite` and `createTestSuite` make it. */
export interface Suite {
  /** The suite name: the `name` option, or else the eval name. */
  readonly name: string;
  /** One test for each case, in order, and `set checks` after them when the eval has checks. */
  readonly tests: readonly SuiteTest[];
  /** Supplies the selected test names before the first test runs. Unselected cases never start. */
  select(names: readonly string[]): void;
  /**
   * Ends the run and closes the reporters. Call it once, from a hook that runs after the tests.
   * A trial that still runs (a test that the runner abandoned) is aborted: its `ctx.signal`
   * aborts. Each reporter gets at most the larger of `trialTimeoutMs` and 120 s to finish its
   * events and close. It rejects,
   * so that the runner fails the suite, with one line for each problem (`problems`): a reporter
   * threw or timed out, the run stopped early
   * (`summary.stoppedBy`), cases ran but none ran to a verdict (for example when every case
   * skipped), a failed or errored check whose runner test did not run, a set check made partial
   * by cases that skipped while running, or a token budget that counted no token.
   * Without this hook such a run could pass. When no test ran, or the run did not start, it only
   * releases the declaration; the tests already reported a start error.
   */
  close(): Promise<void>;
}

/** What `buildSuite` needs to know about an eval that was validated. */
export interface SuiteParts<I, E> {
  name: string;
  evalName: string;
  labels?: Readonly<Record<string, string>> | undefined;
  cases: readonly EvalCase<I, E>[];
  modes?: ReadonlyMap<string, 'only' | 'skip'>;
  concurrency?: number;
  hasChecks: boolean;
  /** The stack frames of the call that declared the suite, for a failure of the set checks. */
  declared: string;
  /** The `tokenBudget` option of the run, for the line of `close()` about a budget that counted nothing. */
  tokenBudget?: number | undefined;
  /** Starts the run. The first test that runs calls it, once. */
  start(signal: AbortSignal): Promise<OpenRun<I, E>>;
  /** Runs one case in the run and tells what its test does. */
  runCase(
    run: OpenRun<I, E>,
    evalCase: EvalCase<I, E>,
    signal: AbortSignal | undefined,
    hooks: TrialHooks | undefined,
  ): Promise<TestReport>;
}

export function buildSuite<I, E>(parts: SuiteParts<I, E>): Suite {
  const release = registerSuite(parts.evalName, parts.labels, parts.declared);
  const run = suiteRun(parts);
  const tests: SuiteTest[] = parts.cases.map((evalCase) => {
    const mode = parts.modes?.get(evalCase.id);
    return {
      name: evalCase.id,
      ...(mode !== undefined && { mode }),
      run: once((signal, hooks) => run.runCase(evalCase, signal, hooks)),
    };
  });
  if (parts.hasChecks) tests.push({ name: CHECKS_TEST, run: once(() => run.runChecks()) });
  return {
    name: parts.name,
    tests,
    select: (names) => run.select(names),
    async close() {
      try {
        const lines = await run.end();
        if (lines.length > 0) throw new Error(lines.join('\n'));
      } finally {
        release?.();
      }
    },
  };
}

/** The one run of a suite, which its tests share. */
interface SuiteRun<I, E> {
  /** Runs the test of a case. */
  runCase(
    evalCase: EvalCase<I, E>,
    signal: AbortSignal | undefined,
    hooks: TrialHooks | undefined,
  ): Promise<TestReport>;
  /** Runs the test of the set checks, which ends the run. */
  runChecks(): Promise<TestReport>;
  select(names: readonly string[]): void;
  /** Ends the run, and gives what fails the suite, one line each (`problems`). */
  end(): Promise<string[]>;
}

/**
 * The first test that runs starts the run. Thus a name filter that drops every test starts no
 * run, and no reporter writes a file. With a `concurrency` above 1, the test of a case also starts
 * the cases after it (look-ahead), in the order of the selected tests.
 */
function suiteRun<I, E>(parts: SuiteParts<I, E>): SuiteRun<I, E> {
  const failure = new AbortController();
  const limit = parts.concurrency ?? 1;
  let run: Promise<OpenRun<I, E>> | undefined;
  const started = (): Promise<OpenRun<I, E>> => {
    run ??= parts.start(failure.signal);
    return run;
  };
  const ahead = lookAhead(parts, limit, failure);
  // The run ends with the `set checks` test, so every case must run before it.
  let checksStarted = false;
  return {
    async runCase(evalCase, signal, hooks) {
      const current = await started();
      if (checksStarted) throw new Error(outOfOrder(parts.name, evalCase.id));
      if (limit === 1) return parts.runCase(current, evalCase, signal, hooks);
      // The signal of the runner's test aborts the cases in flight: they have no test of their own yet.
      const aborted = () => failure.abort(signal?.reason);
      if (signal?.aborted) aborted();
      else signal?.addEventListener('abort', aborted, { once: true });
      try {
        const result = ahead.start(current, evalCase.id);
        if (result === undefined) return parts.runCase(current, evalCase, failure.signal, hooks);
        return await result;
      } finally {
        signal?.removeEventListener('abort', aborted);
      }
    },
    async runChecks() {
      checksStarted = true;
      await ahead.settled();
      return checksReport((await (await started()).finish()).checks, parts.declared);
    },
    select(names) {
      if (run === undefined && limit !== 1) ahead.select(names);
    },
    async end() {
      // When the run did not start, the tests reported the error.
      const current = await run?.catch(() => undefined);
      failure.abort(new Error('the suite ended'));
      await ahead.settled();
      if (current === undefined) return [];
      return problems(await current.finish(), {
        cases: parts.cases,
        tokenBudget: parts.tokenBudget,
        checksStarted,
      });
    },
  };
}

/** The cases that a definition suite with a `concurrency` above 1 runs ahead of their tests. */
interface LookAhead<I, E> {
  /**
   * Starts the next cases, up to the limit, and gives the report of the case when it started. A
   * case that did not start (a sibling threw first) has none.
   */
  start(current: OpenRun<I, E>, caseId: string): Promise<TestReport> | undefined;
  /** Runs only these cases, in this order. */
  select(names: readonly string[]): void;
  /** Waits for every case that started. */
  settled(): Promise<unknown>;
}

/** A case that throws aborts `failure`, and so the cases that run beside it. */
function lookAhead<I, E>(
  parts: SuiteParts<I, E>,
  limit: number,
  failure: AbortController,
): LookAhead<I, E> {
  let queue = parts.cases;
  const pending = new Map<string, Promise<TestReport>>();
  let active = 0;
  let next = 0;
  return {
    start(current, caseId) {
      while (active < limit && next < queue.length && !failure.signal.aborted) {
        const evalCase = queue[next++] as EvalCase<I, E>;
        active++;
        const result = parts
          .runCase(current, evalCase, undefined, undefined)
          .catch((error: unknown) => {
            failure.abort(error);
            throw error;
          })
          .finally(() => {
            active--;
          });
        pending.set(evalCase.id, result);
        // The runner may not await this case until a later test. Observe failures now.
        void result.catch(() => {});
      }
      return pending.get(caseId);
    },
    select(names) {
      const byId = new Map(parts.cases.map((evalCase) => [evalCase.id, evalCase]));
      queue = names.flatMap((caseId) => byId.get(caseId) ?? []);
    },
    settled: () => Promise.allSettled(pending.values()),
  };
}

/** Runs `fn` on the first call. A later call, for example the retry of a test, gets that result. */
function once(fn: SuiteTest['run']): SuiteTest['run'] {
  let result: Promise<TestReport> | undefined;
  return (signal, hooks) => {
    result ??= fn(signal, hooks);
    return result;
  };
}

/** Random or changed order can run `set checks`, which ends the run, before a case. */
function outOfOrder(suite: string, caseId: string): string {
  return `${suite} > ${caseId} ran after "${CHECKS_TEST}", which ends the run. The tests of an eval must run in order: do not randomize or reorder them.`;
}
