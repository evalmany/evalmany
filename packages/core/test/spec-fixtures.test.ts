import { describe, expect, it } from 'vitest';
import {
  createSuite,
  createTestSuite,
  type EvalIt,
  type EvalTestContext,
  type SuiteOptions,
  startRun,
  type TestReport,
} from '../src/adapter.js';
import type { CloseCoverage } from '../src/checks.js';
import { isSkipSignal } from '../src/errors.js';
import {
  type CaseResult,
  type CheckResult,
  type EvalDefinition,
  type EvalmanyEvent,
  infrastructureError,
  isInfrastructureError,
  type RunOptions,
  type RunResult,
  rate,
  runEval,
  type Scorer,
  type SetCheck,
  type StartRunOptions,
  type TrialResult,
} from '../src/index.js';
import { caseReport, checksReport, problems, trialCounts } from '../src/test-report.js';
import { canonicalJson, describeValue, isPlainObject } from '../src/util.js';
import { isolatedTests } from './adapter-support.js';
import { memoryReporter, readSpec, revive } from './helpers.js';

// The fixtures in spec/fixtures that these tests read are shared with the Python tests
// (python/core/tests), so that the two languages give the same texts and the same results. Their
// format is in the contract files that spec/README.md lists. `read-runs/` is read by
// node-read.test.ts.

describe('describe-value.json', () => {
  const { cases } = readSpec<{ cases: { why: string; value: unknown; text: string }[] }>(
    'fixtures/describe-value.json',
  );

  it('has cases', () => {
    expect(cases.length).toBeGreaterThan(40);
  });

  it.each(cases.map((fixture) => [fixture.why, fixture] as const))(
    'gives the text for %s',
    (_, { value, text }) => {
      expect(describeValue(revive(value))).toBe(text);
    },
  );
});

describe('validation.json', () => {
  type Name = 'startRun' | 'createSuite' | 'runEval';

  interface Group {
    title: string;
    /** The calls that must give this result. Default: `startRun` and `createSuite`. */
    calls?: Name[];
    definition?: Record<string, unknown>;
    options?: Record<string, unknown>;
    put?: string;
    values?: unknown[];
    error?: { kind: 'range' | 'type'; message: string };
    accepted?: true;
  }

  const fixture = readSpec<{ base: Record<string, unknown>; groups: Group[] }>(
    'fixtures/validation.json',
  );

  /** What one call gets: the definition and the options. */
  interface Arguments {
    definition: EvalDefinition<unknown, unknown, unknown>;
    options: Record<string, unknown>;
  }

  /** Sets the value at the path (`options.labels.a`, `definition.scorers.0.name`), as the format says. */
  function setPath(root: Record<string, unknown>, path: string, value: unknown): void {
    const keys = path.split('.');
    const last = keys.pop() as string;
    let target = root;
    for (const key of keys) {
      target[key] ??= {};
      target = target[key] as Record<string, unknown>;
    }
    target[last] = value;
  }

  /** The arguments of one call of a group, with the value of `put` when the group has one. */
  function argumentsOf(group: Group, value?: unknown): Arguments {
    const call = structuredClone({
      definition: { ...fixture.base, ...group.definition },
      options: { ...group.options },
    });
    if (group.put !== undefined) setPath(call, group.put, structuredClone(value));
    const revived = revive(call) as {
      definition: Record<string, unknown>;
      options: Record<string, unknown>;
    };
    if (!isPlainObject(revived.definition)) return revived as unknown as Arguments;
    const checks = revived.definition['checks'];
    if (Array.isArray(checks)) {
      revived.definition['checks'] = checks.map((item: unknown) => {
        if (!(isPlainObject(item) && isPlainObject(item['$rateCheck']))) return item;
        const data = item['$rateCheck'] as {
          name: string;
          over: 'cases' | 'trials';
          baseline?: { passes: number; n: number };
          threshold?: number;
        };
        const builder = rate({ name: data.name, over: data.over });
        return data.baseline
          ? builder.notWorseThan(data.baseline)
          : builder.atLeast(data.threshold ?? 0);
      });
    }
    return revived as unknown as Arguments;
  }

  async function perform(name: Name, { definition, options }: Arguments): Promise<void> {
    if (name === 'startRun') await startRun(definition, options as StartRunOptions);
    else if (name === 'createSuite') await createSuite(definition, options as SuiteOptions).close();
    else await runEval(definition, options as RunOptions);
  }

  /** One test for each value of each group, and for each call that the group names. */
  const tests = fixture.groups.flatMap((group) =>
    (group.values ?? [undefined]).flatMap((value) =>
      (group.calls ?? ['startRun', 'createSuite']).map((name) => ({
        title: `${group.title}: ${name}${group.put === undefined ? '' : ` ${JSON.stringify(value)}`}`,
        name,
        group,
        value,
      })),
    ),
  );

  it('has groups for every kind of error', () => {
    expect(tests.length).toBeGreaterThan(300);
    expect(new Set(fixture.groups.map(({ error }) => error?.kind))).toEqual(
      new Set(['range', 'type', undefined]),
    );
  });

  it('has a message for each group that refuses a value, and none for the others', () => {
    for (const { title, error, accepted } of fixture.groups) {
      expect([title, (error === undefined) !== (accepted === undefined)]).toEqual([title, true]);
    }
  });

  it('refuses a non-enumerable unknown case field', async () => {
    const given = argumentsOf({ title: 'non-enumerable case typo' });
    const [row] = given.definition.dataset.cases;
    if (row === undefined) throw new Error('missing fixture case');
    Object.defineProperty(row, 'expcted', { value: 'misspelled' });

    await expect(perform('runEval', given)).rejects.toThrow(
      'dataset.cases[0] has unknown field "expcted"',
    );
    Object.assign(row, { tags: 'ab' });
    await expect(perform('runEval', given)).rejects.toThrow(
      'dataset.cases[0].tags must be an array of strings, got "ab"',
    );
  });

  it.each(tests.map((test) => [test.title, test] as const))('%s', async (_, test) => {
    const { name, group, value } = test;
    const given = argumentsOf(group, value);
    const shown = describeValue(revive(value));
    if (group.error === undefined) {
      await expect(perform(name, given)).resolves.toBeUndefined();
      return;
    }
    const expected = group.error.message.replaceAll('{value}', () => shown);
    const thrown = await perform(name, given).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(thrown).toBeInstanceOf(group.error.kind === 'range' ? RangeError : TypeError);
    expect((thrown as Error).message).toBe(expected);
  });
});

