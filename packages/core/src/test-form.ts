// The test form of an eval: `describeEval` in each runner adapter. Each test that `it` declares is
// one case, and its body runs as the trials of the case. The run, its events and its reports are
// those of the definition form (run.ts and report.ts); this module adds the declaration, the trial
// that runs a body, and `run` and `score`.
import { failureReason, isFailure, isSkipSignal } from './errors.js';
import { canonicalAt, NotJson, RUN_LEVELS } from './json.js';
import { misuse, read } from './marks.js';
import { requiredPasses } from './policy.js';
import { callerFrames, caseReport, testFormFailure } from './report.js';
import { openRun } from './run.js';
import {
  buildSuite,
  CHECKS_TEST,
  type MatcherContext,
  type RefusedFeature,
  type Suite,
  type SuiteOptions,
  type TrialHooks,
} from './suite.js';
import {
  checkedScore,
  runTrial,
  type TrialFrame,
  type TrialVerdict,
  thrownScore,
} from './trial.js';
import type {
  EvalCase,
  Metadata,
  Score,
  Scorer,
  SetCheck,
  Task,
  TrialContext,
  TrialPolicy,
} from './types.js';
import { describeValue, errorMessage, isPlainObject } from './util.js';
import { requireText, suggestion, validateTestOptions } from './validate.js';

/**
 * The options of `describeEval`: the options of `evalSuite`, the task, the trial policy fields
 * (as in a definition) and the checks.
 */
export interface EvalOptions<I, O> extends Omit<SuiteOptions, 'concurrency'>, TrialPolicy {
  /** The function that `run` calls: usually the app's own entry, `(input, { signal }) => output`. */
  task: Task<I, O>;
  /** Checks over the cases, with unique names. Default: none. */
  checks?: readonly SetCheck[];
}

/** The marks of a case, as in `EvalCase`. A mark that is `null` is not given. */
export interface CaseMarks {
  /** An array of strings. */
  tags?: readonly string[];
  metadata?: Metadata;
  /**
   * Do not run the case. Its outcome is `skip` with this reason, a non-empty string, and no set
   * check covers it.
   */
  skip?: string;
  /**
   * The case is known to fail, for this reason, a non-empty string. A fail becomes `xfail`, a pass
   * becomes `xpass`.
   */
  xfail?: string;
}

/** What the body of a test gets in each trial: the trial context, `run` and `score`. */
export interface EvalTestContext<I, O> extends TrialContext {
  /**
   * Calls the task in this trial with the input and the trial context, and returns its output as it
   * is. Records the attachment `run`. The input must be JSON. The input of the first call of a trial
   * is the input of the case: a later trial whose first call has another input ends in `error`.
   */
  run(input: I): Promise<O>;
  /**
   * Runs the scorer in this trial and records its score. Throws an assertion error,
   * `<scorer name>: <reason>`, when the score does not pass, so the trial fails.
   */
  score<E>(scorer: Scorer<I, O, E>, output: O, expected?: E): Promise<Score>;
}

/** The body of a test: one call for each trial. */
export type EvalTestBody<I, O> = (ctx: EvalTestContext<I, O>) => unknown;

/** The `it` that `describeEval` gives to its callback. Each test is one case, named by the case id. */
export interface EvalIt<I, O> {
  (name: string, body: EvalTestBody<I, O>): void;
  (name: string, marks: CaseMarks, body: EvalTestBody<I, O>): void;
  /**
   * One case for each row. In the name, `$key` stands for the row's `key` field (`$a.b` for a
   * nested field). The `tags`, `metadata`, `skip` and `xfail` fields of a row are the marks of its
   * case. The body gets the row and the context.
   */
  for<T>(
    rows: readonly T[],
  ): (name: string, body: (row: T, ctx: EvalTestContext<I, O>) => unknown) => void;
  /** The runner's `only`. */
  only(name: string, body: EvalTestBody<I, O>): void;
  only(name: string, marks: CaseMarks, body: EvalTestBody<I, O>): void;
  /** The runner's `skip`: the case does not run, as with a name filter. */
  skip(name: string, body: EvalTestBody<I, O>): void;
  skip(name: string, marks: CaseMarks, body: EvalTestBody<I, O>): void;
}

/** The marks that a case takes. Any other key of the marks of `it` is refused. */
const MARKS: readonly string[] = ['tags', 'metadata', 'skip', 'xfail'];

/** The name of the implicit score of a trial: whether the body passed. */
const ASSERT = 'assert';

