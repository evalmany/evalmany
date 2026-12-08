// The trial of a test of the test form: it calls the body with the trial context and `run` and
// `score`, and decides the outcome from what the body did. `createTestSuite` (test-form.ts) declares
// the tests and gives each trial to `runBody`.
import { misuse, read } from './brands.js';
import { failureReason, isFailure, isSkipSignal } from './errors.js';
import { canonicalAt, NotJson, RUN_LEVELS } from './json.js';
import { observePromiseRejection } from './promises.js';
import { pinScorer } from './score.js';
import type { MatcherContext, RefusedFeature, TrialHooks } from './suite.js';
import { callerFrames } from './test-report.js';
import { describeValue, errorMessage } from './text.js';
import { checkedScore, type TrialFrame, type TrialVerdict, thrownScore } from './trial.js';
import type { EvalCase, Score, Scorer, Task, TrialContext } from './types.js';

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
   * `<scorer name>: <reason>`, when the score does not pass, so the trial fails. `output` is what
   * the scorer scores: the output of the task, or evidence that the test builds from it, as a
   * metric judge reads it. Its type is the output type of the scorer.
   */
  score<S, E>(scorer: Scorer<I, S, E>, output: S, expected?: E): Promise<Score>;
}

/** The body of a test: one call for each trial. */
export type EvalTestBody<I, O> = (ctx: EvalTestContext<I, O>) => unknown;

/** What the trials of one case share: the input of the case and the error of each failing trial. */
export interface CaseState {
  input?: { text: string; trial: number };
  failures: Map<number, unknown>;
}

/** What the trial of a body needs. */
export interface BodyInput<I, O> {
  task: Task<I, O>;
  body: EvalTestBody<I, O>;
  evalCase: EvalCase<undefined, undefined>;
  state: CaseState;
  hooks: TrialHooks | undefined;
}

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

/**
 * The work of one trial of the test form: calls the body with a new context, and decides the
 * outcome from what the body did (`bodyVerdict`).
 */
export async function runBody<I, O>(
  frame: TrialFrame,
  input: BodyInput<I, O>,
): Promise<TrialVerdict> {
  const calls = bodyCalls(frame, input);
  const context = bodyContext(frame.ctx, calls);
  const bodyWork = (): Promise<unknown> => {
    checkDispatch(frame);
    return Promise.resolve(input.body(context));
  };
  try {
    let thrown: { error: unknown } | undefined;
    let bodyError: { error: unknown } | undefined;
    let fromHook = true;
    try {
      const withinTrial = input.hooks?.withinTrial;
      fromHook = withinTrial !== undefined;
      if (withinTrial === undefined) await bodyWork();
      else
        await withinTrial(
          bodyMatcher(calls),
          observeBody(bodyWork, (error) => {
            bodyError = { error };
          }),
        );
    } catch (error) {
      if (fromHook && (bodyError === undefined || !Object.is(bodyError.error, error)))
        return { stop: error };
      thrown = { error };
    }
    return bodyVerdict(frame, input, calls, thrown);
  } finally {
    frame.finishWork();
  }
}

function observeBody(
  body: () => Promise<unknown>,
  record: (error: unknown) => void,
): () => Promise<unknown> {
  return () => {
    try {
      const pending = body();
      // Observe, but do not replace, the promise: an extra await changes when the body ends.
      void pending.catch(record);
      return pending;
    } catch (error) {
      record(error);
      throw error;
    }
  };
}

/** Rechecks the effective deadline at the user callback, after any hook or validation work. */
function checkDispatch(frame: TrialFrame): void {
  if (frame.ended) throw frame.ctx.signal.reason;
}

/** The `run` and `score` calls of one trial, the scores that they recorded, and their problems. */
interface BodyCalls<I, O> {
  run(input: I): Promise<O>;
  score<S, E>(scorer: Scorer<I, S, E>, output: S, expected?: E): Promise<Score>;
  reject(error: unknown): never;
  /** Finalizes the scores in call order, ending with the body's implicit assertion. */
  finishScores(assertion: Score): Score[];
  /**
   * The first error of a call that ends the trial in `error`, also when the body caught it: a call
   * that core refused, or a scorer that threw a value about infrastructure.
   */
  readonly problem: { error: unknown } | undefined;
  /** The first call that the body did not await, or that did not settle before the body ended. */
  unawaited(): Call | undefined;
}

