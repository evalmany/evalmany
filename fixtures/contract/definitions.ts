// The evals of the contract suite, and how each test file declares them. They do not depend on a
// runner: each adapter declares them with its own `evalSuite`, and scripts/contract.mjs compares
// the results with expected.mjs.

import { setTimeout as sleep } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import {
  defineEval,
  type EvalCase,
  type EvalDefinition,
  type Reporter,
  rate,
  type Scorer,
  type SetCheck,
  type StartRunOptions,
  type TrialContext,
  tag,
} from '@trialkit/core';
import { jsonlFile } from '@trialkit/core/node';
import { canonicalJson, errorMessage, isPlainObject } from '@trialkit/core/util';

/**
 * The step of each trial in turn. The last step repeats. `slow` gives the right answer after
 * SLOW_MS, and `hang` never answers. SLOW_MS is real time: it must outlast the runner timeouts of
 * the contract configs (100 ms), which run on real timers. `spend` uses the token budget of the
 * `token budget` suite, and gives the right answer.
 */
type Script = readonly ('right' | 'wrong' | 'throw' | 'skip' | 'slow' | 'hang' | 'spend')[];
const SLOW_MS = 300;
const TOKEN_BUDGET = 10;

/**
 * The reporters that the suites of a test file share. scripts/contract.mjs reads the events of each
 * run from this directory: jsonlFile writes one file per run, also when suites share it.
 */
const eventsDir = process.env.TRIALKIT_CONTRACT_EVENTS;
export const reporters: Reporter[] = eventsDir ? [jsonlFile({ dir: eventsDir })] : [];

/** A reporter that fails when the run starts, as a results file that cannot be created does. */
export const failingReporter: Reporter = {
  onEvent(event) {
    if (event.type === 'RunStarted') throw new Error('disk full');
  },
};

/** A reporter that takes SLOW_MS to close, as an upload does. */
export const slowReporter: Reporter = {
  onEvent() {
    // It keeps nothing.
  },
  async close() {
    await sleep(SLOW_MS);
  },
};

async function subject(script: Script, ctx: TrialContext): Promise<string> {
  const step = script[Math.min(ctx.attempt, script.length) - 1] ?? 'wrong';
  if (step === 'throw') {
    const cause = new Error('connection refused');
    throw new Error(`subject failed in trial ${ctx.attempt}`, { cause });
  }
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
  extra: Pick<EvalDefinition<Script, string>, 'policy' | 'checks'>,
): EvalDefinition<Script, string> {
  return defineEval({ name, dataset: { id: name, cases }, subject, scorers: [exact], ...extra });
}

/** All covered cases must pass. */
function check(name: string, where?: string): SetCheck {
  return rate({ name, ...(where && { where: tag(where) }) }).atLeast(1);
}

/** Each case outcome, a failing set check and a passing set check. */
export const outcomes = scripted(
  'outcomes',
  [
    { id: 'passes', input: ['right'], tags: ['core', 'stable'] },
    { id: 'fails', input: ['wrong'], tags: ['core'] },
    { id: 'flaky', input: ['wrong', 'right'], tags: ['core', 'stable'] },
    { id: 'errors', input: ['throw'] },
    { id: 'known-bug', input: ['wrong'], xfail: 'bug 7' },
    { id: 'fixed-bug', input: ['right'], xfail: 'bug 8' },
    { id: 'not-ready', input: ['right'], skip: 'needs a live model' },
    { id: 'no-account', input: ['skip'] },
  ],
  {
    policy: { attempts: 3, verdict: 'majority' },
    checks: [check('core cases pass', 'core'), check('stable cases pass', 'stable')],
  },
);

/** Set checks that pass. */
export const passingChecks = scripted(
  'passing checks',
  [
    { id: 'first', input: ['right'] },
    { id: 'second', input: ['right'] },
  ],
  { checks: [check('all cases pass')] },
);

/**
 * Checks over cases that skip. `no-account` skips when it runs (ctx.skip), so the check over all
 * cases is partial and skips. `not-ready` is marked `skip` in the dataset, so no check covers it.
 * The check over the tag `ran` passes.
 */
export const partialChecks = scripted(
  'partial checks',
  [
    { id: 'ran', input: ['right'], tags: ['ran'] },
    { id: 'no-account', input: ['skip'] },
    { id: 'not-ready', input: ['right'], skip: 'not ready' },
  ],
  { checks: [check('all cases pass'), check('ran cases pass', 'ran')] },
);

/** For a suite with the run options `filter` (it drops `dropped`), `partialChecks` and `labels`. */
export const runOptions = scripted(
  'run options',
  [
    { id: 'kept', input: ['right'] },
    { id: 'dropped', input: ['right'] },
  ],
  { checks: [check('all cases pass')] },
);

/** An error case: its test fails with an infrastructure error. */
export const errors = scripted('errors', [{ id: 'broken', input: ['throw'] }], {});

/** A definition that core refuses (no scorers): declaring its suite throws, and no run starts. */
export const invalid: EvalDefinition<Script, string> = {
  ...scripted('invalid', [{ id: 'case', input: ['right'] }], { checks: [check('all cases pass')] }),
  scorers: [],
};

/** For a suite with failingReporter: its tests pass, and the suite reports the reporter error. */
export const reporterErrors = scripted('reporter errors', [{ id: 'first', input: ['right'] }], {
  checks: [check('all cases pass')],
});