/** Why the case ends in `error` when a trial used a runner feature that does not combine with trials. */
const REFUSALS: Record<RefusedFeature, string> = {
  'expect.soft':
    'expect.soft does not work in an eval test: a soft failure does not end the trial, and the runner fails the test whatever the verdict; use expect',
  'expect.assertions':
    'expect.assertions and expect.hasAssertions do not work in an eval test: the runner counts the assertions of all the trials of the test',
  snapshot:
    'snapshots do not work in an eval test: each trial asserts on a new output, and the first one that the runner writes becomes the truth; assert on the parts of the output that must hold',
};

type Mode = 'only' | 'skip';

/** A test that `it` declared: the case of the run, its body and its runner mode. */
interface DeclaredTest<I, O> {
  evalCase: EvalCase<undefined, undefined>;
  body: EvalTestBody<I, O>;
  mode?: Mode;
}

/** What the trials of one case share: the input of the case and the error of each failing trial. */
interface CaseState {
  input?: { text: string; trial: number };
  failures: Map<number, unknown>;
}

/**
 * Prepares the tests of an eval of the test form for a runner: `describeEval(name, options,
 * declare)` in each adapter. It validates the name and the options with the rules of `startRun`
 * and `createSuite`, calls `declare` once with `it`, checks each case, and returns a `Suite`, as
 * `createSuite` does. It throws when a value is not valid, so that the test file fails at once, and
 * when no case was declared: a run that ran nothing must not pass. `caller` is the function of the
 * adapter that the app called (`describeEval`): a failure of the set checks points at that call.
 * A second suite with the same eval name and value-equal labels in that file is misuse.
 */
export function createTestSuite<I, O>(
  name: string,
  options: EvalOptions<I, O>,
  declare: (it: EvalIt<I, O>) => void,
  caller: (...args: never[]) => unknown = createTestSuite,
): Suite {
  const declared = callerFrames(caller);
  const { policy, run: runOptions } = validateTestOptions(name, options);
  const checks = options.checks ?? [];
  const tests = new Map(
    declareTests(name, checks.length > 0, declare).map((test) => [test.evalCase.id, test]),
  );
  const cases = [...tests.values()].map(({ evalCase }) => evalCase);
  const modes = new Map<string, Mode>();
  for (const { evalCase, mode } of tests.values()) if (mode) modes.set(evalCase.id, mode);
  const context = { needs: requiredPasses(policy), declared };
  // The state of the trials of each case, and the hooks of the test that runs it. A suite runs once.
  const states = new Map<string, CaseState>();
  const hooks = new Map<string, TrialHooks | undefined>();
  const stateOf = (caseId: string): CaseState => {
    const state = states.get(caseId) ?? { failures: new Map() };
    states.set(caseId, state);
    return state;
  };
  return buildSuite({
    name: options.name ?? name,
    evalName: name,
    labels: runOptions.labels,
    cases,
    modes,
    hasChecks: checks.length > 0,
    declared,
    tokenBudget: runOptions.tokenBudget,
    start: () =>
      openRun({ name, datasetId: name, cases, checks, policy, inSuite: true }, runOptions, {
        trial: (input) =>
          runTrial(input, (frame) =>
            runBody(frame, {
              task: options.task,
              body: (tests.get(input.evalCase.id) as DeclaredTest<I, O>).body,
              evalCase: input.evalCase,
              state: stateOf(input.evalCase.id),
              hooks: hooks.get(input.evalCase.id),
            }),
          ),
        inputText: ({ id }) => states.get(id)?.input?.text,
      }),
    async runCase(run, evalCase, signal, trialHooks) {
      hooks.set(evalCase.id, trialHooks);
      const result = await run.runCase(evalCase, signal && { signal });
      const last = result.trials.findLast((trial) => trial.outcome === 'fail');
      const failed = last && stateOf(evalCase.id).failures.get(last.trial);
      const failure =
        result.outcome === 'fail' && failed !== undefined
          ? testFormFailure(result, context.needs, failed)
          : undefined;
      return caseReport(result, context, failure);
    },
  });
}