function bodyCalls<I, O>(
  frame: TrialFrame,
  { task, evalCase, state }: BodyInput<I, O>,
): BodyCalls<I, O> {
  const { ctx } = frame;
  const scores: Score[] = [];
  let nextSlot = 0;
  let filled = 0;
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
    if (frame.ended) return endedCall('run');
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
    return tracked(
      'run',
      site,
      frame.call(task, input, (error) => (problem ??= { error })),
    );
  };

  const score = <S, E>(scorer: Scorer<I, S, E>, output: S, expected?: E): Promise<Score> => {
    // The frames of this call, for the assertion error of a score that does not pass.
    const site = callerFrames(score);
    if (frame.ended) return endedCall('score');
    const accepted = acceptScorer(scorer, scored);
    if (accepted instanceof TypeError) {
      return tracked('score', site, refuse(misuse(accepted, site)));
    }
    scored.add(accepted.name);
    const slot = nextSlot++;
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
      checkDispatch(frame);
      let result: unknown;
      try {
        result = await accepted.score({
          evalCase: scoredCase,
          output,
          ctx: frame.scorerCtx,
          spans: ctx.spans,
        });
      } catch (error) {
        if (isFailure(error)) return thrownScore(accepted, error);
        if (!isSkipSignal(error)) problem ??= { error };
        throw error;
      }
      try {
        return checkedScore(accepted, result);
      } catch (error) {
        problem ??= { error };
        throw error;
      }
    };
    const recordScore = async (): Promise<Score> => {
      const recorded = await runScorer();
      // A score that comes after its trial ended changes nothing.
      if (frame.ended) return recorded;
      scores[slot] = recorded;
      filled++;
      if (recorded.pass) return recorded;
      throw scoreFailure(`${recorded.name}: ${recorded.reason ?? `value ${recorded.value}`}`, site);
    };
    return tracked('score', site, recordScore());
  };

  return {
    run,
    score,
    reject(error) {
      if (!frame.ended) problem ??= { error };
      throw error;
    },
    finishScores(assertion) {
      // A caught scorer skip can leave a hole before a later score.
      if (filled !== scores.length) {
        let next = 0;
        for (const recorded of scores) if (recorded !== undefined) scores[next++] = recorded;
        scores.length = next;
      }
      scores.push(assertion);
      return scores;
    },
    get problem() {
      return problem;
    },
    unawaited: () => calls.find((call) => !(call.awaited && call.settled)),
  };
}

/**
 * The context of the body: every member of the trial context, with its getters and setters
 * (`spans`, `traceId`), and `run` and `score`. A member that the trial context gets later reaches
 * the body without a change here.
 */
function bodyContext<I, O>(
  ctx: TrialContext,
  { run, score }: BodyCalls<I, O>,
): EvalTestContext<I, O> {
  const context = Object.defineProperties({}, Object.getOwnPropertyDescriptors(ctx));
  return Object.assign(context, { run, score }) as EvalTestContext<I, O>;
}

/** The context of an opt-in runner matcher: it scores through `score`, as a direct call does. */
function bodyMatcher<I, O>({ score, reject }: BodyCalls<I, O>): MatcherContext {
  const rejectMatcher = (message: string): never =>
    reject(
      misuse(new TypeError(message), callerFrames(rejectMatcher as (...args: never[]) => unknown)),
    );
  return {
    score: (scorer, output, expected) =>
      score(scorer as Scorer<I, unknown, unknown>, output, expected),
    reject: rejectMatcher,
  };
}

