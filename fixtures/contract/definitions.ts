// The evals of the contract suite. They do not depend on a runner: each adapter declares them with
// its own API, and scripts/contract.mjs compares the results with expected.mjs.

import { setTimeout as sleep } from 'node:timers/promises';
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
} from '@trialkit/core';
import { jsonlFile } from '@trialkit/core/node';

/**
 * The step of each trial in turn. The last step repeats. `slow` gives the right answer after
 * SLOW_MS, and `hang` never answers. SLOW_MS is real time: it must outlast the Vitest timeouts of
 * the contract config (100 ms), which run on real timers.
 */
type Script = readonly ('right' | 'wrong' | 'throw' | 'skip' | 'slow' | 'hang')[];
const SLOW_MS = 300;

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

/** An error case, for the adapter option that skips error cases. */
export const errors = scripted('errors', [{ id: 'broken', input: ['throw'] }], {});

/** A definition that core rejects (no scorers): its tests fail, and no run starts. */
export const invalid: EvalDefinition<Script, string> = {
  ...scripted('invalid', [{ id: 'case', input: ['right'] }], { checks: [check('all cases pass')] }),
  scorers: [],
};

/** For a suite with failingReporter: its tests pass, and the suite reports the reporter error. */
export const reporterErrors = scripted('reporter errors', [{ id: 'first', input: ['right'] }], {
  checks: [check('all cases pass')],
});

/** A case that runs longer than the Vitest test timeout of the contract config. */
export const testTimeout = scripted('test timeout', [{ id: 'slow', input: ['slow'] }], {});

/** A case that never answers, for a suite with trialTimeoutMs. */
export const trialTimeout = scripted('trial timeout', [{ id: 'hangs', input: ['hang'] }], {});

/**
 * For a suite with slowReporter. It has no set checks, so the hook that ends the suite closes the
 * reporters, and that takes longer than the Vitest hook timeout of the contract config.
 */
export const slowClose = scripted('slow close', [{ id: 'first', input: ['right'] }], {});