describe('adapter-reports.json', () => {
  const fixture = readSpec<{
    cases: {
      title: string;
      result: Omit<CaseResult, 'trials'> & { trials: Omit<TrialResult, 'attachments'>[] };
      needs: number;
      trials: string;
      report?: unknown;
      error?: Refusal;
    }[];
    checks: { title: string; checks: unknown[]; report?: unknown; error?: Refusal }[];
    close: {
      title: string;
      summary: {
        cases: Record<string, number>;
        checks?: Record<string, number>;
        ok: boolean;
        stoppedBy?: string;
        usage?: { inputTokens: number; outputTokens: number };
      };
      reporterErrors: { name: string; message: string }[];
      coverage?: CloseCoverage;
      cases?: { caseId: string; outcome: string; reason?: string }[];
      checks?: unknown[];
      tokenBudget?: number;
      checksReported?: boolean;
      lines: string[];
    }[];
  }>('fixtures/adapter-reports.json');

  it.each(fixture.cases.map((row) => [row.title, row] as const))('a case test: %s', (_, row) => {
    // The shared fixture omits attachments; both implementations construct empty ones.
    const result: CaseResult = {
      ...row.result,
      trials: row.result.trials.map((trial) => ({ ...trial, attachments: [] })),
    };
    const report = caseReport(result, { needs: row.needs, declared: '' });
    expect(report.case?.trials).toBe(row.trials);
    expect(report.case?.outcome).toBe(result.outcome);
    expectReport(report, row);
  });

  it.each(fixture.checks.map((row) => [row.title, row] as const))(
    'the test of the set checks: %s',
    (_, row) => {
      const report = checksReport(row.checks as CheckResult[], '');
      expect(report.case).toBeUndefined();
      expectReport(report, row);
    },
  );

  it.each(fixture.close.map((row) => [row.title, row] as const))(
    'the lines that fail the suite when it closes: %s',
    (_, row) => {
      const { summary, reporterErrors, cases, checks } = row;
      const { coverage, tokenBudget, checksReported, lines } = row;
      const caseCounts = { pass: 0, fail: 0, error: 0, skip: 0, xfail: 0, xpass: 0 };
      const checkCounts = { pass: 0, fail: 0, error: 0, skip: 0 };
      const result = {
        reporterErrors,
        summary: {
          usage: { inputTokens: 0, outputTokens: 0 },
          ...summary,
          cases: { ...caseCounts, ...summary.cases },
          checks: { ...checkCounts, ...summary.checks },
        },
        cases: cases ?? [],
        checks: checks ?? [],
      } as unknown as RunResult;
      expect(problems(result, { coverage, tokenBudget, checksReported })).toEqual(lines);
    },
  );
});

