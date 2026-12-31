// The evals of the contract suite, and how each test file declares them. They do not depend on a
// runner: each adapter declares them with its own `evalSuite`, and scripts/contract.mjs compares
// the results with expected.mjs.

import { AssertionError, strictEqual } from 'node:assert';
import { setImmediate as checkpoint, setTimeout as sleep } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import {
  defineEval,
  type EvalCase,
  type EvalDefinition,
  type Reporter,
  rate,
  type Scorer,
  type SetCheck,
  type TrialContext,
  tag,
} from '@evalmany/core';
import type { EvalIt, EvalOptions, EvalTestBody, SuiteOptions } from '@evalmany/core/adapter';
import { jsonlFile } from '@evalmany/core/node';
import { canonicalJson, errorMessage, isPlainObject } from '@evalmany/core/util';

/**
 * The step of each trial in turn. The last step repeats. `slow` gives the right answer after
 * SLOW_MS, and `hang` never answers. SLOW_MS is real time: it must outlast the runner timeouts of
 * the contract configs (100 ms), which run on real timers. `spend` uses the token budget of the
 * `token budget` suite, and gives the right answer. `throw` fails as a call to a server that is
 * down does: its cause has the code `ECONNREFUSED`, so the error is about infrastructure and ends
 * the trial in `error`. `invariant` throws the error of a check in the app: nothing in it is about
 * infrastructure, so the trial ends in `fail`.
 */
type Script = readonly (
  | 'right'
  | 'wrong'
  | 'throw'
  | 'invariant'
  | 'skip'
  | 'slow'
  | 'hang'
  | 'spend'
)[];
const SLOW_MS = 300;
const TOKEN_BUDGET = 10;

/**
 * The config that the suites `run options` and `form checks` give their run. RunStarted must record
 * it with its hash (expected.mjs has both).
 */
const CONFIG = { model: 'contract', effort: 'low' };

/**
 * The reporters that the suites of a test file share. scripts/contract.mjs reads the events of each
 * run from this directory: jsonlFile writes one file per run, also when suites share it.
 */
const { EVALMANY_CONTRACT_EVENTS: eventsDir } = process.env;
const reporters: Reporter[] = eventsDir ? [jsonlFile({ dir: eventsDir })] : [];

/** A reporter that fails when the run starts, as a results file that cannot be created does. */
const failingReporter: Reporter = {
  onEvent(event) {
    if (event.type === 'RunStarted') throw new Error('disk full');
  },
};

/** A reporter that takes SLOW_MS to close, as an upload does. */
const slowReporter: Reporter = {
  onEvent() {
    // It keeps nothing.
  },
  async close() {
    await sleep(SLOW_MS);
  },
};

async function task(script: Script, ctx: TrialContext): Promise<string> {
  const step = script[Math.min(ctx.trial, script.length) - 1] ?? 'wrong';
  if (step === 'throw') {
    const cause = Object.assign(new Error('connection refused'), { code: 'ECONNREFUSED' });
    throw new Error(`task failed in trial ${ctx.trial}`, { cause });
  }
  if (step === 'invariant') throw new Error('invariant broken');
  if (step === 'skip') ctx.skip('no test account');
  if (step === 'hang') return new Promise<string>(() => {});
  if (step === 'spend') {
    ctx.addUsage({ inputTokens: TOKEN_BUDGET });
    return 'right';
  }
  if (step !== 'slow') return step;
  await sleep(SLOW_MS);
  return 'right';
}

const exact: Scorer<Script, string> = {
  name: 'exact',
  version: '1',
  score: ({ output }) => ({
    value: Number(output === 'right'),
    pass: output === 'right',
    reason: `expected right, got ${output}`,
  }),
};

function scripted(
  name: string,
  cases: EvalCase<Script>[],
  extra: Pick<EvalDefinition<Script, string>, 'trials' | 'verdict' | 'earlyStop' | 'checks'>,
): EvalDefinition<Script, string> {
  return defineEval({ name, dataset: { id: name, cases }, task, scorers: [exact], ...extra });
}

/** All covered cases must pass. */
function check(name: string, where?: string): SetCheck {
  return rate({ name, ...(where && { where: tag(where) }) }).atLeast(1);
}

/** Each case outcome, a failing set check and a passing set check. */
const outcomes = scripted(
  'outcomes',
  [
    { id: 'passes', input: ['right'], tags: ['core', 'stable'] },
    { id: 'fails', input: ['wrong'], tags: ['core'] },
    { id: 'flaky', input: ['wrong', 'right'], tags: ['core', 'stable'] },
    { id: 'errors', input: ['throw'] },
    { id: 'invariant', input: ['invariant'] },
    { id: 'known-bug', input: ['wrong'], xfail: 'bug 7' },
    { id: 'fixed-bug', input: ['right'], xfail: 'bug 8' },
    { id: 'not-ready', input: ['right'], skip: 'needs a live model' },
    { id: 'no-account', input: ['skip'] },
  ],
  {
    trials: 3,
    verdict: 'majority',
    checks: [check('core cases pass', 'core'), check('stable cases pass', 'stable')],
  },
);

/** Set checks that pass. */
const passingChecks = scripted(
  'passing checks',
  [
    { id: 'first', input: ['right'] },
    { id: 'second', input: ['right'] },
  ],
  { checks: [check('all cases pass')] },
);

/**
 * `ran` keeps its passing verdict with only one of three counted trials. `no-account` skips,
 * and `not-ready` is marked `skip`. The check over all cases has both case and trial gaps.
 */
const partialChecks = scripted(
  'partial checks',
  [
    { id: 'ran', input: ['right', 'skip'], tags: ['ran'] },
    { id: 'no-account', input: ['skip'] },
    { id: 'not-ready', input: ['right'], skip: 'not ready' },
  ],
  {
    trials: 3,
    verdict: { atLeast: 1 },
    earlyStop: false,
    checks: [
      rate({ name: 'all cases pass', over: 'trials' }).atLeast(1),
      check('ran cases pass', 'ran'),
    ],
  },
);