/** Calls `declare` with `it`, and returns the tests in the order of the declarations. */
function declareTests<I, O>(
  evalName: string,
  hasChecks: boolean,
  declare: (it: EvalIt<I, O>) => void,
): DeclaredTest<I, O>[] {
  const tests: DeclaredTest<I, O>[] = [];
  // The names that tests took: a set, so that a large table declares in time proportional to its size.
  const names = new Set<string>();
  let open = true;
  const requireOpen = () => {
    if (!open) {
      throw new Error(
        'it: called after the callback of describeEval returned; declare each test inside the callback',
      );
    }
  };
  const add = (caseName: unknown, marks: CaseMarks, body: EvalTestBody<I, O>, mode?: Mode) => {
    requireText('it: name', caseName);
    if (names.has(caseName)) {
      throw new TypeError(
        `eval ${describeValue(evalName)} has two tests named ${describeValue(caseName)}; give each test its own name`,
      );
    }
    if (hasChecks && caseName === CHECKS_TEST) {
      throw new TypeError(
        `eval ${describeValue(evalName)} has a test named "${CHECKS_TEST}", the name of the test for the set checks; rename the test`,
      );
    }
    const evalCase = { id: caseName, input: undefined, ...checkedMarks(caseName, marks) };
    names.add(caseName);
    tests.push({ evalCase, body, ...(mode !== undefined && { mode }) });
  };
  const declareCase = (args: unknown[], mode?: Mode) => {
    requireOpen();
    const [caseName, second, third, ...rest] = args;
    const hasMarks = typeof second !== 'function';
    const body = hasMarks ? third : second;
    if (rest.length > 0 || (!hasMarks && third !== undefined)) {
      throw new TypeError(
        `it(${describeValue(caseName)}): a test of an eval takes no runner options; limit each trial with trialTimeoutMs in the options of describeEval`,
      );
    }
    if (typeof body !== 'function') {
      throw new TypeError(
        `it(${describeValue(caseName)}): the body must be a function, got ${describeValue(body)}`,
      );
    }
    add(caseName, hasMarks ? marksOf(caseName, second) : {}, body as EvalTestBody<I, O>, mode);
  };
  const declareRows =
    <T>(rows: readonly T[]) =>
    (template: string, body: (row: T, ctx: EvalTestContext<I, O>) => unknown) => {
      requireOpen();
      if (!Array.isArray(rows)) {
        throw new TypeError(`it.for: rows must be an array, got ${describeValue(rows)}`);
      }
      requireText('it.for: name', template);
      if (typeof body !== 'function') {
        throw new TypeError(`it.for: the body must be a function, got ${describeValue(body)}`);
      }
      // A table that a loader filled with no row would make the eval smaller and still pass.
      if (rows.length === 0) {
        throw new TypeError(
          `it.for: rows is an empty array; a table needs at least one row (name ${describeValue(template)})`,
        );
      }
      for (const [index, row] of rows.entries()) {
        const marks = Object.fromEntries(
          MARKS.flatMap((key) => (read(row, key) === undefined ? [] : [[key, read(row, key)]])),
        );
        add(nameOf(template, row, index), marks, (ctx) => body(row, ctx));
      }
    };
  const it = Object.assign((...args: unknown[]) => declareCase(args), {
    only: (...args: unknown[]) => declareCase(args, 'only'),
    skip: (...args: unknown[]) => declareCase(args, 'skip'),
    for: declareRows,
  }) as EvalIt<I, O>;
  let returned: unknown;
  try {
    returned = declare(it);
  } finally {
    open = false;
  }
  if (typeof read(returned, 'then') === 'function') {
    // The tests that it declares after its first `await` would throw where nobody sees them.
    Promise.resolve(returned).catch(() => undefined);
    throw new TypeError(
      `the callback of describeEval for eval ${describeValue(evalName)} returned a promise; declare each test before it returns, and load data with a top-level await before describeEval`,
    );
  }
  if (tests.length === 0) {
    throw new TypeError(
      `eval ${describeValue(evalName)} has no tests; declare at least one with it`,
    );
  }
  return tests;
}

/** The marks of `it(name, marks, body)`. A key that is not a mark throws: it is likely a runner option. */
function marksOf(caseName: unknown, marks: unknown): CaseMarks {
  const at = `it(${describeValue(caseName)})`;
  if (!isPlainObject(marks)) {
    throw new TypeError(
      `${at}: the second argument must be the marks of the case or the body, got ${describeValue(marks)}`,
    );
  }
  const unknown = Object.keys(marks).find((key) => !MARKS.includes(key));
  if (unknown !== undefined) {
    const hint =
      unknown === 'timeout'
        ? '; limit each trial with trialTimeoutMs in the options of describeEval'
        : suggestion(unknown, MARKS);
    throw new TypeError(
      `${at}: ${describeValue(unknown)} is not a case mark (tags, metadata, skip, xfail)${hint}`,
    );
  }
  return marks;
}

