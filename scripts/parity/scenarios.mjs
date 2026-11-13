// Properties: both cores run the same scenario (spec/fixtures/scenarios: a dataset, a policy,
// options, set checks, and a script of steps for each case) the same way. They give the same
// outcome, reason and counts for each case, the same set checks and summary, and the same events.
// The events of the TypeScript run also match the JSON Schema.
import { readFileSync } from 'node:fs';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import fc from 'fast-check';
import { infrastructureError, rate, runEval, tag } from '../../packages/core/dist/esm/index.js';
import { expectSame } from './check.mjs';

const ajv = new Ajv2020({ allErrors: true, strict: false });
addFormats(ajv);
const validateEvent = ajv.compile(
  JSON.parse(
    readFileSync(new URL('../../spec/schemas/events.schema.json', import.meta.url), 'utf8'),
  ),
);

const equals = {
  name: 'equals',
  version: '1',
  score: ({ output, evalCase }) => {
    const pass = output === evalCase.expected;
    return { value: pass ? 1 : 0, pass, reason: `expected ${evalCase.expected}, got ${output}` };
  },
};

function block(milliseconds) {
  const until = performance.now() + milliseconds;
  while (performance.now() < until) {
    // Starve the trial timer to test the deadline check on settlement.
  }
}

/** The eval of a scenario: its task follows the script of each case, one step for each trial. */
function definitionOf(name, scenario, record) {
  const scripts = new Map(scenario.dataset.cases.map((c) => [c.id, c.script]));
  return {
    name,
    dataset: {
      ...(scenario.dataset.id !== undefined && { id: scenario.dataset.id }),
      cases: scenario.dataset.cases.map(({ script: _script, ...evalCase }) => evalCase),
    },
    task: async (_input, ctx) => {
      record.calls[ctx.caseId] = (record.calls[ctx.caseId] ?? 0) + 1;
      const scripted = scripts.get(ctx.caseId)?.[ctx.trial - 1];
      if (scripted === undefined) {
        record.overruns.push(`${ctx.caseId} trial ${ctx.trial}`);
        throw new Error(`the script of ${ctx.caseId} has no step ${ctx.trial}`);
      }
      const {
        step,
        reason = 'scripted skip',
        usage,
        at = 'task',
        blockMs = 0,
      } = typeof scripted === 'string' ? { step: scripted } : scripted;
      if (usage) ctx.addUsage(usage);
      switch (step) {
        case 'hang':
          return new Promise(() => {});
        case 'block':
          if (at === 'task') block(blockMs);
          return 'right';
        case 'skip':
          return ctx.skip(reason);
        case 'error':
          throw infrastructureError(`scripted error in ${ctx.caseId} trial ${ctx.trial}`);
        case 'throw':
          throw new TypeError(`scripted throw in ${ctx.caseId} trial ${ctx.trial}`);
        case 'pass':
          return 'right';
        default:
          return 'wrong';
      }
    },
    scorers: [
      {
        ...equals,
        score(args) {
          const step = scripts.get(args.ctx.caseId)?.[args.ctx.trial - 1];
          if (typeof step === 'object' && step.scorerUsage) args.ctx.addUsage(step.scorerUsage);
          if (typeof step === 'object' && step.step === 'block' && step.at === 'scorer') {
            block(step.blockMs);
          }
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
}

/** What `runEval` does with the scenario, in the form of the oracle's answer. */
async function runScenario(name, scenario) {
  const record = { calls: {}, overruns: [] };
  const events = [];
  const invalid = [];
  const reporter = {
    onEvent(event) {
      const copy = JSON.parse(JSON.stringify(event));
      if (!validateEvent(copy))
        invalid.push(`${copy.type}: ${ajv.errorsText(validateEvent.errors)}`);
      events.push(copy);
    },
  };
  const { filterTag, concurrency, ...options } = scenario.options ?? {};
  const result = await runEval(definitionOf(name, scenario, record), {
    ...options,
    reporters: [reporter],
    ...(filterTag !== undefined && { filter: tag(filterTag) }),
    ...(concurrency !== undefined && { concurrency }),
  });
  const { summary } = result;
  return {
    invalid,
    answer: {
      datasetId: events[0].dataset.id,
      policy: events[0].policy,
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
        cases: summary.cases,
        checks: summary.checks,
        ok: summary.ok,
        ...(summary.stoppedBy !== undefined && { stoppedBy: summary.stoppedBy }),
        usage: summary.usage,
        ...(summary.usageBy !== undefined && { usageBy: summary.usageBy }),
      },
      trialUsage: events
        .filter((event) => event.type === 'TrialCompleted')
        .map(({ caseId, trial, usage, usageBy }) => ({
          caseId,
          trial,
          ...(usage !== undefined && { usage }),
          ...(usageBy !== undefined && { usageBy }),
        }))
        .sort((a, b) => a.caseId.localeCompare(b.caseId) || a.trial - b.trial),
      events: events.map((e) => e.type),
      overruns: record.overruns,
      calls: record.calls,
      reporterErrors: result.reporterErrors.map((e) => `${e.name}: ${e.message}`),
    },
  };
}

// --- generators ---------------------------------------------------------------------------

/** `arbitrary`, or `undefined` once in `rarity + 1` times. */
const rarely = (arbitrary, rarity) =>
  fc.oneof({ weight: rarity, arbitrary: fc.constant(undefined) }, { weight: 1, arbitrary });

const stepWord = fc.oneof(
  { weight: 8, arbitrary: fc.constant('pass') },
  { weight: 6, arbitrary: fc.constant('fail') },
  { weight: 3, arbitrary: fc.constant('error') },
  { weight: 2, arbitrary: fc.constant('throw') },
  { weight: 1, arbitrary: fc.constant('skip') },
);
const step = fc.oneof(
  { weight: 4, arbitrary: stepWord },
  {
    weight: 1,
    arbitrary: fc.record(
      {
        step: stepWord,
        usage: fc.record(
          {
            inputTokens: fc.integer({ min: 0, max: 5 }),
            outputTokens: fc.integer({ min: 0, max: 5 }),
          },
          { requiredKeys: [] },
        ),
        reason: fc.constantFrom('setup failed', 'no key'),
      },
      { requiredKeys: ['step'] },
    ),
  },
);

const policy = fc
  .record({
    trials: fc.oneof(
      { weight: 6, arbitrary: fc.integer({ min: 1, max: 8 }) },
      { weight: 1, arbitrary: fc.integer({ min: 9, max: 40 }) },
    ),
    verdict: fc.constantFrom('all', 'majority', 'atLeast', 'default'),
    fraction: fc.double({ min: 0, max: 1, noNaN: true }),
    earlyStop: fc.constantFrom(true, false, undefined),
    errorRetries: fc.constantFrom(0, 0, 1, 2, 3, undefined),
  })
  .map(({ trials, verdict, fraction, earlyStop, errorRetries }) => ({
    trials,
    ...(verdict === 'atLeast' && {
      verdict: { atLeast: Math.max(1, Math.min(trials, Math.ceil(fraction * trials))) },
    }),
    ...(verdict !== 'atLeast' && verdict !== 'default' && { verdict }),
    ...(earlyStop !== undefined && { earlyStop }),
    ...(errorRetries !== undefined && { errorRetries }),
  }));

const check = fc.record(
  {
    where: fc.option(
      fc.constantFrom('a', 'b').map((name) => ({ tag: name })),
      { nil: undefined },
    ),
    over: fc.option(fc.constantFrom('cases', 'trials'), { nil: undefined }),
    atLeast: fc.oneof(fc.constantFrom(0, 0.5, 1), fc.double({ min: 0, max: 1, noNaN: true })),
  },
  { requiredKeys: ['atLeast'] },
);

const options = fc
  .record({
    tokenBudget: rarely(fc.integer({ min: 1, max: 40 }), 6),
    maxErrors: rarely(fc.integer({ min: 1, max: 5 }), 4),
    partialChecks: rarely(fc.constantFrom('skip', 'fail'), 2),
    filterTag: rarely(fc.constantFrom('a', 'b'), 8),
  })
  .map((chosen) => Object.fromEntries(Object.entries(chosen).filter(([, v]) => v !== undefined)));

/** A scenario: a policy, 1 to 4 cases with a script that has a step more than a case can use. */
const scenarios = policy.chain((chosen) => {
  const length = chosen.trials + (chosen.errorRetries ?? 0) + 1;
  const evalCase = fc.record(
    {
      tags: fc.subarray(['a', 'b']),
      skip: rarely(fc.constant('marked skip'), 8),
      xfail: rarely(fc.constant('known bug'), 5),
      script: fc.array(step, { minLength: length, maxLength: length }),
    },
    { requiredKeys: ['tags', 'script'] },
  );
  return fc
    .record({
      cases: fc.array(evalCase, { minLength: 1, maxLength: 4 }),
      options,
      checks: fc.array(check, { maxLength: 2 }),
    })
    .map((parts) => ({
      dataset: {
        cases: parts.cases.map((c, index) => ({
          id: `c${index + 1}`,
          input: `c${index + 1}`,
          expected: 'right',
          ...(c.tags.length > 0 && { tags: c.tags }),
          ...(c.skip !== undefined && { skip: c.skip }),
          ...(c.xfail !== undefined && { xfail: c.xfail }),
          script: c.script,
        })),
      },
      policy: chosen,
      options: parts.options,
      checks: parts.checks.map((c, index) => ({
        name: `check${index + 1}`,
        ...(c.where && { where: c.where }),
        ...(c.over && { over: c.over }),
        atLeast: c.atLeast,
      })),
    }));
});

/** A scenario in which every step reports tokens, and the run has a budget. */
const budgeted = fc
  .tuple(
    scenarios,
    fc.integer({ min: 1, max: 40 }),
    fc.array(
      fc.tuple(
        fc.integer({ min: 0, max: 6 }),
        fc.integer({ min: 0, max: 6 }),
        fc.integer({ min: 0, max: 6 }),
        fc.integer({ min: 0, max: 6 }),
        fc.integer({ min: 0, max: 8 }),
        fc.boolean(),
        fc.boolean(),
      ),
      {
        minLength: 50,
        maxLength: 50,
      },
    ),
  )
  .map(([chosen, tokenBudget, usages]) => {
    let next = 0;
    const withUsage = structuredClone(chosen);
    for (const c of withUsage.dataset.cases) {
      c.script = c.script.map((scripted) => {
        const [
          inputTokens,
          outputTokens,
          cachedInputTokens,
          reasoningTokens,
          cents,
          knownCost,
          useScorer,
        ] = usages[next++ % usages.length];
        const base = typeof scripted === 'string' ? { step: scripted } : scripted;
        const usage = {
          inputTokens,
          outputTokens,
          cachedInputTokens,
          reasoningTokens,
          ...(knownCost && { cost: cents / 1024 }),
        };
        return { ...base, usage, ...(useScorer && { scorerUsage: usage }) };
      });
    }
    withUsage.options = { tokenBudget };
    return withUsage;
  });

export function scenarioProperties(oracle) {
  const same = (arbitrary, name, runs, seed) => ({
    name,
    runs,
    seed,
    arbitrary,
    async predicate(chosen) {
      const ts = await runScenario('parity', chosen);
      const py = await oracle.ask({ op: 'scenario', name: 'parity', scenario: chosen });
      if (!('ok' in py)) throw new Error(`Python raised ${py.err}`);
      expectSame(ts.answer, py.ok, 'the runs differ');
      if (ts.invalid.length > 0) throw new Error(`invalid events: ${ts.invalid.join('; ')}`);
      if (ts.answer.overruns.length > 0) throw new Error(`overruns: ${ts.answer.overruns}`);
    },
  });
  return [
    same(scenarios, 'scenario: the same outcomes, counts, checks, summary and events', 500, 31),
    same(budgeted, 'scenario with a token budget: the same', 300, 57),
    same(
      fc.constant(
        JSON.parse(
          readFileSync(
            new URL('../../spec/fixtures/scenarios/trial-deadline.json', import.meta.url),
            'utf8',
          ),
        ),
      ),
      'scenario with a trial deadline: the same late task and scorer errors',
      1,
      83,
    ),
  ];
}