/** A check over known marks is complete even when an unrelated case skips at runtime. */
const knownMarks = scripted(
  'known marks',
  [
    { id: 'known-bug', input: ['wrong'], xfail: 'bug 7', tags: ['known'] },
    { id: 'fixed-bug', input: ['right'], xfail: 'bug 8', tags: ['known'] },
    { id: 'no-account', input: ['skip'] },
  ],
  { trials: 3, verdict: 'majority', checks: [check('known only', 'known')] },
);

/**
 * For a suite with the run options `filter` (it drops `dropped`), `partialChecks`, `labels` and
 * `config`.
 */
const runOptions = scripted(
  'run options',
  [
    { id: 'kept', input: ['right'] },
    { id: 'dropped', input: ['right'] },
  ],
  { checks: [check('all cases pass')] },
);

/** An error case: its test fails with an infrastructure error. */
const errors = scripted('errors', [{ id: 'broken', input: ['throw'] }], {});

/** A definition that core refuses (no scorers): declaring its suite throws, and no run starts. */
const invalid: EvalDefinition<Script, string> = {
  ...scripted('invalid', [{ id: 'case', input: ['right'] }], { checks: [check('all cases pass')] }),
  scorers: [],
};

/**
 * A definition whose case has `skip: false`, as a user writes it by mistake: a mark is a reason,
 * a non-empty string. Core refuses it, so declaring its suite throws, and no run starts.
 */
const falseSkipMark: EvalDefinition<Script, string> = scripted(
  'false skip mark',
  [{ id: 'case', input: ['right'], skip: false as never }],
  {},
);

/** For a suite with failingReporter: its tests pass, and the suite reports the reporter error. */
const reporterErrors = scripted('reporter errors', [{ id: 'first', input: ['right'] }], {
  checks: [check('all cases pass')],
});

/** A case that runs longer than the test timeout of the contract configs. */
const testTimeout = scripted('test timeout', [{ id: 'slow', input: ['slow'] }], {});

/** A case that never answers, for a suite with trialTimeoutMs. */
const trialTimeout = scripted('trial timeout', [{ id: 'hangs', input: ['hang'] }], {});

/**
 * For a suite with slowReporter. It has no set checks, so the hook that ends the suite closes the
 * reporters, and that takes longer than the hook timeout of the contract configs.
 */
const slowClose = scripted('slow close', [{ id: 'first', input: ['right'] }], {});

/**
 * For a suite with the option `tokenBudget`: the first case uses the whole budget, so the second
 * does not start, and its test skips. No test fails, but the run stopped early, so the suite fails
 * when it closes.
 */
const overBudget = scripted(
  'token budget',
  [
    { id: 'first', input: ['spend'] },
    { id: 'second', input: ['right'] },
  ],
  {},
);

/** Look-ahead overlaps cases, but the set check still gets results in dataset order. */
const concurrentIds = ['overlap-first', 'overlap-second', 'overlap-third'];
let concurrentActive = 0;
let concurrentPeak = 0;
const concurrentCases = defineEval({
  name: 'concurrency',
  dataset: { cases: concurrentIds.map((id) => ({ id, input: ['right'] as Script })) },
  trials: 2,
  earlyStop: false,
  task: async (_script, ctx) => {
    concurrentPeak = Math.max(concurrentPeak, ++concurrentActive);
    await Promise.resolve();
    concurrentActive--;
    ctx.metric('contractPeak', concurrentPeak);
    return 'right';
  },
  scorers: [exact],
  checks: [
    {
      name: 'dataset order',
      evaluate: (results) => {
        const pass = results.map((result) => result.caseId).join(',') === concurrentIds.join(',');
        return { value: Number(pass), pass };
      },
    },
  ],
});

const runGuard = scripted(
  'run guard',
  [
    { id: 'guard-hangs', input: ['hang'] },
    { id: 'guard-not-started', input: ['right'] },
  ],
  {},
);
const errorGuard = scripted(
  'error guard',
  [
    { id: 'guard-errors', input: ['throw'] },
    { id: 'guard-not-started', input: ['right'] },
  ],
  {},
);

/** An eval with no case. Its suite would have no test, so nothing could report the problem. */
const noCases = scripted('no cases', [], {});

/**
 * Every case skips itself, as a task does without a test account. No test fails, but no case
 * ran to a verdict, so the suite fails when it closes.
 */
const allSkipped = scripted(
  'all skipped',
  [
    { id: 'first', input: ['skip'] },
    { id: 'second', input: ['skip'] },
  ],
  {},
);

/**
 * For a suite with no `reporters` option: the adapter writes its run to `eval-results/` in the
 * working directory, where scripts/contract.mjs reads it.
 */
const defaultReporter = scripted('default reporter', [{ id: 'first', input: ['right'] }], {});

/** For a suite with `reporters: []`: it records nothing. */
const noReporters = scripted('no reporters', [{ id: 'first', input: ['right'] }], {});

/**
 * Declares the suite of `refused`, which must throw `message`, and returns an eval named `name`
 * whose test reports what the call threw. The call is here, at the top level of the test file,
 * where an app makes it.
 */
function declaring(
  evalSuite: EvalSuite,
  name: string,
  refused: EvalDefinition<Script, string>,
  message: string,
): EvalDefinition<Script, string> {
  let thrown = 'the call did not throw';
  try {
    evalSuite(refused);
  } catch (error) {
    thrown = errorMessage(error);
  }
  const cases: EvalCase<Script>[] = [{ id: 'declaring the suite throws', input: ['right'] }];
  return defineEval({
    name,
    dataset: { id: name, cases },
    // The message of `startRun` for the same definition. `exact` passes on `right`.
    task: async () => (thrown === message ? 'right' : thrown),
    scorers: [exact],
  });
}