/**
 * The marks, checked with the rules of a dataset case: they are part of the dataset hash. A mark
 * that is `null` is not given.
 */
function checkedMarks(caseName: string, { tags, metadata, skip, xfail }: CaseMarks): CaseMarks {
  const at = `it(${describeValue(caseName)})`;
  if (tags != null && !(Array.isArray(tags) && tags.every((tag) => typeof tag === 'string'))) {
    throw new TypeError(`${at}: tags must be an array of strings, got ${describeValue(tags)}`);
  }
  if (metadata != null) checkMetadata(at, metadata);
  if (skip != null) requireText(`${at}: skip`, skip);
  if (xfail != null) requireText(`${at}: xfail`, xfail);
  return {
    ...(tags != null && { tags }),
    ...(metadata != null && { metadata }),
    ...(skip != null && { skip }),
    ...(xfail != null && { xfail }),
  };
}

/** Throws unless the metadata is an object that the dataset hash can hold. */
function checkMetadata(at: string, metadata: unknown): void {
  if (!isPlainObject(metadata)) {
    throw new TypeError(`${at}: metadata must be an object, got ${describeValue(metadata)}`);
  }
  try {
    // The text of the dataset hash holds the metadata two levels deep: in the list and the case.
    canonicalAt(metadata, 2);
  } catch (error) {
    throw new TypeError(`${at}: metadata must be a JSON value: ${errorMessage(error)}`);
  }
}

/**
 * The name of the case of a row: each `$key` (`$a.b` for a nested field) is the value of that field,
 * a string as it is and any other value as JSON. A field that the row does not have throws.
 */
function nameOf(template: string, row: unknown, index: number): string {
  return template.replace(/\$([A-Za-z_]\w*(?:\.\w+)*)/g, (_, path: string) => {
    const value = path.split('.').reduce<unknown>((at, key) => read(at, key), row);
    if (value === undefined) {
      throw new TypeError(
        `it.for: row ${index} has no value for $${path} in the name ${describeValue(template)}`,
      );
    }
    return typeof value === 'string' ? value : describeValue(value);
  });
}

/** What the trial of a body needs. */
interface BodyInput<I, O> {
  task: Task<I, O>;
  body: EvalTestBody<I, O>;
  evalCase: EvalCase<undefined, undefined>;
  state: CaseState;
  hooks: TrialHooks | undefined;
}

/**
 * The work of one trial of the test form: calls the body with a new context, and decides the
 * outcome from what the body did. It returned: `pass`. It threw a value that is not about
 * infrastructure (`isFailure`): an assertion error, the error of a score that does not pass, what
 * the task threw through `run` (a `SyntaxError` of a parser, a `TypeError` of the app), or any other
 * error: `fail`, with the message of the value as the reason of the score `assert`. It threw a value
 * about infrastructure (a timeout, an HTTP error, a network error): `error`. It called `ctx.skip`:
 * `skip`. A `run` or `score` call that core refused (an input that is not JSON, another input, a
 * scorer that is not valid or that returned a bad result, a name used twice or `assert`), and a
 * scorer that threw a value about infrastructure, end the trial in `error`, also when the body
 * caught the error. A scorer that threw any other value gives a score that does not pass, with the
 * message as its reason. A `run` or `score` call whose promise the body did not await, or that has
 * not settled when the body ends, ends the trial in `error` too, also when the body threw after it:
 * `expect(run(x)).toBe(y)` compares a promise, and a bare `run(x)` checks nothing. The errors about
 * such mistakes are `misuse` errors: the test error keeps their class.
 */