/** A case that runs longer than the test timeout of the contract configs. */
export const testTimeout = scripted('test timeout', [{ id: 'slow', input: ['slow'] }], {});

/** A case that never answers, for a suite with trialTimeoutMs. */
export const trialTimeout = scripted('trial timeout', [{ id: 'hangs', input: ['hang'] }], {});

/**
 * For a suite with slowReporter. It has no set checks, so the hook that ends the suite closes the
 * reporters, and that takes longer than the hook timeout of the contract configs.
 */
export const slowClose = scripted('slow close', [{ id: 'first', input: ['right'] }], {});

/**
 * For a suite with the option `tokenBudget`: the first case uses the whole budget, so the second
 * does not start, and its test skips. No test fails, but the run stopped early, so the suite fails
 * when it closes.
 */
export const overBudget = scripted(
  'token budget',
  [
    { id: 'first', input: ['spend'] },
    { id: 'second', input: ['right'] },
  ],
  {},
);

/** An eval with no case. Its suite would have no test, so nothing could report the problem. */
const noCases = scripted('no cases', [], {});

/**
 * Every case skips itself, as a subject does without a test account. No test fails, but no case
 * ran to a verdict, so the suite fails when it closes.
 */
export const allSkipped = scripted(
  'all skipped',
  [
    { id: 'first', input: ['skip'] },
    { id: 'second', input: ['skip'] },
  ],
  {},
);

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
    subject: async () => (thrown === message ? 'right' : thrown),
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
export const foreignRealm = defineEval({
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
  subject: async (input) => fromAnotherRealm(JSON.stringify(input)),
  scorers: [sameJson],
});

/**
 * The trial timeout of the `abort` suite. The runner must abort the test long before it: the
 * driver (scripts/contract.mjs) tells an abort by the runner from the trial timeout.
 */
const ABORT_TRIAL_TIMEOUT_MS = 20_000;

/**
 * A case whose subject waits until the runner aborts the test, for the `abort` suite. The subject
 * calls `running` when it starts: the test file of each runner makes that abort the test, in the
 * way of the runner. The subject then prints why its signal aborted. A signal that the adapter did
 * not connect to the test aborts at the trial timeout instead, and the line says so.
 */
function abortable(running: () => void): EvalDefinition<Script, string> {
  const cases: EvalCase<Script>[] = [{ id: 'hangs', input: ['hang'] }];
  return defineEval({
    name: 'abort',
    dataset: { id: 'abort', cases },
    subject: async (_script, ctx) => {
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

/**
 * The `evalSuite` of an adapter, with the options that the contract suite passes: the options of
 * `startRun` except `signal`.
 */
export type EvalSuite = <I, O, E>(
  definition: EvalDefinition<I, O, E>,
  options?: Omit<StartRunOptions, 'signal'>,
) => void;

/**
 * What each test file declares, by file name. Every runner has one test file for each key, which
 * calls its function with the adapter's `evalSuite`. Thus all runners declare the same suites with
 * the same options. A runner shards by file, so each key is a file. The exception is `abort`, which
 * only the runners with an abort signal for each test declare, and in a file of its own: the driver
 * runs it apart from the other files, because it aborts its run.
 */
export const suites = {
  outcomes(evalSuite: EvalSuite): void {
    evalSuite(outcomes, { reporters });
  },

  checks(evalSuite: EvalSuite): void {
    evalSuite(passingChecks, { reporters });
    evalSuite(partialChecks, { reporters });
    // The run options reach the run: the filter skips `dropped`, so the check is partial and, with
    // partialChecks: 'fail', fails. RunStarted has the labels.
    evalSuite(runOptions, {
      reporters,
      filter: (evalCase) => evalCase.id !== 'dropped',
      partialChecks: 'fail',
      labels: { source: 'contract' },
    });
    // No test fails, and every test skips, but no case ran to a verdict: the suite fails when it
    // closes. This file has no other suite that fails when it closes, because Jest reports one
    // error for each test file.
    evalSuite(allSkipped, { reporters });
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
    evalSuite(reporterErrors, { reporters: [...reporters, failingReporter] });
  },

  timeouts(evalSuite: EvalSuite): void {
    // The adapter turns off the runner timeouts of the eval's tests and of the hook that closes the
    // reporters. The contract configs set both to 100 ms.
    evalSuite(testTimeout, { reporters });
    evalSuite(slowClose, { reporters: [...reporters, slowReporter] });
    // The subject never answers, and the trial timeout ends the case in `error`.
    evalSuite(trialTimeout, { reporters, trialTimeoutMs: 50 });
  },

  /**
   * What a suite does at the edges of a run: it rejects an eval with no case when it is declared,
   * fails when it closes after the token budget stopped the run, and accepts the values of another
   * realm.
   */
  edges(evalSuite: EvalSuite): void {
    evalSuite(declaring(evalSuite, 'empty dataset', noCases, 'dataset "no cases" has no cases'), {
      reporters,
    });
    evalSuite(overBudget, { reporters, tokenBudget: TOKEN_BUDGET });
    evalSuite(foreignRealm, { reporters });
  },

  /** The runner aborts the test of the case, and the adapter must stop the case with it. */
  abort(evalSuite: EvalSuite, running: () => void): void {
    evalSuite(abortable(running), { reporters, trialTimeoutMs: ABORT_TRIAL_TIMEOUT_MS });
  },
};