interface Refusal {
  kind: 'failure' | 'misuse' | 'infrastructure';
  message: string;
}

/** The test fails with an error of this kind, or the report is what the test gives. */
function expectReport(report: TestReport, expected: { report?: unknown; error?: Refusal }): void {
  if (expected.error === undefined) {
    const { case: _shown, ...action } = report;
    expect(action).toEqual(expected.report);
    return;
  }
  if (report.status !== 'fail') throw new Error(`the test did not fail: ${JSON.stringify(report)}`);
  expect(report.error).toBeInstanceOf(Error);
  expect(isInfrastructureError(report.error)).toBe(expected.error.kind === 'infrastructure');
  // A mistake in the use of run, score or a scorer keeps the class of its error: a TypeError here.
  if (expected.error.kind === 'misuse') expect(report.error).toBeInstanceOf(TypeError);
  expect(report.error.message).toBe(expected.error.message);
}

describe('event-values.json', () => {
  interface AttachRow {
    why: string;
    name?: unknown;
    value: unknown;
    error?: string;
  }

  interface DataRow {
    why: string;
    data: unknown;
    problem?: string;
  }

  const fixture = readSpec<{ attach: AttachRow[]; data: DataRow[] }>('fixtures/event-values.json');

  const passing: Scorer<string, string, unknown> = {
    name: 'ok',
    version: '1',
    score: () => ({ value: 1, pass: true }),
  };

  /** An eval with one case, whose task and scorers the test gives. */
  function oneCase(
    fields: Pick<EvalDefinition<string, string, unknown>, 'task' | 'scorers'> &
      Partial<EvalDefinition<string, string, unknown>>,
  ): EvalDefinition<string, string, unknown> {
    return { name: 'values', dataset: { id: 'd', cases: [{ id: 'a', input: 'x' }] }, ...fields };
  }

  it('has rows', () => {
    expect(fixture.attach.length).toBeGreaterThanOrEqual(15);
    expect(fixture.data.length).toBeGreaterThanOrEqual(8);
  });

  it.each(fixture.attach.map((row) => [row.why, row] as const))('attach: %s', async (_, row) => {
    let thrown: unknown;
    const attachName = 'name' in row ? row.name : 'reply';
    const result = await runEval(
      oneCase({
        task: (_input, ctx) => {
          try {
            ctx.attach(revive(attachName) as string, revive(row.value));
          } catch (error) {
            thrown = error;
            throw error;
          }
          return 'right';
        },
        scorers: [passing],
      }),
    );
    const [only] = result.cases;
    // The call of the task records the attachment `run` too: the rows are about the others.
    const attached = only?.trials[0]?.attachments.filter(({ name }) => name !== 'run');
    if (row.error === undefined) {
      expect(thrown).toBeUndefined();
      expect(only?.outcome).toBe('pass');
      expect(attached).toHaveLength(1);
      return;
    }
    expect(thrown).toBeInstanceOf(TypeError);
    expect((thrown as TypeError).message).toBe(row.error);
    expect(only?.outcome).toBe('error');
    expect(only?.reason).toBe(`TypeError: ${row.error}`);
    expect(attached).toEqual([]);
  });

  it.each(fixture.data.map((row) => [row.why, row] as const))(
    'the data of a scorer: %s',
    async (_, row) => {
      const scorer: Scorer<string, string, unknown> = {
        name: 'rich',
        version: '1',
        score: () => ({ value: 1, pass: true, data: revive(row.data) }),
      };
      const result = await runEval(oneCase({ task: () => 'right', scorers: [scorer] }));
      const [only] = result.cases;
      if (row.problem === undefined) {
        expect(only?.outcome).toBe('pass');
        expect(only?.trials[0]?.scores[0]).toHaveProperty('data');
        return;
      }
      expect(only?.outcome).toBe('error');
      expect(only?.reason).toBe(`TypeError: scorer "rich" returned ${row.problem}`);
    },
  );

  it.each(fixture.data.map((row) => [row.why, row] as const))(
    'the data of a set check: %s',
    async (_, row) => {
      const check: SetCheck = {
        name: 'rich',
        evaluate: () => ({ value: 1, pass: true, data: revive(row.data) }),
      };
      const result = await runEval(
        oneCase({ task: () => 'right', scorers: [passing], checks: [check] }),
      );
      const [only] = result.checks;
      if (row.problem === undefined) {
        expect(only?.outcome).toBe('pass');
        expect(only).toHaveProperty('data');
        return;
      }
      expect(only).toEqual({
        name: 'rich',
        outcome: 'error',
        errorClass: 'misuse',
        reason: `check "rich" returned ${row.problem}`,
      });
    },
  );
});