/**
 * An object that another realm made, as `fetch().json()` returns in Jest and in Vitest with
 * `vmThreads`: its prototype is not the `Object.prototype` of this realm. `node:vm` makes one in
 * every runner.
 */
function fromAnotherRealm(json: string): unknown {
  return runInNewContext(`(${json})`);
}

/** Passes when the output is a plain object with the same JSON as the expected value. */
const sameJson: Scorer<unknown, unknown, unknown> = {
  name: 'same json',
  version: '1',
  score: ({ output, evalCase }) => {
    const pass =
      isPlainObject(output) && canonicalJson(output) === canonicalJson(evalCase.expected);
    return {
      value: Number(pass),
      pass,
      reason: `expected ${JSON.stringify(evalCase.expected)}, got ${JSON.stringify(output)}`,
    };
  },
};

/** The dataset and the output hold objects of another realm. Each must count as a plain JSON object. */
const foreignRealm = defineEval({
  name: 'foreign realm',
  dataset: {
    id: 'foreign realm',
    cases: [
      {
        id: 'object',
        input: fromAnotherRealm('{ "answer": "right" }'),
        expected: fromAnotherRealm('{ "answer": "right" }'),
      },
    ],
  },
  task: async (input) => fromAnotherRealm(JSON.stringify(input)),
  scorers: [sameJson],
});

/**
 * The trial timeout of the `abort` suite. The runner must abort the test long before it: the
 * driver (scripts/contract.mjs) tells an abort by the runner from the trial timeout.
 */
const ABORT_TRIAL_TIMEOUT_MS = 20_000;

/**
 * A case whose task waits until the runner aborts the test, for the `abort` suite. The task
 * calls `running` when it starts: the test file of each runner makes that abort the test, in the
 * way of the runner. The task then prints why its signal aborted. A signal that the adapter did
 * not connect to the test aborts at the trial timeout instead, and the line says so.
 */
function abortable(running: () => void): EvalDefinition<Script, string> {
  const cases: EvalCase<Script>[] = [{ id: 'hangs', input: ['hang'] }];
  return defineEval({
    name: 'abort',
    dataset: { id: 'abort', cases },
    task: async (_script, ctx) => {
      const { promise: aborted, resolve } = Promise.withResolvers<void>();
      ctx.signal.addEventListener(
        'abort',
        () => {
          console.log(`aborted: ${ctx.signal.reason?.name}: ${ctx.signal.reason?.message}`);
          resolve();
        },
        { once: true },
      );
      running();
      await aborted;
      return 'right';
    },
    scorers: [exact],
  });
}

/** The `describeEval` of an adapter. */
export type DescribeEval = <I, O>(
  name: string,
  options: EvalOptions<I, O>,
  declare: (it: EvalIt<I, O>) => void,
) => void;

/** What `expect(actual)` gives, as far as the evals of the test form use it. */
export interface Matchers {
  /** Throws the assertion error of the runner when `actual` is not `expected`. */
  toBe(expected: unknown): void;
}

/**
 * The `expect` of a runner, as far as the evals of the test form use it. Vitest and Jest pass their
 * own `expect`, and node:test, which has none, passes `assertExpect`.
 */
export type Expect = (actual: unknown) => Matchers;

/** Proves a native case overlap and that checks wait for the last test's teardown. */
export function nativeConcurrency(
  describeEval: DescribeEval,
  assertForCase: (id: string, output: string) => unknown,
  finished: ReadonlySet<string>,
): void {
  for (const concurrent of [true, undefined]) {
    let active = 0;
    let peak = 0;
    const ids = ['first', 'second'];
    describeEval(
      concurrent ? 'native concurrency' : 'native serial',
      {
        ...(concurrent && { concurrent }),
        reporters,
        trials: 2,
        async task(input: string, ctx) {
          peak = Math.max(peak, ++active);
          await checkpoint();
          active--;
          ctx.metric('contractPeak', peak);
          return input;
        },
        checks: [
          {
            name: 'all trials',
            evaluate(results) {
              const pass =
                results.map(({ caseId }) => caseId).join(',') === ids.join(',') &&
                results.every(
                  ({ caseId, trials }) =>
                    trials.length === 2 &&
                    trials.every(({ scores }) =>
                      scores.every(({ name }) => name === 'assert' || name === caseId),
                    ),
                ) &&
                (!concurrent || ids.every((id) => finished.has(id)));
              return { value: Number(pass), pass };
            },
          },
        ],
      },
      (it) => {
        for (const id of ids) it(id, async ({ run }) => assertForCase(id, await run(id)));
      },
    );
  }
}

/** A cancelled test cannot cut short its sibling or discard the sibling's recorded evidence. */
export function nativeCaseAbort(describeEval: DescribeEval, cancel: () => void): void {
  const started = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  const trials: unknown[] = [];
  const attachments: unknown[] = [];
  const verify: Reporter = {
    onEvent(event) {
      if (event.type === 'TrialCompleted' && event.caseId === 'survives') {
        trials.push([event.trial, event.outcome, event.spans?.map(({ spanId }) => spanId)]);
      }
      if (
        event.type === 'AttachmentAdded' &&
        event.caseId === 'survives' &&
        event.name === 'kept'
      ) {
        attachments.push([event.trial, event.value]);
      }
      if (event.type === 'RunCompleted') {
        strictEqual(canonicalJson(trials), '[[1,"pass",["span-1"]],[2,"pass",["span-2"]]]');
        strictEqual(canonicalJson(attachments), '[[1,1],[2,2]]');
      }
    },
  };
  describeEval(
    'native case abort',
    {
      concurrent: true,
      task: (input: string) => input,
      trials: 2,
      reporters: [...reporters, verify],
    },
    (it) => {
      it('cancelled', async () => {
        started.resolve();
        await released.promise;
      });
      it('survives', async (ctx) => {
        await started.promise;
        if (ctx.trial === 1) {
          cancel();
          released.resolve();
          await checkpoint();
        }
        ctx.attach('kept', ctx.trial);
        ctx.span({ name: 'survived', spanId: `span-${ctx.trial}`, status: 'ok', attributes: {} });
        strictEqual(await ctx.run('sibling output'), 'sibling output');
      });
    },
  );
}

