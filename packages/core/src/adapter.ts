// The part of a runner adapter that does not depend on the runner. `@evalmany/vitest`,
// `@evalmany/jest` and `@evalmany/node-test` use it, and so can an adapter for another runner. It
// uses only ECMAScript and web APIs, so it runs in every runtime. The package exports this file as
// `@evalmany/core/adapter`.
import { canonicalCases } from './hash.js';
import { type ResolvedPolicy, requiredPasses, resolvePolicy } from './policy.js';
import { startDefinitionRun } from './run.js';
import { casePlan } from './sampling.js';
import {
  buildSuite,
  CHECKS_TEST,
  type RefusedFeature,
  type Suite,
  type SuiteOptions,
  type TrialHooks,
} from './suite.js';
import { createTestSuite, type EvalIt, type EvalOptions } from './test-form.js';
import { callerFrames, caseReport, type TestReport } from './test-report.js';
import type { EvalDefinition, TrialPolicy } from './types.js';
import {
  captureOptions,
  optionNames,
  POLICY_FIELDS,
  rejectUnknownKeys,
  requireText,
  resolveConcurrency,
  validate,
  validateRunOptions,
} from './validate.js';

export { type Run, startRun } from './run.js';
export { type SelectedTests, SelectorNames } from './selector-names.js';
export {
  createSuiteScopes,
  type MatcherContext,
  type RefusedFeature,
  type Suite,
  type SuiteOptions,
  type SuiteScope,
  type SuiteTest,
  type TrialHooks,
} from './suite.js';
export type { EvalTestBody, EvalTestContext } from './test-body.js';
export { type CaseMarks, createTestSuite, type EvalIt, type EvalOptions } from './test-form.js';
export type { TestReport };

/** Validates and binds a trial policy to this runner's two suite declaration functions. */
export function bindSuiteDefaults(
  defaults: TrialPolicy,
  declareSuite: (suite: Suite) => void,
  prepareOptions: <T>(options: T) => T,
  concurrentRefusal?: string,
) {
  rejectUnknownKeys('withDefaults', defaults, POLICY_FIELDS);
  const policy = resolvePolicy(defaults);

  function describeEval<I, O>(
    name: string,
    options: EvalOptions<I, O>,
    declare: (it: EvalIt<I, O>) => void,
  ): void {
    declareSuite(
      createTestSuite(
        name,
        prepareOptions(options),
        declare,
        describeEval,
        policy,
        concurrentRefusal,
      ),
    );
  }

  function evalSuite<I, O, E>(
    definition: EvalDefinition<I, O, E>,
    options: SuiteOptions = {},
  ): void {
    declareSuite(createSuite(definition, prepareOptions(options), evalSuite, policy));
  }

  return { describeEval, evalSuite };
}

/**
 * Builds the assertion-count and snapshot checks shared by expect-style runner adapters.
 * `expect` supplies the runner's state methods. `refused` checks runner-specific features first,
 * and `withinTrial` binds matcher calls to a trial. Each case gets its own snapshot baseline.
 * A key that is not an option throws a `TypeError`.
 */
export function createTrialHooks(options: {
  expect: {
    getState(): {
      expectedAssertionsNumber?: number | null;
      isExpectingAssertions?: boolean;
      snapshotState?: unknown;
    };
    setState(state: { expectedAssertionsNumber: null; isExpectingAssertions: false }): void;
  };
  withinTrial?: NonNullable<TrialHooks['withinTrial']> | undefined;
  refused?: (() => RefusedFeature | undefined) | undefined;
  snapshotCount?: (() => number) | undefined;
}): TrialHooks {
  rejectUnknownKeys('createTrialHooks', options, TRIAL_HOOKS_OPTIONS);
  let snapshots =
    options.snapshotCount?.() ?? snapshotCount(options.expect.getState().snapshotState);
  return {
    ...(options.withinTrial && { withinTrial: options.withinTrial }),
    afterTrial() {
      const refused = options.refused?.();
      const state = options.expect.getState();
      const counted = state.expectedAssertionsNumber != null || state.isExpectingAssertions;
      if (counted) {
        options.expect.setState({ expectedAssertionsNumber: null, isExpectingAssertions: false });
      }
      const count = options.snapshotCount?.() ?? snapshotCount(state.snapshotState);
      const claimedSnapshot = count !== snapshots;
      snapshots = count;
      if (refused !== undefined) return refused;
      if (counted) return 'expect.assertions';
      return claimedSnapshot ? 'snapshot' : undefined;
    },
  };
}