describe('trial-counts.json', () => {
  const { cases } = readSpec<{
    cases: { passes: number; failures: number; errors: number; needs?: number; text: string }[];
  }>('fixtures/trial-counts.json');

  it.each(cases.map((row) => [row.text, row] as const))('gives %s', (_, row) => {
    expect(trialCounts(row.passes, row.failures, row.errors, row.needs)).toBe(row.text);
  });
});

/** An error of the scripts of the fixtures: the name is the same in both languages. */
function scripted(message: string): Error {
  return Object.assign(new Error(message), { name: 'ScriptedError' });
}

/** An assertion error with this message, as a runner's assertion library throws one. */
function assertion(message: string): Error {
  return Object.assign(new Error(message), { name: 'AssertionError' });
}

/** The events of one run of the test of a case of the test form, and what the test did. */
async function runTestForm(
  task: (input: unknown) => unknown,
  options: {
    trials?: number;
    verdict?: 'all' | 'majority';
    errorRetries?: number;
    config?: Record<string, unknown>;
  },
  declare: (it: EvalIt<unknown, unknown>) => void,
): Promise<{ events: EvalmanyEvent[]; report: TestReport }> {
  const reporter = memoryReporter();
  const suite = createTestSuite('fixture', { task, ...options, reporters: [reporter] }, declare);
  const [test] = isolatedTests(suite);
  if (test === undefined) throw new Error('missing test-form case');
  const report = await test.run();
  // A case that skipped fails close(): no case ran to a verdict. The test reads the events only.
  await suite.close().catch(() => undefined);
  return { events: reporter.events, report };
}

describe('input-hash.json', () => {
  const { cases } = readSpec<{
    cases: { why: string; input: unknown; canonical: string; inputHash: string }[];
  }>('fixtures/input-hash.json');

  const inputHashOf = (events: EvalmanyEvent[]) =>
    events.flatMap((event) => (event.type === 'CaseCompleted' ? [event.inputHash] : []));

  it.each(cases.map((row) => [row.why, row] as const))('%s', async (_, row) => {
    expect(canonicalJson(row.input)).toBe(row.canonical);
    const reporter = memoryReporter();
    await runEval(
      { ...oneCaseOf(row.input), task: () => 'right', scorers: [passingScorer] },
      { reporters: [reporter] },
    );
    expect(inputHashOf(reporter.events)).toEqual([row.inputHash]);
    const { events } = await runTestForm(
      () => 'right',
      {},
      (evalIt) => evalIt('a', async ({ run }) => void (await run(row.input))),
    );
    expect(inputHashOf(events)).toEqual([row.inputHash]);
  });
});

describe('config-hash.json', () => {
  const { cases } = readSpec<{
    cases: {
      why: string;
      config: Record<string, unknown>;
      canonical: string;
      configHash: string;
    }[];
  }>('fixtures/config-hash.json');

  /** The `config` and `configHash` that the `RunStarted` event records. */
  function recordedBy(events: EvalmanyEvent[]) {
    const started = events.find((event) => event.type === 'RunStarted');
    if (started?.type !== 'RunStarted') throw new Error('the run has no RunStarted event');
    return { config: started.config, configHash: started.configHash };
  }

  it('has rows', () => {
    expect(cases.length).toBeGreaterThanOrEqual(8);
  });

  it.each(cases.map((row) => [row.why, row] as const))('%s', async (_, row) => {
    expect(canonicalJson(row.config)).toBe(row.canonical);
    const expected = { config: row.config, configHash: row.configHash };
    const reporter = memoryReporter();
    await runEval(
      { ...oneCaseOf('x'), task: () => 'right', scorers: [passingScorer] },
      { reporters: [reporter], config: row.config },
    );
    expect(recordedBy(reporter.events)).toEqual(expected);
    const { events } = await runTestForm(
      () => 'right',
      { config: row.config },
      (evalIt) => evalIt('a', () => {}),
    );
    expect(recordedBy(events)).toEqual(expected);
  });
});

