import { relative, sep } from 'node:path';
import { after, describe, type TestContext, test } from 'node:test';
import type { EvalDefinition, TrialPolicy } from '@trialkit/core';
import {
  bindSuiteDefaults,
  createSuite,
  createSuiteScopes,
  createTestSuite,
  type EvalIt,
  type EvalOptions,
  type Suite,
  type SuiteOptions,
  type SuiteScope,
  type SuiteTest,
  type TestReport,
} from '@trialkit/core/adapter';
import { withDefaultReporters } from '@trialkit/core/node';

export type { EvalIt, EvalOptions, EvalTestContext, SuiteOptions } from '@trialkit/core/adapter';

/** The parts of the node:test context that the adapter uses. */
type TestNotes = Pick<TestContext, 'skip' | 'diagnostic'>;

/**
 * node:test has no default timeout, but `--test-timeout` sets one for every test and hook that
 * does not set its own. A case runs up to `trials + errorRetries` trials, and a reporter may
 * upload when it closes, so the eval's tests and its closing hook turn that timeout off: the
 * longest timer that node:test accepts. Bound each trial with `trialTimeoutMs` instead.
 */
const NO_TIMEOUT = 2 ** 31 - 1;
const CASES_SUITE = 'cases';

const scopeForFile = createSuiteScopes();
interface RegisteredName {
  identity: string;
  count: number;
}
interface RegisteredTitles {
  names: Map<string, RegisteredName | null>;
  ambiguousCaseSuites?: Set<string>;
}
const recordedNames = new WeakMap<SuiteScope, RegisteredTitles>();

/** Declares a node:test suite from test bodies; `declare` runs immediately. */
export function describeEval<I, O>(
  name: string,
  options: EvalOptions<I, O>,
  declare: (it: EvalIt<I, O>) => void,
): void {
  declareSuite(createTestSuite(name, withDefaultReporters(options), declare, describeEval));
}

/** Declares a node:test suite from an eval definition. */
export function evalSuite<I, O, E>(
  definition: EvalDefinition<I, O, E>,
  options: SuiteOptions = {},
): void {
  declareSuite(createSuite(definition, withDefaultReporters(options), evalSuite));
}

/** Binds shared trial-policy defaults to this pair of suite declaration functions. */
export function withDefaults(defaults: TrialPolicy): {
  describeEval: typeof describeEval;
  evalSuite: typeof evalSuite;
} {
  return bindSuiteDefaults(defaults, declareSuite, withDefaultReporters);
}

function declareSuite(suite: Suite): void {
  let declarationFailure: { error: unknown } | undefined;
  // Node schedules siblings together in a concurrent suite. Keep the checks outside that group.
  describe(suite.name, { concurrency: false }, (ctx) => {
    const scope = scopeForFile(ctx.filePath);
    let tests: readonly SuiteTest[];
    try {
      tests = suite.testsFor(scope);
    } catch (error) {
      declarationFailure = { error };
      return;
    }
    const target = recordTargets(ctx, suite, scope, tests);
    if (suite.concurrent) {
      const last = tests.at(-1);
      const checks = last?.setChecks ? last : undefined;
      describe(CASES_SUITE, { concurrency: true }, () => {
        registerTests(suite, checks === undefined ? tests : tests.slice(0, -1), target);
      });
      if (checks !== undefined) registerTests(suite, [checks], target);
    } else {
      registerTests(suite, tests, target);
    }
    after(() => suite.close(), { timeout: NO_TIMEOUT });
  });
  // Node calls the builder synchronously but catches its throws as suite failures. Throw from
  // the declaration itself so a child-test filter cannot turn the file into a pass.
  if (declarationFailure !== undefined) throw declarationFailure.error;
}

function registerTests(
  suite: Suite,
  tests: readonly SuiteTest[],
  target: Parameters<Suite['select']>[1],
): void {
  let selected = false;
  for (const { name, mode, run } of tests) {
    const options = { timeout: NO_TIMEOUT, ...(mode !== undefined && { [mode]: true }) };
    test(name, options, async (t) => {
      if (!selected) {
        // node:test has no public selected-test list. A CLI name filter disables look-ahead.
        const nameFilter = (arg: string) =>
          arg.startsWith('--test-name-pattern') || arg.startsWith('--test-skip-pattern');
        const filtered = process.execArgv.some(nameFilter);
        suite.select(filtered ? [name] : tests.map((entry) => entry.name), target);
        selected = true;
      }
      settle(await run(t.signal), t);
    });
  }
}

