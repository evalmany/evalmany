// The part of `createSuite` and `createTestSuite` that does not depend on the form of the eval: the
// tests, the one run of each test, the order of the cases and the set checks, and close().
import { misuse } from './brands.js';
import { failureReason, SuiteEnded } from './errors.js';
import type { CaseCompleted } from './events.js';
import type { StartRunOptions } from './options.js';
import type { OpenRun } from './run.js';
import { checksReport, problems, type TestReport } from './test-report.js';
import { describeValue } from './text.js';
import type { EvalCase, Score } from './types.js';
import { labelMapKey } from './validate.js';

/** The identity scope of a collecting context. An adapter gets one from `createSuiteScopes`. */
export interface SuiteScope {
  /** @internal */
  reserve(
    name: string,
    labels: Readonly<Record<string, string>> | undefined,
    privateLabels?: boolean,
  ): () => void;
}

interface ScopedSuites {
  scope: SuiteScope;
  identities: Set<string>;
  open: number;
}

/** Creates an adapter-owned scope lookup, with one shared scope for a runner without a file. */
export function createSuiteScopes(): (file: string | undefined) => SuiteScope {
  const scopes = new Map<string | undefined, ScopedSuites>();
  return (file) => {
    const current = scopes.get(file);
    if (current !== undefined) return current.scope;
    const scope: SuiteScope = {
      reserve(name, labels, privateLabels) {
        // A retained scope value can be used again after the old file's last suite closed.
        const active = scopes.get(file) ?? created;
        const labelText = labelMapKey(labels);
        const identity = JSON.stringify([name, labelText]);
        if (active.identities.has(identity)) {
          throw misuse(
            new TypeError(
              `eval ${describeValue(name)} has two suites with the same labels${privateLabels ? '' : ` ${labelText}`} in ${file ?? 'the fileless runner scope'}; give each eval a unique name or labels`,
            ),
          );
        }
        active.identities.add(identity);
        if (active.open++ === 0) scopes.set(file, active);
        return () => {
          if (--active.open === 0) {
            active.identities.clear();
            scopes.delete(file);
          }
        };
      },
    };
    const created: ScopedSuites = { scope, identities: new Set(), open: 0 };
    scopes.set(file, created);
    return scope;
  };
}

/**
 * The options of `evalSuite` in every runner adapter: the options of `startRun` except `signal`,
 * plus `name` and `concurrency`. Definition suites can run cases ahead of their runner tests.
 * The runner selects their names before the first case starts. Vitest, Jest and node:test
 * give a suite with no `reporters` one `jsonlFile` that writes to
 * `eval-results/` (`withDefaultReporters` in `@evalmany/core/node`).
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
  /** True for the final set-check test, not for a case. */
  readonly setChecks?: true;
  /**
   * Runs the test and returns what the runner does with it (`TestReport`). `signal` is the abort
   * signal of the runner's test. With definition-form look-ahead it aborts all in-flight cases;
   * otherwise it stops this case only. `hooks` let the adapter check each trial of a test-form case.
   * A test runs once. A second call, for example when the runner retries the test, gets the first
   * result. The promise rejects when the test cannot run: the run did not start, the case ran after
   * `set checks`, or `filter` threw.
   */
  run(signal?: AbortSignal, hooks?: TrialHooks): Promise<TestReport>;
}

/** The tests of one eval, for a runner. `createSuite` and `createTestSuite` make it. */
export interface Suite {
  /** The suite name: the `name` option, or else the eval name. */
  readonly name: string;
  /** Whether the runner can schedule this suite's case tests concurrently. */
  readonly concurrent: boolean;
  /**
   * Binds the suite to its collecting scope and lists its tests in order, with `set checks`
   * last when present. Use the scope returned by the adapter's `createSuiteScopes()` lookup.
   */
  testsFor(scope: SuiteScope): readonly SuiteTest[];
  /** Supplies selected names and, when known, their runner targets. Call before the first test. */
  select(names: readonly string[], testTarget?: (caseId: string) => CaseCompleted['test']): void;
  /**
   * Ends the run and closes the reporters. Call it once from a hook that runs after the tests.
   * It aborts the `ctx.signal` of a trial that still runs, such as a test the runner abandoned.
   * Each reporter gets at most the larger of `trialTimeoutMs` and 120 s to finish its events and
   * close. It rejects so that the runner fails the suite, with one line for each problem: a reporter
   * threw or timed out, the run stopped early, cases ran but none reached a verdict, a failed or
   * errored check or failed look-ahead case that its runner test did not report, running skips
   * made a set check partial, or a token budget counted no tokens. Without this hook such a run
   * could pass. When no test ran, or the run did not start, it only releases the declaration;
   * the tests already reported a start error.
   */
  close(): Promise<void>;
}