describe('error-classes.json', () => {
  interface Shape {
    name?: string;
    constructorName?: string;
    message?: string;
    status?: unknown;
    statusCode?: unknown;
    response?: { status?: unknown; statusCode?: unknown };
    reason?: string;
    code?: string;
    errno?: string;
    infrastructure?: true;
    cause?: Shape;
    lastError?: Shape;
    errors?: Shape[];
    value?: unknown;
  }
  interface Row {
    why: string;
    error: Shape;
    class: 'error' | 'fail';
    only?: 'typescript' | 'python';
  }

  const { cases } = readSpec<{ cases: Row[] }>('fixtures/error-classes.json');
  const rows = cases.filter((row) => row.only !== 'python');

  /** The value of a shape, as the format says. */
  function thrownOf(shape: Shape): unknown {
    if ('value' in shape) return revive(shape.value);
    const ErrorClass = shape.constructorName
      ? Object.defineProperty(class extends Error {}, 'name', { value: shape.constructorName })
      : Error;
    const error = new ErrorClass(shape.message, shape.cause && { cause: thrownOf(shape.cause) });
    return Object.assign(error, {
      name: shape.name ?? 'Error',
      ...(shape.status !== undefined && { status: shape.status }),
      ...(shape.statusCode !== undefined && { statusCode: shape.statusCode }),
      ...(shape.response !== undefined && { response: shape.response }),
      ...(shape.reason !== undefined && { reason: shape.reason }),
      ...(shape.lastError !== undefined && { lastError: thrownOf(shape.lastError) }),
      ...(shape.errors !== undefined && { errors: shape.errors.map(thrownOf) }),
      ...(shape.code !== undefined && { code: shape.code }),
      ...(shape.infrastructure && { evalmany: 'infrastructure' }),
    });
  }

  it('has rows of both classes', () => {
    expect(rows.filter((row) => row.class === 'error').length).toBeGreaterThan(10);
    expect(rows.filter((row) => row.class === 'fail').length).toBeGreaterThan(10);
  });

  it.each(rows.map((row) => [row.why, row] as const))('%s', async (_, row) => {
    const thrown = thrownOf(row.error);
    expect(isInfrastructureError(thrown)).toBe(row.class === 'error');
    const throwing = () => {
      throw thrown;
    };
    // The task, a scorer and a set check of the definition form, and the body of the test form,
    // end in the class of the row.
    const byTask = await runEval({ ...oneCaseOf('x'), task: throwing, scorers: [passingScorer] });
    expect(byTask.cases[0]?.trials[0]?.outcome).toBe(row.class);
    const thrower = { name: 'thrower', version: '1', score: throwing };
    const byScorer = await runEval({ ...oneCaseOf('x'), task: () => 'x', scorers: [thrower] });
    expect(byScorer.cases[0]?.trials[0]?.outcome).toBe(row.class);
    const byCheck = await runEval({
      ...oneCaseOf('x'),
      task: () => 'x',
      scorers: [passingScorer],
      checks: [{ name: 'thrower', evaluate: throwing }],
    });
    expect(byCheck.checks[0]?.outcome).toBe(row.class);
    const { events } = await runTestForm(
      () => 'x',
      {},
      (evalIt) => evalIt('a', throwing),
    );
    const completed = events.find((event) => event.type === 'TrialCompleted');
    expect(completed?.type === 'TrialCompleted' && completed.outcome).toBe(row.class);
  });
});