async function runBody<I, O>(
  frame: TrialFrame,
  { task, body, evalCase, state, hooks }: BodyInput<I, O>,
): Promise<TrialVerdict> {
  const { ctx } = frame;
  const scores: Score[] = [];
  const scored = new Set<string>();
  // Each `run` and `score` call of the trial, in order.
  const calls: Call[] = [];
  let problem: { error: unknown } | undefined;
  let latestInput: I | undefined;
  let tookInput = false;

  /** Records the first error of `run` or `score` that ends the trial in `error`. */
  const refuse = <T>(error: unknown): Promise<T> => {
    problem ??= { error };
    return Promise.reject(error);
  };

  /** The promise of the call, which knows whether the body awaited it. */
  const tracked = <T>(name: Call['name'], frames: string, work: Promise<T>): Promise<T> => {
    const call: Call = { name, frames, awaited: false, settled: false };
    calls.push(call);
    return track(work, call);
  };

  const run = (input: I): Promise<O> => {
    if (frame.ended) return Promise.reject(new Error('run: the trial has ended'));
    // The frames of this call, for the errors of a call that core refuses.
    const site = callerFrames(run);
    let text: string;
    try {
      text = canonicalAt(input, RUN_LEVELS);
    } catch (error) {
      const reason = error instanceof NotJson ? error.reason : errorMessage(error);
      return tracked(
        'run',
        site,
        refuse(misuse(new TypeError(`run: the input must be JSON: ${reason}`), site)),
      );
    }
    if (!tookInput) {
      tookInput = true;
      if (state.input === undefined) state.input = { text, trial: ctx.trial };
      else if (state.input.text !== text) {
        const message = `a case has one input: trial ${ctx.trial} called run with another input than trial ${state.input.trial}`;
        return tracked('run', site, refuse(misuse(new TypeError(message), site)));
      }
    }
    latestInput = input;
    return tracked('run', site, frame.call(task, input));
  };

  const score = <E>(scorer: Scorer<I, O, E>, output: O, expected?: E): Promise<Score> => {
    // The frames of this call, for the assertion error of a score that does not pass.
    const site = callerFrames(score);
    if (frame.ended) return Promise.reject(new Error('score: the trial has ended'));
    const refused = scorerProblem(scorer, scored);
    if (refused !== undefined) return tracked('score', site, refuse(misuse(refused, site)));
    scored.add(scorer.name);
    const { id, tags, metadata } = evalCase;
    const scoredCase: EvalCase<I, E> = {
      id,
      input: latestInput as I,
      ...(tags !== undefined && { tags }),
      ...(metadata !== undefined && { metadata }),
    };
    if (expected !== undefined) scoredCase.expected = expected;
    // A value that is not about infrastructure is a score that does not pass. Anything else ends
    // the trial: in `skip`, or in `error` also when the body catches it.
    const runScorer = async (): Promise<Score> => {
      try {
        return checkedScore(
          scorer,
          await scorer.score({
            evalCase: scoredCase,
            output,
            ctx: frame.scorerCtx,
            spans: ctx.spans,
          }),
        );
      } catch (error) {
        if (isFailure(error)) return thrownScore(scorer, error);
        if (!isSkipSignal(error)) problem ??= { error };
        throw error;
      }
    };
    const recordScore = async (): Promise<Score> => {
      const recorded = await runScorer();
      // A score that comes after its trial ended changes nothing.
      if (frame.ended) return recorded;
      scores.push(recorded);
      if (recorded.pass) return recorded;
      throw scoreFailure(`${recorded.name}: ${recorded.reason ?? `value ${recorded.value}`}`, site);
    };
    return tracked('score', site, recordScore());
  };

  const testCtx = {
    caseId: ctx.caseId,
    trial: ctx.trial,
    signal: ctx.signal,
    attach: ctx.attach,
    log: ctx.log,
    span: ctx.span,
    get spans() {
      return ctx.spans;
    },
    addUsage: ctx.addUsage,
    metric: ctx.metric,
    skip: ctx.skip,
    run,
    score,
  } as EvalTestContext<I, O>;
  Object.defineProperty(testCtx, 'traceId', {
    enumerable: true,
    get: () => ctx.traceId,
    // The setter of the trial context checks the value, and `undefined` clears it.
    set(value: unknown) {
      Reflect.set(ctx, 'traceId', value);
    },
  });

  const rejectMatcher = (message: string): never => {
    throw misuse(
      new TypeError(message),
      callerFrames(rejectMatcher as (...args: never[]) => unknown),
    );
  };
  const matcher: MatcherContext = {
    score: (scorer, output, expected) =>
      score(scorer as Scorer<I, O, unknown>, output as O, expected),
    reject: rejectMatcher,
  };
  const bodyWork = (): Promise<unknown> => Promise.resolve(body(testCtx));

  try {
    let thrown: { error: unknown } | undefined;
    try {
      const withinTrial = hooks?.withinTrial;
      if (withinTrial === undefined) await bodyWork();
      else await withinTrial(matcher, bodyWork);
    } catch (error) {
      thrown = { error };
    }
    // The trial ended first, for example at its time limit: nobody reads what this returns, and the
    // state of the runner belongs to the next trial now.
    if (frame.ended) return { outcome: 'pass', scores: [] };
    const refusal = hooks?.afterTrial?.();
    // No frame: the runner feature was used somewhere in the body, so the test error gets the frames
    // of the call that declared the suite.
    if (refusal !== undefined) return { stop: misuse(new TypeError(REFUSALS[refusal]), '') };
    // Before the problem of a call: whether that problem came before the body ended depends on
    // timing for a call that the body did not await.
    const unawaited = calls.find((call) => !(call.awaited && call.settled));
    if (unawaited !== undefined) {
      throw misuse(new TypeError(`${unawaited.name}() was not awaited`), unawaited.frames);
    }
    if (problem !== undefined) throw problem.error;
    if (thrown === undefined) {
      return {
        outcome: 'pass',
        scores: [...scores, { name: ASSERT, version: '1', value: 1, pass: true }],
      };
    }
    const { error: bodyError } = thrown;
    if (!isFailure(bodyError)) throw bodyError;
    state.failures.set(ctx.trial, bodyError);
    const reason = failureReason(bodyError);
    return {
      outcome: 'fail',
      scores: [...scores, { name: ASSERT, version: '1', value: 0, pass: false, reason }],
    };
  } finally {
    frame.finishWork();
  }
}

