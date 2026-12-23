// The test form of an eval: `describeEval` in each runner adapter. Each test that `it` declares is
// one case, and its body runs as the trials of the case (test-body.ts). The run, its events and its
// reports are those of the definition form (run.ts and test-report.ts); this module adds the
// declaration: `it`, the marks of a case and the names of the rows of a table.
import { read } from './brands.js';
import { eventText, isPlainObject } from './json.js';
import { type ResolvedPolicy, requiredPasses } from './policy.js';
import { openRun } from './run.js';
import { casePlan } from './sampling.js';
import {
  buildSuite,
  CHECKS_TEST,
  type Suite,
  type SuiteOptions,
  type TrialHooks,
} from './suite.js';
import { type CaseState, type EvalTestBody, type EvalTestContext, runBody } from './test-body.js';
import { callerFrames, caseReport, testFormFailure } from './test-report.js';
import { describeValue, errorMessage } from './text.js';
import { runTrial } from './trial.js';
import type { EvalCase, Metadata, SetCheck, Task, TrialPolicy } from './types.js';
import {
  freezeRegisteredCase,
  requireText,
  suggestion,
  validateCaseMarks,
  validateTestOptions,
} from './validate.js';

/**
 * The options of `describeEval`: the options of `evalSuite`, the task, the trial policy fields
 * (as in a definition) and the checks.
 */
export interface EvalOptions<I, O> extends Omit<SuiteOptions, 'concurrency'>, TrialPolicy {
  /** The function that `run` calls: usually the app's own entry, `(input, { signal }) => output`. */
  task: Task<I, O>;
  /** Checks over the cases, with unique names. Default: none. */
  checks?: readonly SetCheck[] | undefined;
  /** Let the runner schedule case tests concurrently in Vitest or node:test. Default: false. */
  concurrent?: boolean | undefined;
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

type Mode = 'only' | 'skip';

/** A test that `it` declared: the case of the run, its body and its runner mode. */
interface DeclaredTest<I, O> {
  evalCase: EvalCase<undefined, undefined>;
  body: EvalTestBody<I, O>;
  mode?: Mode;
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
  policyDefaults?: ResolvedPolicy,
  concurrentRefusal?: string,
): Suite {
  const {
    policy,
    runOptions,
    configText,
    task,
    checks,
    concurrent,
    name: suiteName,
  } = validateTestOptions(name, options, policyDefaults);
  if (concurrent && concurrentRefusal !== undefined) {
    throw new TypeError(
      `describeEval: concurrent: true is not supported: ${concurrentRefusal}; remove concurrent or set it to false`,
    );
  }
  const declared = callerFrames(caller);
  if (typeof declare !== 'function') {
    throw new TypeError(`describeEval: callback must be a function, got ${describeValue(declare)}`);
  }
  const tests = new Map(
    declareTests(name, checks.length > 0, declare).map((test) => [test.evalCase.id, test]),
  );
  const plan = casePlan(
    Object.freeze([...tests.values()].map(({ evalCase }) => evalCase)),
    (id) => tests.get(id)?.evalCase,
    runOptions.sample,
  );
  const modes = new Map<string, Mode>();
  for (const { evalCase, mode } of tests.values()) if (mode) modes.set(evalCase.id, mode);
  const context = { needs: requiredPasses(policy), declared };
  const spec = {
    name,
    datasetId: name,
    ...plan,
    checks,
    policy,
    configText,
    inSuite: true,
  };
  // The state of the trials of each case, and the hooks of the test that runs it. A suite runs once.
  const states = new Map<string, CaseState>();
  const hooks = new Map<string, TrialHooks | undefined>();
  const stateOf = (caseId: string): CaseState => {
    const state = states.get(caseId) ?? { failures: new Map() };
    states.set(caseId, state);
    return state;
  };
  return buildSuite({
    name: suiteName,
    evalName: name,
    labels: runOptions.labels,
    privateLabels: runOptions.redact != null,
    cases: plan.cases,
    caseById: plan.caseById,
    modes,
    concurrent,
    hasChecks: checks.length > 0,
    declared,
    tokenBudget: runOptions.tokenBudget,
    start: (signal, testTarget) => {
      const optionsWithSignal = { ...runOptions, signal };
      return openRun({ ...spec, testTarget }, optionsWithSignal, {
        kind: 'test',
        trial: (input) => {
          const caseHooks = hooks.get(input.evalCase.id);
          return runTrial(
            input,
            (frame) =>
              runBody(frame, {
                task,
                body: (tests.get(input.evalCase.id) as DeclaredTest<I, O>).body,
                evalCase: input.evalCase,
                state: stateOf(input.evalCase.id),
                hooks: caseHooks,
              }),
            caseHooks?.afterTrial?.bind(caseHooks),
          );
        },
        inputText: ({ id }) => states.get(id)?.input?.text,
      });
    },
    async runCase(run, evalCase, signal, trialHooks) {
      hooks.set(evalCase.id, trialHooks);
      const { result, display, skippedLogs } = await run.runCaseDetailed(
        evalCase,
        signal && { signal },
      );
      if (display !== undefined) return caseReport(display, context, { skippedLogs });
      const last = result.trials.findLast((trial) => trial.outcome === 'fail');
      const failed = last && stateOf(evalCase.id).failures.get(last.trial);
      const failure =
        result.outcome === 'fail' && failed !== undefined
          ? testFormFailure(result, context.needs, failed)
          : undefined;
      return caseReport(result, context, { failure, skippedLogs });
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
    const evalCase = freezeRegisteredCase({
      id: caseName,
      input: undefined,
      ...checkedMarks(caseName, marks),
    });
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
        const marks = Object.fromEntries(MARKS.map((key) => [key, read(row, key)]));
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
  return validateCaseMarks({ tags, metadata, skip, xfail }, `it(${describeValue(caseName)}): `);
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
    if (typeof value === 'string') return value;
    try {
      return eventText(value, 0, true);
    } catch (error) {
      throw new TypeError(
        `it.for: row ${index} value for $${path} in the name ${describeValue(template)} must be JSON: ${errorMessage(error)}`,
        { cause: error },
      );
    }
  });
}