describe('run-attachment.json', () => {
  const { cases } = readSpec<{
    cases: {
      why: string;
      input: unknown;
      output?: unknown;
      throws?: true;
      infrastructure?: true;
      corrupts?: true;
      outcome?: string;
      value: unknown;
    }[];
  }>('fixtures/run-attachment.json');

  const runAttachments = (events: EvalmanyEvent[]) =>
    events.flatMap((event) =>
      event.type === 'AttachmentAdded' && event.name === 'run' ? [event.value] : [],
    );
  const outcomes = (events: EvalmanyEvent[]) =>
    events.flatMap((event) => (event.type === 'TrialCompleted' ? [event.outcome] : []));

  it.each(cases.map((row) => [row.why, row] as const))('%s', async (_, row) => {
    const task = (input: unknown) => {
      if (row.corrupts) Reflect.set(Object(input), 'self', input);
      if (row.throws) throw scripted('task failed');
      if (row.infrastructure) throw infrastructureError('task failed');
      return revive(row.output);
    };
    // The task can change its input, so each run gets a copy of the row.
    const reporter = memoryReporter();
    await runEval(
      { ...oneCaseOf(structuredClone(row.input)), task, scorers: [passingScorer] },
      { reporters: [reporter] },
    );
    expect(runAttachments(reporter.events)).toEqual([row.value]);
    expect(outcomes(reporter.events)).toEqual([row.outcome ?? 'pass']);
    const bodyInput = structuredClone(row.input);
    const { events } = await runTestForm(task, {}, (evalIt) =>
      evalIt('a', async ({ run }) => void (await run(bodyInput))),
    );
    expect(runAttachments(events)).toEqual([row.value]);
    expect(outcomes(events)).toEqual([row.outcome ?? 'pass']);
  });
});

