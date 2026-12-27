import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  type CaseOutcome,
  type CheckOutcome,
  type EvalCase,
  type EvalDefinition,
  type EvalmanyEvent,
  type RunStarted,
  type RunSummary,
  rate,
  runEval,
  type TokenUsage,
  type TrialPolicy,
  tag,
} from '../src/index.js';
import { readRuns } from '../src/node/index.js';
import { assertValidEvent, equals, memoryReporter } from './helpers.js';

// The scenarios in spec/fixtures/scenarios pin the behavior of the runner. The Python tests run the
// same files, so the two implementations stay equal. See spec/scenarios.md for the file format.

const STEP_KINDS = ['pass', 'fail', 'error', 'throw', 'skip', 'hang', 'block'] as const;
type StepKind = (typeof STEP_KINDS)[number];
const STEP_FIELDS = ['step', 'reason', 'usage', 'blockMs', 'at'];
interface StepObject {
  step: StepKind;
  /** For `skip`: the reason that the task gives to `ctx.skip`. */
  reason?: string;
  usage?: TokenUsage;
  blockMs?: number;
  at?: 'task' | 'scorer';
}

/**
 * A step has one shape: a word (`'hang'`) is the object `{ step: 'hang' }`. The word is one of
 * `STEP_KINDS`, and the object has no other field than `STEP_FIELDS`, so a typo in a fixture fails
 * here instead of passing as another step. `where` says which step it is.
 */
function readStep(value: unknown, where: string): StepObject {
  const object = typeof value === 'string' ? { step: value } : value;
  if (typeof object !== 'object' || object === null || Array.isArray(object)) {
    throw new Error(`${where}: a step is a word or an object, got ${JSON.stringify(value)}`);
  }
  const typo = Object.keys(object).find((key) => !STEP_FIELDS.includes(key));
  if (typo !== undefined) throw new Error(`${where}: a step has no field "${typo}"`);
  const { step } = object as { step?: unknown };
  if (!STEP_KINDS.includes(step as StepKind)) {
    throw new Error(`${where}: unknown step ${JSON.stringify(step)}`);
  }
  return object as StepObject;
}

interface ScenarioCase extends EvalCase<string, string> {
  /** Trial n takes step n. Each step is read by `readStep`. */
  script: unknown[];
}

/** The steps of a case, each read by `readStep`. */
function readScript({ id, script }: ScenarioCase): StepObject[] {
  return script.map((step, index) => readStep(step, `case ${id} trial ${index + 1}`));
}

interface Observed {
  /** The dataset id of the `RunStarted` event. */
  datasetId: string;
  /** The labels of the `RunStarted` event: `{}` for a run that was given none. */
  labels: Record<string, string>;
  /** The policy of the `RunStarted` event: every field, after the defaults. */
  policy: RunStarted['policy'];
  /** The `config` and `configHash` of the `RunStarted` event. A run with no config has neither. */
  config?: Record<string, unknown>;
  configHash?: string;
  datasetHash: string;
  /** A field that the result does not have (`reason`, `value`, `stoppedBy`) is not here either. */
  cases: {
    caseId: string;
    outcome: CaseOutcome;
    reason?: string;
    passes: number;
    failures: number;
    errors: number;
    trials: number;
  }[];
  checks: { name: string; outcome: CheckOutcome; value?: number; reason?: string }[];
  summary: {
    cases: Record<CaseOutcome, number>;
    checks: Record<CheckOutcome, number>;
    ok: boolean;
    stoppedBy?: NonNullable<RunSummary['stoppedBy']>;
    usage: { inputTokens: number; outputTokens: number };
  };
  /**
   * The type of each event, in order, with the events of each case together and the cases in the
   * order of the dataset: cases that run at the same time interleave their events, and the order
   * of that mix is not part of the contract. The file groups the types in lines of words, for
   * example one line for each case; the words of all lines together are the events.
   */
  events: string[];
  /** The most trials that ran at the same time. */
  peak: number;
}

interface Scenario {
  description: string;
  /** `id` is optional: a dataset with no id takes the name of the eval, the name of the file. */
  dataset: { id?: string; cases: ScenarioCase[] };
  policy?: TrialPolicy;
  /**
   * `filterTag`: only the cases with this tag run; the others are filtered out. `concurrency` is
   * the number of cases that run at the same time. `labels` are the labels of the run.
   */
  options?: {
    tokenBudget?: number;
    trialTimeoutMs?: number;
    runTimeoutMs?: number;
    maxErrors?: number;
    partialChecks?: 'skip' | 'fail';
    filterTag?: string;
    config?: Record<string, unknown>;
    concurrency?: number;
    labels?: Record<string, string>;
  };
  /** Each check is `rate({ name, where: tag(where.tag), over }).atLeast(atLeast)`. */
  checks?: { name: string; where?: { tag: string }; over?: 'cases' | 'trials'; atLeast: number }[];
  /**
   * A scenario whose `expected` has no `datasetId` expects the `id` of its dataset, no `labels`
   * expects `{}`, and no `peak` expects 1: the cases run one at a time.
   */
  expected: Omit<Observed, 'datasetId' | 'labels' | 'peak'> &
    Partial<Pick<Observed, 'datasetId' | 'labels' | 'peak'>>;
}