/**
 * A custom matcher, which the runner's types do not know. Vitest and Jest register it with
 * `expect.extend(matchers)`, and `assertExpect` has it too. Its message is the same in every
 * runner: `expected right, got <actual>`.
 */
interface RightMatcher {
  toBeRight(): void;
}

interface PassMatcher {
  readonly not: PassMatcher;
  toPass<E>(scorer: Scorer<Script, string, E>, expected?: E): Promise<void>;
}

type OrdinaryTest = (name: string, body: () => Promise<void>) => unknown;

/** The custom matcher `toBeRight`, for `expect.extend` in Vitest and Jest. */
export const matchers = {
  toBeRight(received: unknown) {
    return { pass: received === 'right', message: () => `expected right, got ${String(received)}` };
  },
};

/** `expect` for node:test: `node:assert`. It is here, so that the failure points at an eval. */
export const assertExpect = (actual: unknown): Matchers & RightMatcher => ({
  toBe: (expected) => strictEqual(actual, expected),
  toBeRight: () => {
    if (actual !== 'right') {
      throw new AssertionError({ message: `expected right, got ${String(actual)}` });
    }
  },
});

/** The body of a test: it runs the script, and the output must be right. */
function rightAnswer(expect: Expect, script: Script): EvalTestBody<Script, string> {
  return async ({ run }) => {
    expect(await run(script)).toBe('right');
  };
}

/**
 * The cases of `outcomes` in the test form: pass, fail, a flaky case that passes by majority, an
 * error, a failure that the task throws, a known failure and a fixed one (the `xfail` mark), a
 * `skip` mark, and a task that skips itself. The results are those of `outcomes`, except that a
 * failure is the assertion error of the body, not a failed score. One more case fails with a custom
 * matcher: Vitest throws an `Error` for it, which is no assertion error by name.
 */
function formOutcomes(describeEval: DescribeEval, expect: Expect): void {
  describeEval(
    'form outcomes',
    {
      task,
      trials: 3,
      verdict: 'majority',
      checks: [check('core cases pass', 'core'), check('stable cases pass', 'stable')],
      reporters,
    },
    (it) => {
      it('passes', { tags: ['core', 'stable'] }, rightAnswer(expect, ['right']));
      it('fails', { tags: ['core'] }, async (ctx) => {
        ctx.log('contract evidence');
        expect(await ctx.run(['wrong'])).toBe('right');
      });
      it('flaky', { tags: ['core', 'stable'] }, rightAnswer(expect, ['wrong', 'right']));
      it('errors', rightAnswer(expect, ['throw']));
      it('invariant', rightAnswer(expect, ['invariant']));
      it('known-bug', { xfail: 'bug 7' }, rightAnswer(expect, ['wrong']));
      it('fixed-bug', { xfail: 'bug 8' }, rightAnswer(expect, ['right']));
      it('not-ready', { skip: 'needs a live model' }, rightAnswer(expect, ['right']));
      it('no-account', rightAnswer(expect, ['skip']));
      // The runner's own skip: the runner does not run the test, as with a name filter.
      it.skip('not started', rightAnswer(expect, ['right']));
      it('custom matcher', async ({ run }) => {
        (expect(await run(['wrong'])) as unknown as RightMatcher).toBeRight();
      });
    },
  );
}

function formMatchers(describeEval: DescribeEval, expect: Expect, test: OrdinaryTest): void {
  const expected: Scorer<Script, string, string> = {
    name: 'expected',
    version: '1',
    score: ({ output, evalCase }) => {
      const pass = output === evalCase.expected;
      return { value: Number(pass), pass };
    },
  };
  const unavailable: Scorer<Script, string> = {
    name: 'unavailable',
    version: '1',
    score: () => {
      throw Object.assign(new Error('model unavailable'), { status: 503 });
    },
  };
  describeEval('form matchers', { task, reporters }, (it) => {
    it('passing score', async ({ run }) => {
      await (expect(await run(['right'])) as Matchers & PassMatcher).toPass(exact);
    });
    it('failing score', async ({ run }) => {
      await (expect(await run(['wrong'])) as Matchers & PassMatcher).toPass(exact);
    });
    it('expected value', async ({ run }) => {
      await (expect(await run(['right'])) as Matchers & PassMatcher).toPass(expected, 'right');
    });
    it('infrastructure', async ({ run }) => {
      await (expect(await run(['right'])) as Matchers & PassMatcher).toPass(unavailable);
    });
    it('negated score', async ({ run }) => {
      await (expect(await run(['right'])) as Matchers & PassMatcher).not.toPass(exact);
    });
    it('caught negated score', async ({ run }) => {
      let calls = 0;
      const refused: Scorer<Script, string> = {
        name: 'refused',
        version: '1',
        score: () => {
          calls++;
          return { value: 1, pass: true };
        },
      };
      try {
        await (expect(await run(['right'])) as Matchers & PassMatcher).not.toPass(refused);
      } catch {}
      expect(calls).toBe(0);
    });
  });
  test('matcher outside trial', async () => {
    let calls = 0;
    const outside: Scorer<Script, string> = {
      name: 'outside',
      version: '1',
      score: () => {
        calls += 1;
        return { value: 1, pass: true };
      },
    };
    const [result] = await Promise.allSettled([
      (expect('right') as Matchers & PassMatcher).toPass(outside),
    ]);
    expect(result?.status).toBe('rejected');
    if (result?.status === 'rejected') {
      expect(errorMessage(result.reason)).toBe(
        'toPass: call it inside a running trial of describeEval',
      );
    }
    expect(calls).toBe(0);
  });
  matcherTimeoutIsolation(describeEval, expect);
}