/** A `run` or `score` call of a trial: where the body made it, and whether it awaited the call. */
interface Call {
  name: 'run' | 'score';
  /** The stack frames of the call in the body. */
  frames: string;
  /** The body called `then` on the promise: `await`, `.then`, `.catch`, `Promise.all`, a matcher. */
  awaited: boolean;
  settled: boolean;
}

/**
 * The promise of a `run` or `score` call. It is a `Promise` whose class is not `Promise`, so that
 * `await` calls its `then`, as `.catch`, `.finally`, `Promise.all` and the `resolves` matchers do:
 * then the call is awaited. Its own promises (`then`, `catch`) are plain promises.
 */
class CallPromise<T> extends Promise<T> {
  static override get [Symbol.species](): PromiseConstructor {
    return Promise;
  }

  /** The call; a promise that a static method of the class made has none. */
  declare call?: Call;

  // biome-ignore lint/suspicious/noThenProperty: a subclass of Promise records that the body awaited it
  override then<A = T, B = never>(
    onFulfilled?: ((value: T) => A | PromiseLike<A>) | null,
    onRejected?: ((reason: unknown) => B | PromiseLike<B>) | null,
  ): Promise<A | B> {
    if (this.call !== undefined) this.call.awaited = true;
    return super.then(onFulfilled, onRejected);
  }
}

/**
 * The promise that `run` or `score` returns for the work of the call. A rejection of a promise that
 * the body did not await is no unhandled rejection: the trial ends in `error` for the call instead.
 */
function track<T>(work: Promise<T>, call: Call): Promise<T> {
  const promise = new CallPromise<T>((resolve, reject) => {
    work.then(
      (value) => {
        call.settled = true;
        resolve(value);
      },
      (error: unknown) => {
        call.settled = true;
        reject(error);
      },
    );
  });
  promise.call = call;
  // The method of `Promise`, not the one of the class: this handler does not await the call.
  void Promise.prototype.then.call(promise, undefined, () => undefined);
  return promise;
}

/** Why `score` refuses the scorer, or `undefined`. */
function scorerProblem(scorer: unknown, scored: ReadonlySet<string>): TypeError | undefined {
  const name = read(scorer, 'name');
  for (const field of ['name', 'version'] as const) {
    const value = read(scorer, field);
    if (typeof value !== 'string' || value === '') {
      return new TypeError(
        `score: scorer.${field} must be a non-empty string, got ${describeValue(value)}`,
      );
    }
  }
  if (typeof read(scorer, 'score') !== 'function') {
    return new TypeError(
      `score: scorer.score must be a function, got ${describeValue(read(scorer, 'score'))}`,
    );
  }
  if (name === ASSERT) {
    return new TypeError(
      `score: the name "${ASSERT}" is reserved for the implicit score of the test body`,
    );
  }
  if (scored.has(name as string)) {
    return new TypeError(
      `score: a scorer named ${describeValue(name)} already scored this trial; give each scorer a name`,
    );
  }
  return undefined;
}

/**
 * The error of a score that does not pass, with the frames of the `score` call. It is a plain
 * `Error`, so it fails the trial as any value that is not about infrastructure does. It is not named
 * `AssertionError`: Jest rewrites such an error as a failure of `node:assert`, with a made-up hint
 * and no message of ours.
 */
function scoreFailure(message: string, frames: string): Error {
  const error = new Error(message);
  error.stack = frames === '' ? `Error: ${message}` : `Error: ${message}\n${frames}`;
  return error;
}