function recordTargets(
  ctx: { filePath?: string | undefined },
  suite: Suite,
  scope: SuiteScope,
  tests: readonly SuiteTest[],
): Parameters<Suite['select']>[1] {
  if (!(ctx.filePath && 'fullName' in ctx) || typeof ctx.fullName !== 'string') return undefined;
  const file = relative(process.cwd(), ctx.filePath).split(sep).join('/');
  if (!file) return undefined;
  let registered = recordedNames.get(scope);
  if (registered === undefined) {
    registered = { names: new Map() };
    recordedNames.set(scope, registered);
  }
  return recordTestNames(
    registered,
    tests,
    suitePath(ctx.fullName, suite.name),
    ctx.fullName,
    suite.concurrent,
    file,
  );
}

function recordTestNames(
  registered: RegisteredTitles,
  tests: readonly SuiteTest[],
  ancestors: readonly string[] | undefined,
  fullName: string,
  concurrent: boolean,
  file: string,
): Parameters<Suite['select']>[1] {
  const { names } = registered;
  const caseAncestors = ancestors && (concurrent ? [...ancestors, CASES_SUITE] : ancestors);
  // An ambiguous title can block another selector but cannot supply one.
  const parent = ancestors?.join(' ') ?? fullName.replaceAll(' > ', ' ');
  const caseParent = concurrent ? `${parent} ${CASES_SUITE}` : parent;
  if (ancestors) registerAncestors(names, ancestors);
  if (concurrent) registerCaseSuite(registered, caseParent, ancestors !== undefined);
  for (const { name, mode, setChecks } of tests) {
    if (mode === 'skip') continue;
    names.set(name, null);
    const path = setChecks ? ancestors : caseAncestors;
    const title = `${setChecks ? parent : caseParent} ${name}`.trim();
    registerName(names, title, path && JSON.stringify([...path, name]));
  }
  return caseTargets(registered, file, caseParent, caseAncestors);
}

function caseTargets(
  registered: RegisteredTitles,
  file: string,
  parent: string,
  ancestors: readonly string[] | undefined,
): Parameters<Suite['select']>[1] {
  if (!ancestors) return undefined;
  return (name) => {
    const title = `${parent} ${name}`.trim();
    if (registered.ambiguousCaseSuites?.has(ambiguousTitleKey(title))) return undefined;
    const match = registered.names.get(title);
    if (!match) return undefined;
    return {
      runner: 'node-test',
      file,
      name,
      ancestors,
      ...(match.count > 1 && { selectorMatches: match.count }),
    };
  };
}

function registerCaseSuite(registered: RegisteredTitles, title: string, exact: boolean): void {
  registered.names.set(CASES_SUITE, null);
  if (exact) {
    registered.names.set(title.trim(), null);
  } else {
    registered.ambiguousCaseSuites ??= new Set();
    registered.ambiguousCaseSuites.add(ambiguousTitleKey(title));
  }
}

/** The display name cannot distinguish a literal ` > ` from an ancestor separator. */
function ambiguousTitleKey(title: string): string {
  return title.replace(/[\s>]/gu, '');
}

function registerAncestors(
  names: Map<string, RegisteredName | null>,
  ancestors: readonly string[],
): void {
  // Node matches each bare ancestor name and its full name, not just the leaf's full name.
  let prefix = '';
  for (const ancestor of ancestors) {
    prefix = prefix ? `${prefix} ${ancestor}` : ancestor;
    names.set(ancestor, null);
    names.set(prefix.trim(), null);
  }
}

function registerName(
  names: Map<string, RegisteredName | null>,
  title: string,
  identity: string | undefined,
): void {
  const old = names.get(title);
  if (identity === undefined || old === null || (old && old.identity !== identity))
    names.set(title, null);
  else if (old) old.count++;
  else names.set(title, { identity, count: 1 });
}

function suitePath(fullName: string, suiteName: string): string[] | undefined {
  const separator = ' > ';
  if (suiteName.includes(separator)) return undefined;
  if (fullName === suiteName) return [suiteName];
  const suffix = separator + suiteName;
  if (!fullName.endsWith(suffix)) return undefined;
  const parent = fullName.slice(0, -suffix.length);
  // SuiteContext only gives a flat name. Two separators may mean nesting or a literal name.
  if (parent && !parent.includes(separator)) return [parent, suiteName];
  return undefined;
}

/**
 * Maps the report to the test: the trial counts as a diagnostic, then the outcome. `t.skip` does
 * not stop the test function, so nothing may follow it: the report makes at most one more call.
 */
function settle(report: TestReport, t: TestNotes): void {
  if (report.case !== undefined) t.diagnostic(report.case.trials);
  if (report.status === 'fail' && report.case?.logs?.length)
    t.diagnostic(`logs:\n${report.case.logs.join('\n')}`);
  if (report.status === 'fail') throw report.error;
  if (report.status === 'skip') t.skip(report.message);
  else if (report.warning !== undefined) t.diagnostic(`warning: ${report.warning}`);
}
