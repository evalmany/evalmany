import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  type CaseOutcome,
  type CheckOutcome,
  type EvalCase,
  type EvalDefinition,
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
// same files, so the two implementations stay equal. See spec/README.md for the file format.

type StepKind = 'pass' | 'fail' | 'error' | 'throw' | 'skip';
interface StepObject {
  step: StepKind;
  /** For `skip`: the reason that the task gives to `ctx.skip`. */
  reason?: string;
  usage?: TokenUsage;
}
type Step = StepKind | StepObject;

interface ScenarioCase extends EvalCase<string, string> {
  /** Trial n takes step n. A step is a word, or an object when it has a reason or usage. */
  script: Step[];
}

interface Observed {
  /** The dataset id of the `RunStarted` event. */
  datasetId: string;
  /** The policy of the `RunStarted` event: every field, after the defaults. */
  policy: Required<TrialPolicy>;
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
   * The type of each event, in order. The scenarios run one case at a time. The file groups the
   * types in lines of words, for example one line for each case; the words of all lines together
   * are the events.
   */
  events: string[];
}

interface Scenario {
  description: string;
  /** `id` is optional: a dataset with no id takes the name of the eval, the name of the file. */
  dataset: { id?: string; cases: ScenarioCase[] };
  policy?: TrialPolicy;
  /** `filterTag`: only the cases with this tag run; the others are filtered out. */
  options?: {
    tokenBudget?: number;
    partialChecks?: 'skip' | 'fail';
    filterTag?: string;
    config?: Record<string, unknown>;
  };
  /** Each check is `rate({ name, where: tag(where.tag), over }).atLeast(atLeast)`. */
  checks?: { name: string; where?: { tag: string }; over?: 'cases' | 'trials'; atLeast: number }[];
  /** A scenario whose `expected` has no `datasetId` expects the `id` of its dataset. */
  expected: Omit<Observed, 'datasetId'> & { datasetId?: string };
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
  readonly trialkit = 'infrastructure';
}

async function runScenario(name: string, scenario: Scenario) {
  const scripts = new Map(scenario.dataset.cases.map((c) => [c.id, c.script]));
  const cases: EvalCase<string, string>[] = scenario.dataset.cases.map(
    ({ script: _script, ...evalCase }) => evalCase,
  );
  // Trials that ran out of script. A scenario is wrong when this is not empty.
  const overruns: string[] = [];
  const definition: EvalDefinition<string, string, string> = {
    name,
    dataset: { ...(scenario.dataset.id !== undefined && { id: scenario.dataset.id }), cases },
    task: async (_input, ctx) => {
      const scripted = scripts.get(ctx.caseId)?.[ctx.trial - 1];
      if (scripted === undefined) {
        overruns.push(`${ctx.caseId} trial ${ctx.trial}`);
        throw new Error(`the script of ${ctx.caseId} has no step ${ctx.trial}`);
      }
      const {
        step,
        reason = 'scripted skip',
        usage,
      } = typeof scripted === 'string' ? ({ step: scripted } as StepObject) : scripted;
      if (usage) ctx.addUsage(usage);
      if (step === 'skip') ctx.skip(reason);
      if (step === 'error') {
        throw new ScriptedError(`scripted error in ${ctx.caseId} trial ${ctx.trial}`);
      }
      // A value that is not about infrastructure, as a parser of the reply throws: a `fail`.
      if (step === 'throw') {
        throw new TypeError(`scripted throw in ${ctx.caseId} trial ${ctx.trial}`);
      }
      return step === 'pass' ? 'right' : 'wrong';
    },
    scorers: [equals],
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
    events: reporter.events.map((event) => event.type),
  };
  return {
    observed,
    overruns,
    reporterErrors: result.reporterErrors,
    resultDatasetId: result.datasetId,
  };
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
      ...expected,
      events: events.flatMap((line) => line.split(' ')),
    });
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