function matcherTimeoutIsolation(describeEval: DescribeEval, expect: Expect): void {
  const secondStarted = Promise.withResolvers<void>();
  const lateScore = Promise.withResolvers<PromiseSettledResult<void>>();
  const outputs: string[] = [];
  const recorded: { trial: number; outcome: string; scores: unknown }[] = [];
  const isolated: Scorer<Script, string> = {
    name: 'isolated',
    version: '1',
    score: ({ output }) => {
      outputs.push(output);
      return { value: 1, pass: true };
    },
  };
  const verify: Reporter = {
    onEvent(event) {
      if (event.type === 'TrialCompleted') {
        recorded.push({ trial: event.trial, outcome: event.outcome, scores: event.scores });
      }
      if (event.type === 'RunCompleted') {
        strictEqual(
          canonicalJson(recorded),
          canonicalJson([
            { trial: 1, outcome: 'error', scores: [] },
            {
              trial: 2,
              outcome: 'pass',
              scores: [
                { name: 'isolated', version: '1', value: 1, pass: true },
                { name: 'assert', version: '1', value: 1, pass: true },
              ],
            },
          ]),
        );
      }
    },
  };
  describeEval(
    'matcher timeout isolation',
    {
      task,
      reporters: [...reporters, verify],
      trials: 1,
      errorRetries: 1,
      // This tests a real timeout: trial 1 cannot finish until trial 2 starts.
      trialTimeoutMs: 1000,
    },
    (it) => {
      it('late continuation', async ({ run, trial }) => {
        const output = await run(['right']);
        if (trial === 1) {
          await secondStarted.promise;
          const [result] = await Promise.allSettled([
            (expect('stale') as Matchers & PassMatcher).toPass(isolated),
          ]);
          if (result !== undefined) lateScore.resolve(result);
          return;
        }
        secondStarted.resolve();
        const result = await lateScore.promise;
        expect(result.status).toBe('rejected');
        if (result.status === 'rejected') {
          expect(errorMessage(result.reason)).toBe('score: the trial has ended');
        }
        await (expect(output) as Matchers & PassMatcher).toPass(isolated);
        expect(canonicalJson(outputs)).toBe(canonicalJson(['right']));
      });
    },
  );
}

/** One test for each row of a table, and `score` in place of an assertion. */
function formRows(describeEval: DescribeEval): void {
  const rows = [
    { name: 'right', script: ['right'], tags: ['rows'] },
    { name: 'wrong', script: ['wrong'], metadata: { topic: 'billing' } },
  ] satisfies {
    name: string;
    script: Script;
    tags?: string[];
    metadata?: Record<string, string>;
  }[];
  describeEval('form rows', { task, checks: [check('all cases pass')], reporters }, (it) => {
    it.for(rows)('row $name', async (row, { run, score }) => {
      await score(exact, await run(row.script));
    });
  });
}

/**
 * Set checks over tests that skip, as in `partial checks`, and the labels and the config of the
 * run, as in `run options`.
 */
function formChecks(describeEval: DescribeEval, expect: Expect): void {
  describeEval(
    'form checks',
    {
      task,
      checks: [check('all cases pass'), check('ran cases pass', 'ran')],
      labels: { source: 'contract' },
      config: CONFIG,
      reporters,
    },
    (it) => {
      it('ran', { tags: ['ran'] }, rightAnswer(expect, ['right']));
      it('no-account', rightAnswer(expect, ['skip']));
      it('not-ready', { skip: 'not ready' }, rightAnswer(expect, ['right']));
    },
  );
}

/**
 * Two `describeEval` blocks in one file with their own trial policies. A block is its own eval, so
 * each records its own `RunStarted.policy`, and its cases decide by its own bar. Both declare the
 * same three cases. In `strict`, a verdict needs 16 passes in 20 trials: `all right` stops at its
 * 16th pass, `all wrong` at its 5th failure (16 passes are no longer possible), and `fifteen right`
 * has 15 right answers and runs all 20 trials. In `majority`, 2 of 3 trials decide: `all right` and
 * `fifteen right` pass at the 2nd trial, and `all wrong` fails at the 2nd.
 */
function formPolicies(describeEval: DescribeEval, expect: Expect): void {
  const fifteenRight: Script = [...Array.from({ length: 15 }, () => 'right' as const), 'wrong'];
  const declare = (it: EvalIt<Script, string>) => {
    it('all right', rightAnswer(expect, ['right']));
    it('all wrong', rightAnswer(expect, ['wrong']));
    it('fifteen right', rightAnswer(expect, fifteenRight));
  };
  const strict = { task, trials: 20, verdict: { atLeast: 16 }, reporters } as const;
  describeEval('form policy strict', strict, declare);
  describeEval(
    'form policy majority',
    { task, trials: 3, verdict: 'majority', reporters },
    declare,
  );
}

/** What only the test form has: each test ends in `error`. */
function formErrors(describeEval: DescribeEval, expect: Expect): void {
  describeEval('form errors', { task, trials: 3, verdict: 'majority', reporters }, (it) => {
    // A case has one input: the second trial calls `run` with another one.
    it('another input', async ({ run, trial }) => {
      expect(await run(trial === 1 ? ['right'] : ['right', 'right'])).toBe('right');
    });
    // The body returns before the score settles.
    it('unawaited score', async ({ run, score }) => {
      void score(exact, await run(['right']));
    });
    // The body never awaits the call, so it checks nothing.
    it('unawaited run', async ({ run }) => {
      void run(['right']);
    });
  });
}

/**
 * A body that outlives its trial. The trial timeout ends the case in `error`, and the body then
 * calls `run`, which the trial refuses, and does not await the call. The runner must report the
 * timeout and nothing else: a late call is no unhandled rejection.
 */
