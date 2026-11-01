import { describe, expect, it } from 'vitest';
import { createSuite, type SuiteOptions } from '../src/adapter.js';
import {
  type CaseResult,
  type CheckResult,
  type EvalDefinition,
  isInfrastructureError,
  type RunOptions,
  type RunResult,
  runEval,
  type Scorer,
  type SetCheck,
  type StartRunOptions,
  startRun,
} from '../src/index.js';
import { caseReport, checksReport, problems } from '../src/report.js';
import { describeValue } from '../src/util.js';
import { readSpec, revive } from './helpers.js';

// The fixtures in spec/fixtures that these tests read are shared with the Python tests
// (python/core/tests), so that the two languages give the same texts and the same results. Their
// format is in spec/README.md. `read-runs/` is read by node-read.test.ts.

/** What the function throws, or undefined. */
function thrownBy(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  return undefined;
}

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
    return revive(call) as Arguments;
  }

  async function perform(name: Name, { definition, options }: Arguments): Promise<void> {
    if (name === 'startRun') await startRun(definition, options as StartRunOptions);
    else if (name === 'createSuite') createSuite(definition, options as SuiteOptions);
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
  interface Refusal {
    kind: 'failure' | 'infrastructure';
    message: string;
  }

  const fixture = readSpec<{
    cases: { title: string; result: unknown; report?: unknown; error?: Refusal }[];
    checks: { title: string; checks: unknown[]; report?: unknown; error?: Refusal }[];
    close: {
      title: string;
      summary: { cases: Record<string, number>; ok: boolean; stoppedBy?: string };
      reporterErrors: { name: string; message: string }[];
      lines: string[];
    }[];
  }>('fixtures/adapter-reports.json');

  /** The test fails with an error of this kind, or the report is what the test gives. */
  function expectReport(
    run: () => unknown,
    { report, error }: { report?: unknown; error?: Refusal },
  ): void {
    if (error === undefined) {
      expect(run()).toEqual(report);
      return;
    }
    const thrown = thrownBy(run);
    expect(thrown).toBeInstanceOf(Error);
    expect(isInfrastructureError(thrown)).toBe(error.kind === 'infrastructure');
    expect((thrown as Error).message).toBe(error.message);
  }

  it.each(fixture.cases.map((row) => [row.title, row] as const))('a case test: %s', (_, row) => {
    expectReport(() => caseReport(row.result as CaseResult), row);
  });

  it.each(fixture.checks.map((row) => [row.title, row] as const))(
    'the test of the set checks: %s',
    (_, row) => {
      expectReport(() => checksReport(row.checks as CheckResult[]), row);
    },
  );

  it.each(fixture.close.map((row) => [row.title, row] as const))(
    'the lines that fail the suite when it closes: %s',
    (_, { summary, reporterErrors, lines }) => {
      const counts = { pass: 0, fail: 0, error: 0, skip: 0, xfail: 0, xpass: 0, ...summary.cases };
      const result = {
        reporterErrors,
        summary: { ...summary, cases: counts },
      } as unknown as RunResult;
      expect(problems(result)).toEqual(lines);
    },
  );
});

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

  /** An eval with one case, whose subject and scorers the test gives. */
  function oneCase(
    fields: Pick<EvalDefinition<string, string, unknown>, 'subject' | 'scorers'> &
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
    const name = 'name' in row ? row.name : 'reply';
    const result = await runEval(
      oneCase({
        subject: (_input, ctx) => {
          try {
            ctx.attach(revive(name) as string, revive(row.value));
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
    if (row.error === undefined) {
      expect(thrown).toBeUndefined();
      expect(only?.outcome).toBe('pass');
      expect(only?.trials[0]?.attachments).toHaveLength(1);
      return;
    }
    expect(thrown).toBeInstanceOf(TypeError);
    expect((thrown as TypeError).message).toBe(row.error);
    expect(only?.outcome).toBe('error');
    expect(only?.reason).toBe(`TypeError: ${row.error}`);
    expect(only?.trials[0]?.attachments).toEqual([]);
  });

  it.each(fixture.data.map((row) => [row.why, row] as const))(
    'the data of a scorer: %s',
    async (_, row) => {
      const scorer: Scorer<string, string, unknown> = {
        name: 'rich',
        version: '1',
        score: () => ({ value: 1, pass: true, data: revive(row.data) }),
      };
      const result = await runEval(oneCase({ subject: () => 'right', scorers: [scorer] }));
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
        oneCase({ subject: () => 'right', scorers: [passing], checks: [check] }),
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
        reason: `check "rich" returned ${row.problem}`,
      });
    },
  );
});