const SCENARIO_DIR = new URL('../../../spec/fixtures/scenarios/', import.meta.url);
const scenarios = readdirSync(SCENARIO_DIR)
  .filter((file) => file.endsWith('.json'))
  .sort()
  .map((file) => ({
    name: file.replace(/\.json$/, ''),
    scenario: JSON.parse(readFileSync(new URL(file, SCENARIO_DIR), 'utf8')) as Scenario,
  }));

/**
 * What an `error` step throws: an error about infrastructure. It carries the brand of
 * `infrastructureError` under its own name, which is part of the case reason, so every
 * implementation uses it.
 */
class ScriptedError extends Error {
  override name = 'ScriptedError';
  readonly evalmany = 'infrastructure';
}

/**
 * The events with those of each case together: `RunStarted`, then each case in the order of the
 * dataset, then the rest in order (`CheckCompleted`, `RunCompleted`). The order of events of cases
 * that run at the same time depends on the scheduler, so a scenario pins the events of each case.
 */
function groupedByCase(events: EvalmanyEvent[], caseIds: string[]): EvalmanyEvent[] {
  const place = (event: EvalmanyEvent) => {
    if (event.type === 'RunStarted') return -1;
    return 'caseId' in event ? caseIds.indexOf(event.caseId) : caseIds.length;
  };
  return events.toSorted((a, b) => place(a) - place(b));
}

async function runScenario(name: string, scenario: Scenario) {
  const scripts = new Map(scenario.dataset.cases.map((c) => [c.id, readScript(c)]));
  const cases: EvalCase<string, string>[] = scenario.dataset.cases.map(
    ({ script: _script, ...evalCase }) => evalCase,
  );
  // Trials that ran out of script. A scenario is wrong when this is not empty.
  const overruns: string[] = [];
  // The trials that run at the same time, and the most that ran at the same time.
  let running = 0;
  let peak = 0;
  const definition: EvalDefinition<string, string, string> = {
    name,
    dataset: { ...(scenario.dataset.id !== undefined && { id: scenario.dataset.id }), cases },
    task: async (_input, ctx) => {
      peak = Math.max(peak, ++running);
      try {
        // One turn of the event loop: the trials of the cases that run together overlap.
        await Promise.resolve();
        const scripted = scripts.get(ctx.caseId)?.[ctx.trial - 1];
        if (scripted === undefined) {
          overruns.push(`${ctx.caseId} trial ${ctx.trial}`);
          throw new Error(`the script of ${ctx.caseId} has no step ${ctx.trial}`);
        }
        const { step, reason = 'scripted skip', usage, blockMs = 0, at = 'task' } = scripted;
        if (usage) ctx.addUsage(usage);
        switch (step) {
          case 'hang':
            return await new Promise<string>(() => {});
          case 'block':
            if (at === 'task') block(blockMs);
            return 'right';
          case 'skip':
            return ctx.skip(reason);
          case 'error':
            throw new ScriptedError(`scripted error in ${ctx.caseId} trial ${ctx.trial}`);
          case 'throw':
            throw new TypeError(`scripted throw in ${ctx.caseId} trial ${ctx.trial}`);
          case 'pass':
            return 'right';
          case 'fail':
            return 'wrong';
        }
      } finally {
        running--;
      }
    },
    scorers: [
      {
        ...equals,
        score: (args) => {
          const step = scripts.get(args.ctx.caseId)?.[args.ctx.trial - 1];
          if (step?.step === 'block' && step.at === 'scorer') block(step.blockMs ?? 0);
          return equals.score(args);
        },
      },
    ],
    checks: (scenario.checks ?? []).map(({ name: checkName, where, over, atLeast }) =>
      rate({
        name: checkName,
        ...(where && { where: tag(where.tag) }),
        ...(over && { over }),
      }).atLeast(atLeast),
    ),
    ...scenario.policy,
  };

  const reporter = memoryReporter(); // It checks each event against the schema.
  const { filterTag, ...options } = scenario.options ?? {};
  const result = await runEval(definition, {
    ...options,
    reporters: [reporter],
    ...(filterTag !== undefined && { filter: tag(filterTag) }),
  });

  const [started] = reporter.events;
  if (started?.type !== 'RunStarted') throw new Error('the first event is not RunStarted');
  const observed: Observed = {
    datasetId: started.dataset.id,
    labels: started.labels,
    policy: started.policy,
    ...(started.config !== undefined && { config: started.config }),
    ...(started.configHash !== undefined && { configHash: started.configHash }),
    datasetHash: result.datasetHash,
    cases: result.cases.map((c) => ({
      caseId: c.caseId,
      outcome: c.outcome,
      ...(c.reason !== undefined && { reason: c.reason }),
      passes: c.passes,
      failures: c.failures,
      errors: c.errors,
      trials: c.trials.length,
    })),
    checks: result.checks.map((c) => ({
      name: c.name,
      outcome: c.outcome,
      ...(c.value !== undefined && { value: c.value }),
      ...(c.reason !== undefined && { reason: c.reason }),
    })),
    summary: {
      cases: result.summary.cases,
      checks: result.summary.checks,
      ok: result.summary.ok,
      ...(result.summary.stoppedBy !== undefined && { stoppedBy: result.summary.stoppedBy }),
      usage: result.summary.usage,
    },
    events: groupedByCase(
      reporter.events,
      cases.map((c) => c.id),
    ).map((event) => event.type),
    peak,
  };
  return {
    observed,
    overruns,
    reporterErrors: result.reporterErrors,
    resultDatasetId: result.datasetId,
  };
}