function formLateCall(describeEval: DescribeEval): void {
  describeEval('form late call', { task, reporters, trialTimeoutMs: 50 }, (it) => {
    it('unawaited run', async ({ run, signal }) => {
      const timedOut = Promise.withResolvers<void>();
      signal.addEventListener('abort', () => timedOut.resolve(), { once: true });
      await timedOut.promise;
      void run(['right']);
    });
  });
}

/**
 * A trial that calls `ctx.skip` after the counted trials decided the verdict keeps the verdict. A
 * majority of 3 trials decides at the 2nd, and early stop is off, so the 3rd trial runs after the
 * verdict: `passes then skips` still passes, and `fails then skips` still fails, so its test
 * fails. A skip while the verdict is open (`skips while open`, in the 2nd trial) ends the case in
 * `skip`, with the trial that passed.
 */
function formSkipAfterVerdict(describeEval: DescribeEval, expect: Expect): void {
  const skippingIn =
    (skippingTrial: number, script: Script): EvalTestBody<Script, string> =>
    async ({ run, trial, skip }) => {
      if (trial === skippingTrial) skip('quota exceeded');
      expect(await run(script)).toBe('right');
    };
  describeEval(
    'form skip after verdict',
    { task, trials: 3, verdict: 'majority', earlyStop: false, reporters },
    (it) => {
      it('passes then skips', skippingIn(3, ['right']));
      it('fails then skips', skippingIn(3, ['wrong']));
      it('skips while open', skippingIn(2, ['right']));
    },
  );
}

/** The message of the error that `it` throws for an empty `xfail`. */
const EMPTY_XFAIL = 'it("empty mark"): xfail must be a non-empty string, got ""';

/**
 * A mark is a non-empty string, so `it(name, { xfail: '' }, body)` throws when the block is
 * declared, and the block registers no test. The test of `form marks` reports what the call
 * threw, as `declaring` does for a definition.
 */
function formMarks(describeEval: DescribeEval, expect: Expect): void {
  let thrown = 'the call did not throw';
  try {
    describeEval('form empty xfail', { task, reporters }, (it) => {
      it('empty mark', { xfail: '' }, rightAnswer(expect, ['right']));
    });
  } catch (error) {
    thrown = errorMessage(error);
  }
  describeEval(
    'form marks',
    { task: async (_script: Script) => (thrown === EMPTY_XFAIL ? 'right' : thrown), reporters },
    (it) => {
      it('declaring the test throws', rightAnswer(expect, ['right']));
    },
  );
}

/** A second declaration of the same eval and labels must not hide the first run in history. */
function formDuplicate(describeEval: DescribeEval, expect: Expect): void {
  let thrown = 'the duplicate did not throw';
  const prefix =
    'eval "form duplicate" has two suites with the same labels {"model":"m","prompt":"p"} in ';
  describeEval(
    'form duplicate',
    {
      task: async (_script: Script) => (thrown.startsWith(prefix) ? 'right' : thrown),
      labels: { model: 'm', prompt: 'p' },
      reporters,
    },
    (it) => it('duplicate suite throws', rightAnswer(expect, ['right'])),
  );
  try {
    describeEval(
      'form duplicate',
      { task, name: 'another display name', labels: { prompt: 'p', model: 'm' }, reporters },
      (it) => {
        it('must not register', rightAnswer(expect, ['right']));
      },
    );
  } catch (error) {
    thrown = errorMessage(error);
  }
}

/**
 * Runner hooks surround cases, not trials. Each case gets one setup and teardown, and its three
 * trials share the setup. A dedicated test file keeps these hooks out of other evals.
 */
function formLifecycle(
  describeEval: DescribeEval,
  expect: Expect,
  beforeEach: (hook: () => void) => unknown,
  afterEach: (hook: () => void) => unknown,
  afterAll: (hook: () => void) => unknown,
): void {
  let setups = 0;
  let teardowns = 0;
  let previous = 0;
  let fixture = { calls: 0 };
  beforeEach(() => {
    strictEqual(teardowns, setups);
    setups++;
    fixture = { calls: 0 };
  });
  afterEach(() => {
    teardowns++;
    strictEqual(teardowns, setups);
  });
  afterAll(() => {
    strictEqual(teardowns, setups);
  });
  describeEval('form lifecycle', { task, trials: 3, reporters }, (it) => {
    const body = (): EvalTestBody<Script, string> => {
      let caseSetup = 0;
      return async ({ run, trial }) => {
        if (trial === 1) {
          strictEqual(setups, previous + 1);
          caseSetup = setups;
          previous = setups;
        }
        strictEqual(setups, caseSetup);
        strictEqual(++fixture.calls, trial);
        expect(await run(['right'])).toBe('right');
      };
    };
    it('hook-first', body());
    it('hook-second', body());
  });
}

/** What a runner gives to the evals of its refused features, besides its `expect`. */
export interface RunnerFeatures {
  /** The runner's `expect(actual)` has `toMatchInlineSnapshot`. */
  inlineSnapshot?: boolean;
  /** Installs the runner's fake timers. The test file uses real timers again after each test. */
  fakeTimers?: () => void;
  /** Installs a call-through spy on setTimeout; the test file restores it after the case. */
  spyTimer?: () => void;
  /** Spies on the real timeout while other timer APIs use a fake clock. */
  spyRealTimerWithOtherFakes?: () => void;
  /** Installs fake timers and then a call-through spy on the fake setTimeout. */
  spyFakeTimer?: () => void;
  /** Jest's legacy timers lack the marker of the modern fake clock. */
  legacyTimers?: () => void;
  realTimers?: () => void;
}

/**
 * The `expect` of Vitest and Jest, with the features that do not combine with trials: `soft` (only
 * Vitest) and assertion counting. A runner that lacks a feature has no such property.
 */