/** What `buildSuite` needs to know about an eval that was validated. */
export interface SuiteParts<I, E> {
  name: string;
  evalName: string;
  labels?: Readonly<Record<string, string>> | undefined;
  privateLabels?: boolean;
  cases: readonly EvalCase<I, E>[];
  caseById(id: string): EvalCase<I, E> | undefined;
  modes?: ReadonlyMap<string, 'only' | 'skip'>;
  concurrency?: number;
  concurrent?: boolean;
  hasChecks: boolean;
  /** The stack frames of the call that declared the suite, for a failure of the set checks. */
  declared: string;
  /** The `tokenBudget` option of the run, for the line of `close()` about a budget that counted nothing. */
  tokenBudget?: number | undefined;
  /** Starts the run. The first test that runs calls it, once. */
  start(signal: AbortSignal, testTarget: RunSpecTarget): Promise<OpenRun<I, E>>;
  /** Runs one case in the run and tells what its test does. */
  runCase(
    run: OpenRun<I, E>,
    evalCase: EvalCase<I, E>,
    signal: AbortSignal | undefined,
    hooks: TrialHooks | undefined,
  ): Promise<TestReport>;
}

type RunSpecTarget = ((caseId: string) => CaseCompleted['test']) | undefined;

export function buildSuite<I, E>(parts: SuiteParts<I, E>): Suite {
  const run = suiteRun(parts);
  const tests: SuiteTest[] = parts.cases.map((evalCase) => {
    const mode = parts.modes?.get(evalCase.id);
    return {
      name: evalCase.id,
      ...(mode !== undefined && { mode }),
      run: once((signal, hooks) => run.runCase(evalCase, signal, hooks)),
    };
  });
  if (parts.hasChecks)
    tests.push({
      name: CHECKS_TEST,
      setChecks: true,
      run: once((signal) => run.runChecks(signal)),
    });
  let bound: SuiteScope | undefined;
  let release: (() => void) | undefined;
  let closed = false;
  return {
    name: parts.name,
    concurrent: parts.concurrent ?? false,
    testsFor(scope) {
      if (typeof scope?.reserve !== 'function') {
        throw misuse(
          new TypeError('Suite.testsFor: a SuiteScope is required; use createSuiteScopes()'),
        );
      }
      if (bound === undefined) {
        if (!closed) release = scope.reserve(parts.evalName, parts.labels, parts.privateLabels);
        bound = scope;
      } else if (bound !== scope) {
        throw misuse(
          new TypeError(
            `Suite.testsFor: ${describeValue(parts.name)} is bound to a different scope; declare a new suite`,
          ),
        );
      }
      return tests;
    },
    select: (names, testTarget) => run.select(names, testTarget),
    async close() {
      closed = true;
      try {
        const lines = await run.end();
        if (lines.length > 0) throw new Error(lines.join('\n'));
      } finally {
        const unregister = release;
        release = undefined;
        unregister?.();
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
  runChecks(signal: AbortSignal | undefined): Promise<TestReport>;
  select(names: readonly string[], testTarget: RunSpecTarget): void;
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
  const lookAhead = parts.concurrency !== undefined && parts.concurrency > 1;
  const limit = parts.concurrent ? Infinity : (parts.concurrency ?? 1);
  let run: Promise<OpenRun<I, E>> | undefined;
  let opened: OpenRun<I, E> | undefined;
  let closing: Promise<string[]> | undefined;
  let testTarget: RunSpecTarget;
  const started = (): Promise<OpenRun<I, E>> => {
    if (run === undefined) {
      const { promise, resolve, reject } = Promise.withResolvers<OpenRun<I, E>>();
      run = promise;
      try {
        void parts.start(failure.signal, testTarget).then((current) => {
          opened = current;
          resolve(current);
        }, reject);
      } catch (error) {
        reject(error);
      }
    }
    return run;
  };
  const admission = caseAdmission(parts, limit, lookAhead, failure, () => closing !== undefined);
  // The run ends with the `set checks` test, so every case must run before it.
  let checksStarted = false;
  let checksReported = false;

  async function finishSuite(): Promise<string[]> {
    // Record earlier cutoffs before shutdown blocks the rest of the queue.
    if (opened !== undefined) admission.stopWaiting(opened);
    failure.abort(new SuiteEnded('the suite ended'));
    // Do not let an abandoned runner test publish late evidence during close.
    const current = opened ?? (await run?.catch(() => undefined));
    const lines: string[] = [];
    if (lookAhead) await admission.settled(lines);
    if (current !== undefined) {
      const result = await current.finish();
      const diagnostics = current.diagnostics;
      const reported =
        diagnostics === undefined ? result : { summary: result.summary, ...diagnostics };
      for (const line of problems(reported, {
        coverage: current.coverage,
        tokenBudget: parts.tokenBudget,
        checksReported,
      }))
        lines.push(line);
    }
    return lines;
  }

  return {
    async runCase(evalCase, signal, hooks) {
      if (closing !== undefined) return { status: 'skip', message: 'run aborted' };
      const current = await started();
      if (closing !== undefined) return { status: 'skip', message: 'run aborted' };
      if (checksStarted) throw new Error(outOfOrder(parts.name, evalCase.id));
      if (!lookAhead) {
        return admission.start(current, evalCase, signal, hooks);
      }
      // The signal of the runner's test aborts the cases in flight: they have no test of their own yet.
      const aborted = () => failure.abort(signal?.reason);
      if (signal?.aborted) aborted();
      else signal?.addEventListener('abort', aborted, { once: true });
      try {
        return await admission.start(current, evalCase, failure.signal, hooks);
      } finally {
        signal?.removeEventListener('abort', aborted);
      }
    },
    async runChecks(signal) {
      const interrupted = () => closing !== undefined || signal?.aborted === true;
      if (interrupted()) return { status: 'skip', message: 'run aborted' };
      checksStarted = true;
      await admission.settled();
      if (interrupted()) return { status: 'skip', message: 'run aborted' };
      const current = await started();
      if (interrupted()) return { status: 'skip', message: 'run aborted' };
      const result = await current.finish();
      if (interrupted()) return { status: 'skip', message: 'run aborted' };
      const report = checksReport(current.diagnostics?.checks ?? result.checks, parts.declared);
      checksReported = report.status === 'fail';
      return report;
    },
    select(names, target) {
      if (run !== undefined) return;
      testTarget = target;
      if (lookAhead) admission.select(names);
    },
    end() {
      if (closing === undefined) {
        const { promise, resolve } = Promise.withResolvers<string[]>();
        closing = promise;
        resolve(finishSuite());
      }
      return closing;
    },
  };
}

/** Requested and look-ahead cases share the same capacity. */
interface CaseAdmission<I, E> {
  /** Reserves a slot for the requested case, fills spare slots, then gives its report. */
  start(
    current: OpenRun<I, E>,
    requested: EvalCase<I, E>,
    signal: AbortSignal | undefined,
    hooks: TrialHooks | undefined,
  ): Promise<TestReport>;
  /** Runs only these cases, in this order. */
  select(names: readonly string[]): void;
  /** Settles queued requests against the time at which close started. */
  stopWaiting(current: OpenRun<I, E>): void;
  /** Waits for the admitted cases, optionally collecting failures not reported by a test. */
  settled(unreported?: string[]): Promise<void>;
}

/** A case that throws aborts `failure`, and so the cases that run beside it. */
function caseAdmission<I, E>(
  parts: SuiteParts<I, E>,
  limit: number,
  lookAhead: boolean,
  failure: AbortController,
  closed: () => boolean,
): CaseAdmission<I, E> {
  let queue = parts.cases;
  const pending = new Map<string, { result: Promise<TestReport>; reported: boolean }>();
  let active = 0;
  let next = 0;
  type Waiter = { resume(now?: number): void; next?: Waiter };
  let head: Waiter | undefined;
  let tail: Waiter | undefined;
  function drainWaiters(now?: number): void {
    while (head !== undefined && (active < limit || closed())) {
      const waiter = head;
      head = waiter.next;
      if (head === undefined) tail = undefined;
      waiter.resume(now);
    }
  }
  function admit(
    current: OpenRun<I, E>,
    evalCase: EvalCase<I, E>,
    signal?: AbortSignal,
    hooks?: TrialHooks,
  ) {
    const { promise: result, resolve, reject } = Promise.withResolvers<TestReport>();
    const entry = { result, reported: false };
    pending.set(evalCase.id, entry);
    // The runner may not await this case until a later test. Observe failures now.
    void result.catch(() => {});

    async function dispatch(): Promise<void> {
      active++;
      try {
        resolve(await parts.runCase(current, evalCase, signal, hooks));
      } catch (error) {
        if (lookAhead) failure.abort(error);
        reject(error);
      } finally {
        active--;
        drainWaiters();
      }
    }
    // Publish the case first: its filter or task can close the suite from inside dispatch.
    if (active < limit) {
      void dispatch();
    } else {
      const waiter: Waiter = {
        resume(now) {
          const blocked = current.skipBlockedCase(evalCase, signal, now);
          if (blocked === undefined && !closed()) void dispatch();
          else resolve({ status: 'skip', message: blocked?.reason ?? 'run aborted' });
        },
      };
      if (tail === undefined) head = waiter;
      else tail.next = waiter;
      tail = waiter;
    }
    return entry;
  }

  function fillAhead(current: OpenRun<I, E>, requestedId: string) {
    let own = pending.get(requestedId);
    while (active < limit && next < queue.length && !failure.signal.aborted) {
      const evalCase = queue[next] as EvalCase<I, E>;
      if (pending.has(evalCase.id)) {
        next++;
        continue;
      }
      const isRequested = evalCase.id === requestedId;
      if (!isRequested && own === undefined && active + 1 === limit) break;
      next++;
      const entry = admit(current, evalCase);
      if (isRequested) own = entry;
    }
    return own;
  }
  return {
    start(current, requested, signal, hooks) {
      let own = lookAhead ? fillAhead(current, requested.id) : undefined;
      // A runner test can be outside the current window. It uses the same admission record.
      if (own === undefined) {
        if (closed()) return Promise.resolve({ status: 'skip', message: 'run aborted' });
        own = admit(current, requested, signal, hooks);
      }
      own.reported = true;
      return own.result;
    },
    select(names) {
      queue = names.flatMap((id) => parts.caseById(id) ?? []);
    },
    stopWaiting(current) {
      if (head !== undefined) drainWaiters(current.clock.now());
    },
    async settled(unreported) {
      for (const [id, entry] of pending) {
        try {
          const report = await entry.result;
          if (unreported !== undefined && !entry.reported && report.status === 'fail')
            unreported.push(`${id}: ${failureReason(report.error)}`);
        } catch (error) {
          if (unreported !== undefined && !entry.reported)
            unreported.push(`${id}: ${failureReason(error)}`);
        }
      }
    },
  };
}

/** Runs `fn` on the first call. A later call, for example the retry of a test, gets that result. */
function once(fn: SuiteTest['run']): SuiteTest['run'] {
  let result: Promise<TestReport> | undefined;
  return (signal, hooks) => {
    if (result === undefined) {
      const { promise, resolve, reject } = Promise.withResolvers<TestReport>();
      result = promise;
      try {
        resolve(fn(signal, hooks));
      } catch (error) {
        reject(error);
      }
    }
    return result;
  };
}

/** Random or changed order can run `set checks`, which ends the run, before a case. */
function outOfOrder(suite: string, caseId: string): string {
  return `${suite} > ${caseId} ran after "${CHECKS_TEST}", which ends the run. The tests of an eval must run in order: do not randomize or reorder them.`;
}
