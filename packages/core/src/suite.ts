// The part of `createSuite` and `createTestSuite` that does not depend on the form of the eval: the
// tests, the one run of each test, the order of the cases and the set checks, and close().
import { misuse } from './marks.js';
import { checksReport, problems, type TestReport } from './report.js';
import type { Run, StartRunOptions } from './run.js';
import type { EvalCase, Score } from './types.js';
import { describeValue } from './util.js';

// Each test file owns its declarations until all its suites close. No process-wide registry.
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
  name?: string;
  /** Cases that run at the same time, as in `runEval`. Default: 1. Definition form only. */
  concurrency?: number;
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
   * Reporter completion is bounded by the trial timeout. It rejects,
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
  start(signal: AbortSignal): Promise<Run<I, E>>;
  /** Runs one case in the run and tells what its test does. */
  runCase(
    run: Run<I, E>,
    evalCase: EvalCase<I, E>,
    signal: AbortSignal | undefined,
    hooks: TrialHooks | undefined,
  ): Promise<TestReport>;
}

export function buildSuite<I, E>(parts: SuiteParts<I, E>): Suite {
  const { name } = parts;
  const release = registerSuite(parts.evalName, parts.labels, parts.declared);
  const failure = new AbortController();
  const limit = parts.concurrency ?? 1;
  let queue = parts.cases;
  const pending = new Map<string, Promise<TestReport>>();
  let active = 0;
  let next = 0;
  // The first test that runs starts the run. Thus a name filter that drops every test starts no
  // run, and no reporter writes a file.
  let run: Promise<Run<I, E>> | undefined;
  const started = (): Promise<Run<I, E>> => {
    run ??= parts.start(failure.signal);
    return run;
  };
  // The run ends with the `set checks` test, so every case must run before it.
  let checksStarted = false;

  function lookAhead(current: Run<I, E>): void {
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
  }

  const tests: SuiteTest[] = parts.cases.map((evalCase) => {
    const mode = parts.modes?.get(evalCase.id);
    return {
      name: evalCase.id,
      ...(mode !== undefined && { mode }),
      run: once(async (signal, hooks) => {
        const current = await started();
        if (checksStarted) throw new Error(outOfOrder(name, evalCase.id));
        if (limit === 1) return parts.runCase(current, evalCase, signal, hooks);
        const aborted = () => failure.abort(signal?.reason);
        if (signal?.aborted) aborted();
        else signal?.addEventListener('abort', aborted, { once: true });
        try {
          lookAhead(current);
          const result = pending.get(evalCase.id);
          if (result === undefined) return parts.runCase(current, evalCase, failure.signal, hooks);
          return await result;
        } finally {
          signal?.removeEventListener('abort', aborted);
        }
      }),
    };
  });
  if (parts.hasChecks) {
    tests.push({
      name: CHECKS_TEST,
      run: once(async () => {
        checksStarted = true;
        await Promise.allSettled(pending.values());
        return checksReport((await (await started()).finish()).checks, parts.declared);
      }),
    });
  }

  return {
    name,
    tests,
    select(names) {
      if (run !== undefined || limit === 1) return;
      const byId = new Map(parts.cases.map((evalCase) => [evalCase.id, evalCase]));
      queue = names.flatMap((caseId) => byId.get(caseId) ?? []);
    },
    async close() {
      try {
        // When the run did not start, the tests reported the error.
        const current = await run?.catch(() => undefined);
        failure.abort(new Error('the suite ended'));
        await Promise.allSettled(pending.values());
        const lines =
          current === undefined
            ? []
            : problems(await current.finish(), {
                cases: parts.cases,
                tokenBudget: parts.tokenBudget,
                checksStarted,
              });
        if (lines.length > 0) throw new Error(lines.join('\n'));
      } finally {
        release?.();
      }
    },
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