export type RunnerExpect = Expect & {
  soft?: Expect;
  assertions?: (count: number) => void;
  hasAssertions?: () => void;
};

/**
 * A runner feature that does not combine with trials: the adapter refuses it, and the case ends in
 * `error` with a message that says why. One test for each feature that the runner has.
 */
function formRefusals(
  describeEval: DescribeEval,
  expect: RunnerExpect,
  {
    inlineSnapshot,
    fakeTimers,
    spyTimer,
    spyRealTimerWithOtherFakes,
    spyFakeTimer,
    legacyTimers,
    realTimers,
  }: RunnerFeatures,
): void {
  describeEval('form refusals', { task, reporters }, (it) => {
    // A soft failure does not end the trial, and Vitest fails the test whatever the verdict.
    if (expect.soft) {
      it('soft assertion', async ({ run }) => {
        expect.soft?.(await run(['wrong'])).toBe('right');
      });
    }
    // The runner counts the assertions of all the trials of the test.
    if (expect.assertions) {
      it('expected assertions', async ({ run }) => {
        expect.assertions?.(1);
        expect(await run(['right'])).toBe('right');
      });
    }
    if (expect.hasAssertions) {
      it('has assertions', async ({ run }) => {
        expect.hasAssertions?.();
        expect(await run(['right'])).toBe('right');
      });
    }
    // Each trial asserts on a new output. The snapshot matches, so the runner writes no file.
    if (inlineSnapshot) {
      it('snapshot', async ({ run }) => {
        const assertion = expect(await run(['right'])) as Matchers & {
          toMatchInlineSnapshot(snapshot: string): void;
        };
        assertion.toMatchInlineSnapshot('"right"');
      });
    }
  });
  for (const errorRetries of [0, 1]) {
    describeEval(
      `form timeout with ${errorRetries} retries`,
      {
        task,
        reporters,
        trialTimeoutMs: 50,
        errorRetries,
      },
      (it) => {
        it('plain hang', async ({ trial }) => {
          if (trial === 1) await new Promise<void>(() => {});
        });
        it('dirty expect', async ({ trial }) => {
          if (trial !== 1) return;
          expect.assertions?.(11);
          expect.soft?.(1).toBe(2);
          await new Promise<void>(() => {});
        });
      },
    );
  }
  // Fake timers would stop the time limit of each trial. The first trial installs them, as a test
  // file that calls the runner's useFakeTimers does, so the second one starts with them.
  if (fakeTimers) {
    describeEval('form fake timers', { task, trials: 2, reporters }, (it) => {
      it('fake timers', async ({ run, trial }) => {
        expect(await run(['right'])).toBe('right');
        if (trial === 1) fakeTimers();
      });
    });
  }
  if (spyTimer) {
    describeEval('form timer spy', { task, trials: 2, reporters }, (it) => {
      it('call-through', async ({ run, trial }) => {
        expect(await run(['right'])).toBe('right');
        if (trial === 1) spyTimer();
      });
    });
  }
  if (spyRealTimerWithOtherFakes) {
    describeEval('form mixed timer spy', { task, trials: 2, reporters }, (it) => {
      it('real timeout', async ({ run, trial }) => {
        expect(await run(['right'])).toBe('right');
        if (trial === 1) spyRealTimerWithOtherFakes();
      });
    });
  }
  if (spyFakeTimer) {
    describeEval('form fake timer spy', { task, trials: 2, reporters }, (it) => {
      it('fake timer spy', async ({ run, trial }) => {
        expect(await run(['right'])).toBe('right');
        if (trial === 1) spyFakeTimer();
      });
    });
  }
  if (legacyTimers && realTimers) {
    describeEval('form legacy timers', { task, trials: 2, reporters }, (it) => {
      it('legacy timer detection', async ({ run, trial }) => {
        if (trial === 2) realTimers();
        expect(await run(['right'])).toBe('right');
        if (trial === 1) legacyTimers();
      });
    });
  }
}

/**
 * `it.only` and `it.skip` of the test form are the runner's own `only` and `skip`: the adapter
 * declares the tests with them. The runner runs the focused test of the file and leaves out the
 * others, also the test of the set checks, as a name filter does. Only `focused` starts the run, so
 * the set check over all cases is partial. Nothing skipped while it ran, so the closing hook passes.
 */
function formOnly(describeEval: DescribeEval, expect: Expect): void {
  describeEval('form only', { task, checks: [check('all cases pass')], reporters }, (it) => {
    it('other', rightAnswer(expect, ['right']));
    // biome-ignore lint/suspicious/noFocusedTests: the `it` of describeEval, not the runner's
    it.only('focused', rightAnswer(expect, ['right']));
    it.skip('skipped', rightAnswer(expect, ['right']));
  });
}

/**
 * The `evalSuite` of an adapter, with the options that the contract suite passes: the options of
 * `startRun` except `signal`.
 */
export type EvalSuite = <I, O, E>(
  definition: EvalDefinition<I, O, E>,
  options?: SuiteOptions,
) => void;

/**
 * What each test file declares, by file name. Every runner has one test file for each key, which
 * calls its function with the adapter's `evalSuite`. Thus all runners declare the same suites with
 * the same options. A runner shards by file, so each key is a file. Two keys are the exception, and
 * each is in a file of its own, which the driver runs apart from the other files: `abort`, which
 * only the runners with an abort signal for each test declare, because it aborts its run; and
 * `only`, because a focused test leaves out the other tests of its file, and a runner may refuse it
 * in CI.
 */