const TRIAL_HOOKS_OPTIONS = optionNames<Parameters<typeof createTrialHooks>[0]>({
  expect: true,
  withinTrial: true,
  refused: true,
  snapshotCount: true,
});

const SNAPSHOT_COUNTERS = ['added', 'matched', 'unmatched', 'updated'] as const;

/** Vitest and Jest count each snapshot assertion in one of these four counters. */
function snapshotCount(state: unknown): number {
  if (typeof state !== 'object' || state === null) return 0;
  const counters = state as Record<string, unknown>;
  let count = 0;
  for (const key of SNAPSHOT_COUNTERS) count += Number(counters[key]) || 0;
  return count;
}

/**
 * Prepares the tests of an eval for a runner: validates, starts the run when the first test runs,
 * and tells what each test does. The runner adapter declares one test for each of `tests`, and a
 * hook that calls `close()` after them.
 *
 * It throws when you call it, so that a wrong definition or option fails the test file at once,
 * with one error, not every test with the same error. It checks what `startRun` checks, and its
 * errors have the same messages: the name of the suite (the `name` option, or else the name of the
 * eval), the definition, the dataset (it needs a case, and a runner uses each case id as the name of
 * a test, so the ids must be non-empty and unique), the JSON values of the dataset, and the options,
 * also a key that is not an option of `evalSuite` (for example `trials`, which is a field of the
 * definition). It also throws when the eval has set checks and a case has the id `set checks`, the
 * name of the last test.
 * It refuses a second suite with the same eval name and value-equal labels in the declaration
 * file. The file's registrations end when all its suites close.
 *
 * `caller` is the function of the adapter that the app called (`evalSuite`). The failure of a case
 * or of the set checks has no stack frame in the app's code, so it gets the frames of the call of
 * `caller`, and the runner points at that line. Default: `createSuite` itself.
 */
export function createSuite<I, O, E>(
  definition: EvalDefinition<I, O, E>,
  options: SuiteOptions = {},
  caller: (...args: never[]) => unknown = createSuite,
  policyDefaults?: ResolvedPolicy,
): Suite {
  const captured = captureOptions('evalSuite', options);
  const { name: suiteName, concurrency } = captured;
  const limit = resolveConcurrency(concurrency);
  if (suiteName != null) requireText('name', suiteName);
  const checkedOptions = validateRunOptions(captured, true);
  const checked = validate(definition, checkedOptions, policyDefaults);
  const { name, dataset, checks, policy } = checked;
  const { labels, tokenBudget } = checkedOptions.runOptions;
  canonicalCases(dataset);
  const declared = callerFrames(caller);
  const { cases, id: datasetId } = dataset;
  const hasChecks = checks.length > 0;
  if (hasChecks && cases.some((evalCase) => evalCase.id === CHECKS_TEST)) {
    throw new TypeError(
      `dataset "${datasetId}" has a case with id "${CHECKS_TEST}", the name of the test for the set checks; rename the case`,
    );
  }
  const plan = casePlan(cases, (id) => dataset.byId.get(id), checkedOptions.runOptions.sample);
  const context = { needs: requiredPasses(policy), declared };
  return buildSuite({
    name: suiteName ?? name,
    evalName: name,
    labels,
    privateLabels: checkedOptions.runOptions.redact != null,
    cases: plan.cases,
    caseById: plan.caseById,
    concurrency: limit,
    hasChecks,
    declared,
    tokenBudget,
    async start(signal, testTarget) {
      return startDefinitionRun(checked, signal, testTarget, plan);
    },
    runCase: async (run, evalCase, signal) => {
      const { result, display, skippedLogs } = await run.runCaseDetailed(
        evalCase,
        signal && { signal },
      );
      return caseReport(display ?? result, context, { skippedLogs });
    },
  });
}