describe('trial-outcomes.json', () => {
  interface ScoreStep {
    name: string;
    value?: number;
    pass?: boolean;
    reason?: string;
    throw?: string;
    assertion?: string;
    infrastructure?: string;
    skip?: string;
  }
  interface ScoreTogether {
    calls: [ScoreStep, ScoreStep];
    complete: [0 | 1, 0 | 1];
  }
  interface Step {
    run?: unknown;
    assert?: string;
    throw?: string;
    infrastructure?: string;
    skip?: string;
    score?: ScoreStep;
    scoreTogether?: ScoreTogether;
    catchSkip?: boolean;
    catch?: boolean;
    await?: boolean;
  }
  interface Row {
    why: string;
    policy?: { trials?: number; verdict?: 'all' | 'majority'; errorRetries?: number };
    marks?: { xfail?: string };
    trials: Step[][];
    expected: {
      trials: {
        outcome: string;
        scores: unknown[];
        error?: string;
        errorClass?: TrialResult['errorClass'] | null;
      }[];
      case: { outcome: string; reason?: string; passes: number; failures: number; errors: number };
      inputHash?: string;
      runOk?: boolean;
      counts: string;
      report?: unknown;
      error?: Refusal;
    };
  }

  const { cases } = readSpec<{ cases: Row[] }>('fixtures/trial-outcomes.json');

  /** The task of the fixture: it returns its input, or throws what the input asks for. */
  function task(input: unknown): unknown {
    if (!isPlainObject(input)) return input;
    const { throw: thrown, assertion: assertionText, infrastructure, corrupt, unreadable } = input;
    // `corrupt` makes the input of the call a cycle; `unreadable` returns what no reader can read.
    if (corrupt === true) Reflect.set(input, 'self', input);
    if (unreadable === true) {
      return {
        get field() {
          throw new Error('unreadable output');
        },
      };
    }
    if (typeof thrown === 'string') throw scripted(thrown);
    if (typeof assertionText === 'string') throw assertion(assertionText);
    if (typeof infrastructure === 'string') throw infrastructureError(infrastructure);
    return input;
  }

  function scorerOf(
    step: ScoreStep,
    settlesLate: boolean,
    gate?: Promise<void>,
  ): Scorer<unknown, unknown> {
    return {
      name: step.name,
      version: '1',
      async score({ ctx }) {
        if (gate !== undefined) await gate;
        if (settlesLate) {
          const { promise, resolve } = Promise.withResolvers<void>();
          ctx.signal.addEventListener('abort', () => resolve(), { once: true });
          await promise;
        }
        throwOf(step, step.assertion);
        if (step.skip !== undefined) ctx.skip(step.skip);
        return {
          value: step.value as number,
          pass: step.pass as boolean,
          ...(step.reason !== undefined && { reason: step.reason }),
        };
      },
    };
  }

  async function scoreTogether(
    ctx: EvalTestContext<unknown, unknown>,
    step: ScoreTogether,
    output: unknown,
  ): Promise<void> {
    const gates = [Promise.withResolvers<void>(), Promise.withResolvers<void>()] as const;
    const completed: string[] = [];
    const calls = ([0, 1] as const).map((index) =>
      ctx
        .score(scorerOf(step.calls[index], false, gates[index].promise), output)
        .then(({ name }) => {
          completed.push(name);
        }),
    );
    for (const index of step.complete) {
      gates[index].resolve();
      await calls[index];
    }
    expect(completed).toEqual(step.complete.map((index) => step.calls[index].name));
  }

  /** Throws what a step asks for with `assert`, `throw` or `infrastructure`; else does nothing. */
  function throwOf(step: Pick<Step, 'throw' | 'infrastructure'>, assertionText?: string): void {
    if (assertionText !== undefined) throw assertion(assertionText);
    if (step.throw !== undefined) throw scripted(step.throw);
    if (step.infrastructure !== undefined) throw infrastructureError(step.infrastructure);
  }

  async function catchSkip(call: Promise<unknown>): Promise<void> {
    try {
      await call;
    } catch (error) {
      if (isSkipSignal(error)) return;
      throw error;
    }
    throw new Error('the scorer did not signal skip');
  }

  /** Runs one step of a body, and returns the output that the next steps score. */
  async function runStep(
    ctx: EvalTestContext<unknown, unknown>,
    step: Step,
    output: unknown,
  ): Promise<unknown> {
    throwOf(step, step.assert);
    if (step.skip !== undefined) ctx.skip(step.skip);
    if (step.scoreTogether !== undefined) {
      await scoreTogether(ctx, step.scoreTogether, output);
      return output;
    }
    const isRun = 'run' in step;
    const call: Promise<unknown> = isRun
      ? ctx.run(revive(step.run))
      : ctx.score(scorerOf(step.score as ScoreStep, step.await === false), output);
    if (step.await === false) return output;
    if (step.catchSkip) {
      await catchSkip(call);
      return output;
    }
    const value = await (step.catch ? call.catch(() => output) : call);
    return isRun ? value : output;
  }

  /** The body of the case: it runs the steps of its trial. */
  function bodyOf(row: Row) {
    return async (ctx: EvalTestContext<unknown, unknown>) => {
      let output: unknown;
      const steps = row.trials[Math.min(ctx.trial, row.trials.length) - 1] ?? [];
      for (const step of steps) output = await runStep(ctx, step, output);
    };
  }

  it('has rows', () => {
    expect(cases.length).toBeGreaterThanOrEqual(20);
  });

  it.each(cases.map((row) => [row.why, row] as const))('%s', async (_, row) => {
    const { events, report } = await runTestForm(task, row.policy ?? {}, (evalIt) => {
      if (row.marks) evalIt('case', row.marks, bodyOf(row));
      else evalIt('case', bodyOf(row));
    });
    const trials = events.filter((event) => event.type === 'TrialCompleted');
    expect(
      trials.map((event) => ({
        outcome: event.outcome,
        scores: event.scores,
        ...(event.error && { error: `${event.error.name}: ${event.error.message}` }),
      })),
    ).toEqual(row.expected.trials.map(({ errorClass: _recordedClass, ...trial }) => trial));
    for (const [index, { errorClass }] of row.expected.trials.entries()) {
      if (errorClass !== undefined) expect(trials[index]?.errorClass ?? null).toBe(errorClass);
    }
    if (row.expected.runOk !== undefined) {
      const terminal = events.at(-1);
      expect(terminal?.type === 'RunCompleted' ? terminal.summary.ok : undefined).toBe(
        row.expected.runOk,
      );
    }
    const completed = events.find((event) => event.type === 'CaseCompleted');
    if (completed?.type !== 'CaseCompleted') throw new Error('the case has no CaseCompleted event');
    const { outcome, reason, passes, failures, errors, inputHash } = completed;
    expect({ outcome, ...(reason !== undefined && { reason }), passes, failures, errors }).toEqual(
      row.expected.case,
    );
    expect(inputHash).toBe(row.expected.inputHash);
    expect(report.case?.trials).toBe(row.expected.counts);
    expectReport(report, row.expected);
  });
});

/** One case with this input, in a definition that a test completes. */
function oneCaseOf(input: unknown) {
  return { name: 'values', dataset: { cases: [{ id: 'a', input }] } };
}

const passingScorer: Scorer<unknown, unknown> = {
  name: 'ok',
  version: '1',
  score: () => ({ value: 1, pass: true }),
};