export const suites = {
  outcomes(evalSuite: EvalSuite): void {
    evalSuite(outcomes, { reporters });
    // No test fails, and every test skips, but no case ran to a verdict: the suite fails when it
    // closes. This file has no other suite that fails when it closes, because Jest reports one
    // error for each test file.
    evalSuite(allSkipped, { reporters });
  },

  checks(evalSuite: EvalSuite): void {
    evalSuite(passingChecks, { reporters });
    evalSuite(knownMarks, { reporters });
    // `no-account` skips while it runs, so the set check over all cases is partial: the suite
    // fails when it closes. The only suite of this file that does.
    evalSuite(partialChecks, { reporters });
    // The run options reach the run: the filter skips `dropped`, so the check is partial and, with
    // partialChecks: 'fail', fails. RunStarted has the labels and the config.
    evalSuite(runOptions, {
      reporters,
      filter: (evalCase) => evalCase.id !== 'dropped',
      partialChecks: 'fail',
      labels: { source: 'contract' },
      config: CONFIG,
    });
  },

  /**
   * The test form: `describeEval` declares the same outcomes as `outcomes` and `partial checks`,
   * the errors that only the test form has, a body that outlives its trial, two blocks with their
   * own trial policies, a skip after the verdict, a mark that core refuses, and a suite with no
   * `reporters` option. `expect` is the runner's (see `Expect`).
   */
  form(describeEval: DescribeEval, expect: Expect): void {
    formOutcomes(describeEval, expect);
    formRows(describeEval);
    formChecks(describeEval, expect);
    formErrors(describeEval, expect);
    formLateCall(describeEval);
    formPolicies(describeEval, expect);
    formSkipAfterVerdict(describeEval, expect);
    formMarks(describeEval, expect);
    // No `reporters` option: the adapter writes the run to eval-results/.
    describeEval('form default reporter', { task }, (it) => {
      it('first', rightAnswer(expect, ['right']));
    });
  },
  formIdentity: formDuplicate,

  /** Even the second case, after the runner restores real timers, must fail the same start. */
  fakeStart(describeEval: DescribeEval, expect: Expect): void {
    describeEval('fake start', { task, reporters }, (it) => {
      it('first case', rightAnswer(expect, ['right']));
      it('restored', rightAnswer(expect, ['right']));
    });
  },

  lifecycle(
    describeEval: DescribeEval,
    expect: Expect,
    beforeEach: (hook: () => void) => unknown,
    afterEach: (hook: () => void) => unknown,
    afterAll: (hook: () => void) => unknown,
  ): void {
    formLifecycle(describeEval, expect, beforeEach, afterEach, afterAll);
  },

  matchers(describeEval: DescribeEval, expect: Expect, test: OrdinaryTest): void {
    formMatchers(describeEval, expect, test);
  },

  /**
   * The test form, for a runner that has `expect.soft`, `expect.assertions`, inline snapshots or
   * fake timers: the adapter ends the case in `error`. The runner's file calls it after `form`. A
   * runner that has none of them does not call it, because an eval with no test throws.
   */
  refusals(describeEval: DescribeEval, expect: RunnerExpect, features: RunnerFeatures = {}): void {
    formRefusals(describeEval, expect, features);
  },

  errors(evalSuite: EvalSuite): void {
    evalSuite(errors, { reporters });
    // Core refuses the definition, so declaring its suite throws: no test of it exists to fail.
    evalSuite(
      declaring(
        evalSuite,
        'invalid definition',
        invalid,
        'eval "invalid" needs at least one scorer',
      ),
      { reporters },
    );
    // A mark is a reason: `skip: false` is refused when the suite is declared.
    evalSuite(
      declaring(
        evalSuite,
        'false skip mark',
        falseSkipMark,
        'dataset.cases[0].skip must be a non-empty string, got false',
      ),
      { reporters },
    );
    evalSuite(reporterErrors, { reporters: [...reporters, failingReporter] });
  },

  timeouts(evalSuite: EvalSuite): void {
    // The adapter turns off the runner timeouts of the eval's tests and of the hook that closes the
    // reporters. The contract configs set both to 100 ms.
    evalSuite(testTimeout, { reporters });
    evalSuite(slowClose, { reporters: [...reporters, slowReporter] });
    // The task never answers, and the trial timeout ends the case in `error`.
    evalSuite(trialTimeout, { reporters, trialTimeoutMs: 50 });
  },

  concurrency(evalSuite: EvalSuite): void {
    evalSuite(concurrentCases, { concurrency: 2, reporters });
  },

  // The run deadline starts before the runner reaches the first test. 3 s leaves room for a
  // runner that starts slowly under load, so the hanging case starts before the deadline.
  runGuard(evalSuite: EvalSuite): void {
    evalSuite(runGuard, { runTimeoutMs: 3000, reporters });
  },

  errorGuard(evalSuite: EvalSuite): void {
    evalSuite(errorGuard, { maxErrors: 1, reporters });
  },

  /**
   * What a suite does at the edges of a run: it rejects an eval with no case when it is declared,
   * fails when it closes after the token budget stopped the run, accepts the values of another
   * realm, writes its run to `eval-results/` when it has no `reporters` option, and records nothing
   * with `reporters: []`.
   */
  edges(evalSuite: EvalSuite): void {
    evalSuite(declaring(evalSuite, 'empty dataset', noCases, 'dataset "no cases" has no cases'), {
      reporters,
    });
    evalSuite(overBudget, { reporters, tokenBudget: TOKEN_BUDGET });
    evalSuite(foreignRealm, { reporters });
    evalSuite(defaultReporter);
    evalSuite(noReporters, { reporters: [] });
  },

  /**
   * The focused test of the test form (`it.only`), run alone with the runner told to allow `only`.
   * `expect` is the runner's (see `Expect`).
   */
  only(describeEval: DescribeEval, expect: Expect): void {
    formOnly(describeEval, expect);
  },

  /** The runner aborts the test of the case, and the adapter must stop the case with it. */
  abort(evalSuite: EvalSuite, running: () => void): void {
    evalSuite(abortable(running), { reporters, trialTimeoutMs: ABORT_TRIAL_TIMEOUT_MS });
  },
};