/**
 * The outcome of a trial from what the body did. It returned: `pass`. It threw a value that is not
 * about infrastructure (`isFailure`): an assertion error, the error of a score that does not pass,
 * what the task threw through `run` (a `SyntaxError` of a parser, a `TypeError` of the app), or any
 * other error: `fail`, with the message of the value as the reason of the score `assert`. It threw a
 * value about infrastructure (a timeout, an HTTP error, a network error): `error`. It called
 * `ctx.skip`: `skip`. A `run` or `score` call that core refused (an input that is not JSON, also
 * when the task made it so, an output that core cannot read, another input, a scorer that is not
 * valid or that returned a bad result, a name used twice or `assert`),
 * and a scorer that threw a value about infrastructure, end the trial in `error`, also when the body
 * caught the error. A scorer that threw any other value gives a score that does not pass, with the
 * message as its reason. A `run` or `score` call whose promise the body did not await, or that has
 * not settled when the body ends, ends the trial in `error` too, also when the body threw after it:
 * `expect(run(x)).toBe(y)` compares a promise, and a bare `run(x)` checks nothing. The errors about
 * such mistakes are `misuse` errors: the test error keeps their class.
 */
function bodyVerdict<I, O>(
  frame: TrialFrame,
  { state, hooks }: BodyInput<I, O>,
  calls: BodyCalls<I, O>,
  thrown: { error: unknown } | undefined,
): TrialVerdict {
  // The trial ended first, for example at its time limit: nobody reads what this returns, and the
  // state of the runner belongs to the next trial now.
  if (frame.ended) return { outcome: 'pass', scores: [] };
  try {
    const refusal = hooks?.afterTrial?.();
    // A runner feature may have been used anywhere in the body: point to the suite declaration.
    if (refusal !== undefined) return { stop: misuse(new TypeError(REFUSALS[refusal]), '') };
  } catch (error) {
    return { stop: error };
  }
  // Before the problem of a call: whether that problem came before the body ended depends on
  // timing for a call that the body did not await.
  const unawaited = calls.unawaited();
  if (unawaited !== undefined) {
    throw misuse(new TypeError(`${unawaited.name}() was not awaited`), unawaited.frames);
  }
  if (calls.problem !== undefined) throw calls.problem.error;
  if (thrown === undefined) {
    return {
      outcome: 'pass',
      scores: calls.finishScores({ name: ASSERT, version: '1', value: 1, pass: true }),
    };
  }
  const { error: bodyError } = thrown;
  if (!isFailure(bodyError)) throw bodyError;
  state.failures.set(frame.ctx.trial, bodyError);
  return {
    outcome: 'fail',
    scores: calls.finishScores({
      name: ASSERT,
      version: '1',
      value: 0,
      pass: false,
      reason: failureReason(bodyError),
    }),
  };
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
  observePromiseRejection(promise);
  return promise;
}

/**
 * The rejection of a `run` or `score` call that the body makes after its trial ended (a time limit,
 * a stopped run). The trial has its result, so a body that does not await the call must not make an
 * unhandled rejection: the runner would fail the test that happens to run then. A body that awaits
 * the call gets the error.
 */
function endedCall(call: Call['name']): Promise<never> {
  const rejected = Promise.reject(new Error(`${call}: the trial has ended`));
  void rejected.catch(() => undefined);
  return rejected;
}

/**
 * The scorer as `score` accepts it, with the identity it has now (`pinScorer`), or why `score`
 * refuses it. Core reads each field once, and records and runs what it read.
 */
function acceptScorer<I, S, E>(
  scorer: Scorer<I, S, E>,
  scored: ReadonlySet<string>,
): Scorer<I, S, E> | TypeError {
  const name = read(scorer, 'name');
  const version = read(scorer, 'version');
  const score = read(scorer, 'score');
  for (const [field, value] of [
    ['name', name],
    ['version', version],
  ] as const) {
    if (typeof value !== 'string' || value === '') {
      return new TypeError(
        `score: scorer.${field} must be a non-empty string, got ${describeValue(value)}`,
      );
    }
  }
  if (typeof score !== 'function') {
    return new TypeError(`score: scorer.score must be a function, got ${describeValue(score)}`);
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
  return pinScorer(scorer, name as string, version as string, score as Scorer<I, S, E>['score']);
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