/** This scenario tests a real trial timer blocked by synchronous work. */
function block(ms: number): void {
  if (ms > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

describe('shared scenarios', () => {
  it('are there: an empty folder must not pass', () => {
    expect(scenarios.length).toBeGreaterThanOrEqual(12);
  });

  it.each(scenarios)('$name', async ({ name, scenario }) => {
    const { observed, overruns, reporterErrors, resultDatasetId } = await runScenario(
      name,
      scenario,
    );
    expect(overruns).toEqual([]);
    expect(reporterErrors).toEqual([]);
    // The result and the event record one id.
    expect(resultDatasetId).toBe(observed.datasetId);
    const { events, ...expected } = scenario.expected;
    expect(observed).toEqual({
      datasetId: scenario.dataset.id,
      labels: {},
      peak: 1,
      ...expected,
      events: events.flatMap((line) => line.split(' ')),
    });
  });
});

describe('a step of a script', () => {
  it('is a word or the object of that word: both give the same step', () => {
    for (const kind of STEP_KINDS) {
      expect(readStep(kind, 'x')).toEqual(readStep({ step: kind }, 'x'));
    }
  });

  it('hangs as the object { step: "hang" } as it does as the word "hang"', async () => {
    const found = scenarios.find((item) => item.name === 'run-timeout');
    if (found === undefined) throw new Error('run-timeout.json is missing');
    const objectForm = JSON.parse(
      JSON.stringify(found.scenario).replaceAll('"hang"', '{"step":"hang"}'),
    ) as Scenario;

    const word = await runScenario('run-timeout', found.scenario);
    const object = await runScenario('run-timeout', objectForm);

    expect(JSON.stringify(objectForm)).toContain('{"step":"hang"}');
    expect(object.observed.cases[0]?.reason).toBe('run timed out after 20 ms before the verdict');
    expect(object.observed).toEqual(word.observed);
  });

  it.each([
    ['an unknown word', 'hung', 'case a trial 1: unknown step "hung"'],
    ['an object with an unknown word', { step: 'hung' }, 'case a trial 1: unknown step "hung"'],
    ['an object without step', { reason: 'x' }, 'case a trial 1: unknown step undefined'],
    [
      'a misspelled field',
      { step: 'skip', reson: 'x' },
      'case a trial 1: a step has no field "reson"',
    ],
    ['a number', 7, 'case a trial 1: a step is a word or an object, got 7'],
    ['null', null, 'case a trial 1: a step is a word or an object, got null'],
    ['a list', ['hang'], 'case a trial 1: a step is a word or an object, got ["hang"]'],
  ])('refuses %s', (_name, step, message) => {
    const evalCase = { id: 'a', input: 'a', script: [step] };

    expect(() => readScript(evalCase)).toThrow(new Error(message));
  });
});

describe('a run that the Python implementation wrote', () => {
  const file = fileURLToPath(new URL('../../../spec/fixtures/python-run.jsonl', import.meta.url));

  it('is read by readRuns without a problem', async () => {
    const found = [];
    for await (const item of readRuns([file])) found.push(item);
    expect(found).toHaveLength(1);
    expect(found[0]?.problems).toEqual([]);
    expect(found[0]?.runs).toHaveLength(1);
    expect(found[0]?.runs[0]?.complete).toBe(true);
  });

  it('has only events that match the schema', () => {
    const lines = readFileSync(file, 'utf8').trimEnd().split('\n');
    expect(lines.length).toBeGreaterThan(10);
    for (const line of lines) assertValidEvent(JSON.parse(line));
  });
});

describe('a run that the TypeScript implementation wrote', () => {
  const file = fileURLToPath(
    new URL('../../../spec/fixtures/read-runs/ts-run.jsonl', import.meta.url),
  );

  it('has only events that match the schema', () => {
    const lines = readFileSync(file, 'utf8').trimEnd().split('\n');
    expect(lines.length).toBeGreaterThan(10);
    for (const line of lines) assertValidEvent(JSON.parse(line));
  });
});
