# Guide: unit tests, component evals and black-box evals

Test an LLM feature with a unit test, a component eval and a black-box eval. The guide follows one example app, [`examples/support-triage`](../examples/support-triage). The smallest eval is [`examples/minimal`](../examples/minimal): one model call, exact checks and a rubric judge, replayed from a recording. Imports end in `.ts` because the examples run TypeScript directly in Node.js; use your project's style.

Focused examples cover [pytest](../examples/quickstart-pytest), [HTTP recording and replay](../examples/replay), [history and PR gates](../examples/history), and [black-box HTTP evals](../examples/blackbox).

An eval has a test form and a definition form, and both write the same record. In the test form, `describeEval`, each case is a test whose body runs as the trials of the case. The definition form, `defineEval` with `evalSuite`, is data that a script can also run. `examples/support-triage` uses the definition form, because its scripts and its calibration share the definition.

For the reasons behind the design, see [design.md](design.md). For migration from another tool, see [migrating.md](migrating.md).

## The levels

A unit test, a component eval and a black-box eval answer different questions and have different costs.

|                        | Unit test                                        | Component eval                                                     | Black-box eval                                                       |
| ---------------------- | ------------------------------------------------ | ------------------------------------------------------------------ | -------------------------------------------------------------------- |
| Calls                  | The code around a model call                     | One step: its real request builder, model call and output reader   | The product's public interface (HTTP, UI, queue)                     |
| Model                  | Mocked                                           | Real                                                               | Real                                                                 |
| Other IO (DB, network) | Mocked                                           | Mocked or absent                                                   | Real, in a test environment                                          |
| Question               | Does the code handle each model reply correctly? | Does this prompt and model give the right output for these inputs? | Do users get correct results, end to end?                            |
| Scorers                | Assertions                                       | Deterministic first; a judge for free text only                    | Fact checks first (numbers, dates, citations); a judge for free text |
| Trials                 | 1                                                | `trials` and `verdict`; a fixed number to compare versions         | `trials` and `verdict`; a fixed number to compare versions           |
| Runs                   | Every PR                                         | PRs that change its import graph; on demand                        | On a schedule and on demand, against an environment                  |
| A failure means        | A bug                                            | The step regressed, or the case is wrong                           | Something in the chain regressed; find the step                      |
| Cost                   | None                                             | Low: one step's model calls                                        | High: the full pipeline, many model calls, minutes to hours          |

In the example, these files hold the levels:

| Level          | File                                                                                                                                                                                                                                                                                 | Runs in CI                                                                                          |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------- |
| Unit test      | [`test/triage.test.ts`](../examples/support-triage/test/triage.test.ts)                                                                                                                                                                                                              | On a fake HTTP backend (`unit` project)                                                             |
| Component eval | [`evals/triage.eval.test.ts`](../examples/support-triage/evals/triage.eval.test.ts), with the definition in [`evals/triage.eval.ts`](../examples/support-triage/evals/triage.eval.ts)                                                                                                | On recorded replies (`replay` project)                                                              |
| Black-box eval | [`evals/triage.blackbox.test.ts`](../examples/support-triage/evals/triage.blackbox.test.ts), with the definition in [`evals/triage.blackbox.ts`](../examples/support-triage/evals/triage.blackbox.ts) and the service in [`src/server.ts`](../examples/support-triage/src/server.ts) | On recorded replies, with the service in the test process (`replay` project). Live: `pnpm blackbox` |

Required CI calls no model and no other paid API (see [CI layout](#ci-layout) and [Record and replay model replies](#record-and-replay-model-replies)). A person or a manual job runs the same evals on real models.

## Choose the level

Pick the level by the change that you test.

- Parsing, retries, fallbacks, caching and error handling: a **unit test** with a mocked model.
- A prompt or model change in one step: that step's **component eval**.
- A change across steps (retrieval and answer, a new tool), or a question about what users see: a **black-box eval**.
- A black-box failure: find the failing step in the trace, add a case to that step's component eval, then fix it. The component case keeps the fix covered in PR CI.

## Level 1: a unit test

A unit test checks the code around the model call. The model is a fake, so the test costs nothing and runs on every change.

Give the app's real SDK client a fake `fetch`. The request builder, the SDK and the reply parser still run. Only the network is fake. [`test/fake-openai.ts`](../examples/support-triage/test/fake-openai.ts) has the helper, `fakeOpenAI`.

```ts
// test/triage.test.ts
import { describe, expect, it } from 'vitest';
import { triageTicket } from '../src/triage.ts';
import { fakeOpenAI } from './fake-openai.ts';

describe('triageTicket', () => {
  it('sends the prompt with a strict JSON schema and returns the triage', async () => {
    const seen: unknown[] = [];
    const client = fakeOpenAI((body) => {
      seen.push(body);
      return {
        content: '{"category":"billing","priority":2,"summary":"Double charge"}',
        usage: { inputTokens: 12, outputTokens: 5 },
      };
    });
    const result = await triageTicket('charged twice', { client, model: 'm' });
    expect(result.triage).toEqual({ category: 'billing', priority: 2, summary: 'Double charge' });
    expect(seen[0]).toMatchObject({
      response_format: { type: 'json_schema', json_schema: { strict: true } },
    });
  });

  it('rejects an empty reply instead of guessing', async () => {
    const client = fakeOpenAI(() => ({ content: null }));
    await expect(triageTicket('x', { client, model: 'm' })).rejects.toThrow('empty');
  });

  it('passes a server error through, so the eval records the trial as `error`', async () => {
    const client = fakeOpenAI(() => ({ status: 503, content: 'overloaded' }));
    await expect(triageTicket('x', { client, model: 'm' })).rejects.toThrow(/503/);
  });
});
```

- Assert on what the code does with a reply: the request that it sends, the value that it returns, the error that it throws. Do not assert on the text of a real model.
- Turn the network off for these tests, so a test that reaches it fails at once. [`test/no-network.ts`](../examples/support-triage/test/no-network.ts) replaces the global `fetch` with a function that rejects every request. It lets a request to the loopback interface through, because the black-box eval calls a service that the test starts in its own process.
- A strict parser is production code. It must throw for a reply that is not valid, and the unit test must say so. In an eval, that throw (a `SyntaxError`, a `TypeError`) fails the trial: a reply that the app cannot read is a wrong answer. See [Errors and failures](#errors-and-failures).

## Level 2: a component eval

A component eval runs one step of the app on real models and scores the output. It calls the functions that production calls.

- Call the production function. Do not copy the prompt into the eval.
- Do not add an HTTP route so that a test can reach a step. Import the step.
- Run the eval in the app's own test runner, so it imports code in the same way as the unit tests.
- Give each case its provenance (`held-out`, or `prompt-example` for an example that the prompt quotes), and report the held-out rate on its own: the prompt does not quote those cases.

### The test form

Each `it` is one case, and its body runs as the trials of the case. `run(input)` calls the task, an `expect` checks a fact, and `score` runs a scorer or a judge. The dataset, the trial fields, the set checks and the judge come from [`evals/triage.eval.ts`](../examples/support-triage/evals/triage.eval.ts):

```ts
// evals/guide-triage.eval.test.ts: the component eval in the test form
import { numeric } from '@trialkit/scorers';
import { describeEval } from '@trialkit/vitest';
import { expect } from 'vitest';
import { type Triage, triageTicket } from '../src/triage.ts';
import { evalSetup } from './setup.ts';
import { checks, summaryJudge, tickets, trialPolicy } from './triage.eval.ts';

const { target, judge } = evalSetup('openrouter:z-ai/glm-5.3-flash');
const priority = numeric({
  name: 'priority',
  tolerance: 1,
  scale: 3,
  output: (triage: Triage) => triage.priority,
});
const summary = summaryJudge(judge);

describeEval(
  'support-triage',
  {
    // The production function, with the signal of the trial and its token counts.
    task: async (ticket: string, ctx) => {
      const { triage, usage } = await triageTicket(ticket, { ...target, signal: ctx.signal });
      ctx.addUsage(usage);
      return triage;
    },
    ...trialPolicy, // trials: 3, verdict: 'majority', earlyStop: false, errorRetries: 1
    checks, // every case tagged `regression` passes, and 75% of all trials pass
  },
  (it) => {
    // One case for each ticket. The id names the test, and the tags and the metadata are its marks.
    it.for(tickets.cases)('$id', async ({ input, expected }, { run, score }) => {
      const triage = await run(input);
      expect(triage.category).toBe(expected?.category);
      await score(priority, triage, expected?.priority);
      await score(summary, triage);
    });
  },
);
```

- `task` is the production function. `run(input)` calls it with the trial context and returns its output. Pass `ctx.signal` to the model call, so a timeout or a cancel stops it. Give the token counts to `ctx.addUsage`, so `tokenBudget` and the reports count them.
- `it.for(rows)` declares one case for each row. `$id` puts the id of the row in the test name, so `vitest run -t double-charge` runs one case. The `tags`, `metadata`, `skip` and `xfail` fields of a row are the marks of its case. `skip` and `xfail` are reasons, so each is a non-empty string: `false`, `0` or `''` throws when you declare the case, because such a mark would skip the case or hide its failure. A mark that is `null`, as in a row that you read from JSON, is not given. `it(name, marks, body)` declares one case by hand.
- A failed `expect` fails the trial. `score` records a score, and a score that does not pass fails the trial too. Here `numeric` gives partial credit for a priority that is one step off, and the judge reads the summary. The trial fields (`trials`, `verdict`, `earlyStop`, `errorRetries`) and the set checks are options of `describeEval`.
- Each run writes `eval-results/support-triage.<run id>.jsonl`, the record that `trialkit report` and `trialkit compare` read. The `reporters` option replaces that file, and `reporters: []` records nothing.
- What the task throws follows [Errors and failures](#errors-and-failures): a throw about infrastructure ends the trial in `error`, and any other throw is a `fail`, so a parser that refuses the reply of the model fails the trial with its message as the reason. A body can catch the error, for example to check that the app refuses an input.
- You write no generic arguments. `task` decides the types of `run` and `score`.
- The test form keeps the expected values in the body, not in the record. The dataset hash covers the ids and the marks of the cases. Each case records the hash of the input of its first `run` call. `trialkit compare` leaves out a case whose input changed.

### The definition form: when a script shares the eval

A definition is plain data and functions, and importing it runs nothing. Use it when a script and a test run one eval. The example runs its definition in Vitest and in `scripts/run-evals.ts` (a model comparison with `concurrency`), and its judge in a calibration.

```ts
// evals/guide-triage.eval.ts: a shortened version of evals/triage.eval.ts
import { defineEval, type EvalCase, rate, tag } from '@trialkit/core';
import { exact, numeric } from '@trialkit/scorers';
import type { ModelTarget } from '../src/model.ts';
import { type Category, type Triage, triageTicket } from '../src/triage.ts';

interface Expected {
  category: Category;
  priority: Triage['priority'];
}

const cases: EvalCase<string, Expected>[] = [
  {
    id: 'double-charge',
    input: 'I was charged twice for my March invoice, please refund one of the charges.',
    expected: { category: 'billing', priority: 2 },
    tags: ['billing', 'regression'],
    metadata: { source: 'prompt-example' },
  },
  {
    id: 'refund-policy',
    input: 'What is your refund policy if I cancel the annual plan halfway through?',
    expected: { category: 'billing', priority: 4 },
    tags: ['billing'],
    metadata: { source: 'held-out' },
  },
];

export function triageEval(target: ModelTarget) {
  return defineEval({
    name: 'support-triage',
    dataset: { id: 'support-tickets-v1', cases },
    task: async (ticket, ctx) => {
      const { triage, usage } = await triageTicket(ticket, { ...target, signal: ctx.signal });
      ctx.addUsage(usage);
      return triage;
    },
    scorers: [
      exact({
        name: 'category',
        output: (triage: Triage) => triage.category,
        expected: (expected: Expected) => expected.category,
      }),
      numeric({
        name: 'priority',
        tolerance: 1,
        scale: 3,
        output: (triage: Triage) => triage.priority,
        expected: (expected: Expected) => expected.priority,
      }),
    ],
    trials: 3,
    verdict: 'majority',
    earlyStop: false,
    errorRetries: 1,
    checks: [
      rate({ name: 'no regressions', where: tag('regression') }).atLeast(1),
      rate({ name: 'overall', over: 'trials' }).atLeast(0.75),
    ],
  });
}
```

- `task` receives the case input and a trial context; use `ctx.signal` and `ctx.addUsage` as in the test form.
- You write no generic arguments. TypeScript takes the types from the typed `cases` and from the parameter types of the pickers.
- `dataset.id` names the dataset in the results. Leave it out, and the eval name is the id. Set it when the dataset has a version of its own, as `support-tickets-v1` does. It is not part of the dataset hash.
- Return a wrong answer as a value, so that a scorer fails it. A task throws for what it cannot do, and [Errors and failures](#errors-and-failures) says how a throw counts.

Run the definition in the test runner with `evalSuite`. One test is one case, named by its id. A last test, `set checks`, runs the set checks.

```ts
// evals/triage.eval.test.ts
import { evalSuite } from '@trialkit/vitest'; // '@trialkit/jest' or '@trialkit/node-test' for the other runners
import { evalSetup } from './setup.ts';
import { runLabels, triageEval } from './triage.eval.ts';

const { target, judge } = evalSetup('openrouter:z-ai/glm-5.3-flash');

evalSuite(triageEval(target, judge), {
  name: `support-triage [${target.id}]`,
  labels: runLabels(target, judge),
  trialTimeoutMs: 60_000,
  concurrency: 4,
});
```

Run one case with the runner's name filter: `vitest run -t double-charge`. A set check never passes or fails over a subset of cases. When a name filter drops cases, the check is `skip` with the reason `partial: <k> of <n> cases ran`.

`evalSuite(definition, { concurrency: 4 })` overlaps up to four selected cases while runner tests stay in order. The default is 1, as in `runEval`. Each case keeps sequential trials; result arrays stay in dataset order, while events from different cases can interleave. Vitest and pytest can read selected cases before look-ahead. Jest and node:test fall back to one case at a time under CLI name filters; use `concurrency: 1` for configuration-only or programmatic name filters. Excluded cases cost no calls.

The test form keeps bodies in runner order. `test.concurrent` and `it.concurrent` are not supported: body order is trial order, and set checks must run last. To run test-form evals in parallel, split independent blocks into test files with distinct eval names. Keep every set check with all its cases. With pytest-xdist, use `--dist loadfile`.

A script runs the same definition without a test runner. [`scripts/run-evals.ts`](../examples/support-triage/scripts/run-evals.ts) compares models with `runEval`: one run for each model, with four cases at a time, and the same record as the test runner. `runEval` writes no file by default, so the script names its reporters.

```ts
// scripts/run-evals.ts (shortened)
import { consoleReporter, runEval } from '@trialkit/core';
import { jsonlFile } from '@trialkit/core/node';
import { evalSetup } from '../evals/setup.ts';
import { runLabels, triageEval } from '../evals/triage.eval.ts';

const reporters = [consoleReporter(), jsonlFile({ dir: 'eval-results' })];
const results = await Promise.all(
  process.argv.slice(2).map((spec) => {
    const { target, judge } = evalSetup(spec);
    return runEval(triageEval(target, judge), {
      reporters,
      labels: runLabels(target, judge),
      concurrency: 4,
    });
  }),
);
process.exitCode = results.every((result) => result.summary.ok) ? 0 : 1;
```

### Cases from a file

Put reviewed cases in a JSON Lines file if a test and a script must share them. `readCases` reads one `.jsonl` or `.csv` file and returns its cases in file order:

```ts
import { readCases } from '@trialkit/core/node';

const cases = await readCases('tickets.jsonl');
const dataset = { id: 'support-tickets-v1', cases };
```

Each JSON Lines line is an object with `id` and `input`, and optional `expected`, `tags`, `xfail` and `metadata`. CSV uses an `id,input,expected,tags` header; other columns become string metadata, and `tags` uses `;`. CSV inputs and expected values are strings, but JSON Lines values can be objects. Check the shape of a file's values before a typed task uses them: the reader returns `EvalCase<unknown, unknown>[]`. A bad row raises an error with its path, physical line and reason. A dataset has the same hash whether its cases came from a file or from code. See [the core reader](../packages/core/README.md#cases-from-a-file).

## Agent sessions

Record a hand-written agent loop with `ctx.span`. Keep returning the task's output as before. Capture arguments and results only when you choose to: they can contain sensitive data.

```ts
import { toolCalls, type TrialContext } from '@trialkit/core';
import { describeEval } from '@trialkit/vitest';
import { expect } from 'vitest';
import { executeTool, nextStep } from '../src/agent.ts';

async function answer(question: string, ctx: TrialContext) {
  let index = 0;
  let step = await nextStep(question, null, { signal: ctx.signal });
  for (;;) {
    if (step.type === 'answer') return step.text;
    const result = await executeTool(step.name, step.arguments, { signal: ctx.signal });
    ctx.span({
      name: `execute_tool ${step.name}`,
      spanId: `tool-${index}`,
      attributes: {
        'gen_ai.operation.name': 'execute_tool',
        'gen_ai.tool.name': step.name,
        'gen_ai.tool.call.arguments': step.arguments,
        'gen_ai.tool.call.result': result,
      },
      status: 'ok',
    });
    index += 1;
    step = await nextStep(question, result, { signal: ctx.signal });
  }
}

describeEval('agent', { task: answer }, (it) => {
  it('looks up the order', async (ctx) => {
    expect(await ctx.run('Where is order 42?')).toContain('42');
    expect(toolCalls(ctx.spans).map((call) => call.name)).toEqual(['lookup_order']);
  });
});
```

Record each parent before its children. `ctx.spans` is read-only and starts empty for each trial; `toolCalls` and `modelCalls` preserve record order. Report token usage with `ctx.addUsage`: span attributes do not affect the token budget. The [core README](../packages/core/README.md#agent-spans) describes span fields and limits.

For the AI SDK, await `spansOf` after the stream finishes and record its spans in order. Content capture is opt-in and may include sensitive data:

```ts
import { spansOf } from '@trialkit/core/ai-sdk';
for (const span of await spansOf(result)) ctx.span(span);
```

### Score the session

Use `toolCalls` from `@trialkit/scorers` for required calls and their order. Use `toolPolicy` for forbidden tools, a call limit or repeated identical calls:

```ts
import { toolCalls, toolPolicy } from '@trialkit/scorers';

const required = toolCalls({
  expected: [{ name: 'lookup_order' }],
  order: 'any',
  args: 'ignore',
});
const limits = toolPolicy({
  forbidden: ['delete_order'],
  maxCalls: 5,
  allowRepeated: false,
});
```

Give these scorers to an eval, or call `await ctx.score(limits, output)` in a test body. A missing span list is missing evidence, not a passing policy. A recorded model-only session has zero tool calls.

For custom ordering assertions, compare the `index` fields from core's `toolCalls(ctx.spans)` and `modelCalls(ctx.spans)`. These are positions in the same span list. Check that both calls exist before comparing them. Order proves when a recorded call occurred, not whether the model used its result.

For a semantic check, use `trajectoryJudge({ model, rubric })` from `@trialkit/judge`. It grades the recorded model messages and tool calls against the rubric, rather than grading only the final output. Its Python twin is `trajectory_judge`; `tool_policy` and `tool_calls` are in `trialkit.scorers`.

Choosing this judge sends captured messages, tool arguments and results to its model. Redact sensitive content before recording spans. Missing spans stop the judge before any model request. The judge keeps the same strict reply parsing, error classification and usage attribution as `rubricJudge`.

### Import existing OpenTelemetry spans

Use `spansOf` from `@trialkit/core/otel`, or `spans_of` from `trialkit.core.otel`, to import finished SDK spans. Keep collection local to the test or task; pass the collector to the app's tracing provider instead of registering a global provider.

```ts
import { spansOf } from '@trialkit/core/otel';

// finishedSpans is the app-owned collection for this task, not a process-wide buffer.
for (const span of spansOf(finishedSpans)) ctx.span(span);
```

The converter puts included parents before their children and orders other spans by their source start time. It detaches parents outside the collection and rejects mixed traces. It imports attributes and status, not resources, events or links.

Times are omitted by default: a production timestamp is not a time since this trial started. Supply `{ origin }` in epoch milliseconds, or `origin_ns` in Python, only when that origin is this trial's start. The converter adds no OpenTelemetry dependency and starts no tracing pipeline. See the [core reference](../packages/core/README.md#agent-spans).


## Level 3: a black-box eval

A black-box eval calls the product through its public interface, as a user's client does. It needs the address of the product and does not import its code. It measures the whole chain: the interface, the steps behind it and the model.

The example serves its triage step as an HTTP service ([`src/server.ts`](../examples/support-triage/src/server.ts): `POST /triage` and `GET /health`). The black-box eval is [`evals/triage.blackbox.ts`](../examples/support-triage/evals/triage.blackbox.ts), run by [`evals/triage.blackbox.test.ts`](../examples/support-triage/evals/triage.blackbox.test.ts). It has the dataset, the scorers, the trial fields and the set checks of the component eval. Only the task differs: it sends an HTTP request. The eval uses the definition form, because it reuses those parts of the component eval.

```ts
// evals/guide-blackbox.eval.ts: a shortened version of evals/triage.blackbox.ts
import {
  defineEval,
  infrastructureError,
  type ModelClient,
  type TrialContext,
} from '@trialkit/core';
import { errorMessage, isPlainObject } from '@trialkit/core/util';
import type { Triage } from '../src/triage.ts';
import { checks, tickets, triageScorers, trialPolicy } from './triage.eval.ts';

/** A service that is up answers its health check in milliseconds. */
const SETUP_TIMEOUT_MS = 10_000;

/** The service under test. */
export interface Service {
  url: string;
  /** The setup check (`GET /health`): the reason when the service is not ready, or nothing. It never rejects. */
  ready(): Promise<string | undefined>;
}

export function connect(url: string): Service {
  if (!URL.canParse(url)) throw new TypeError(`the service URL "${url}" is not an absolute URL`);
  let ready: Promise<string | undefined> | undefined;
  return { url, ready: () => (ready ??= checkHealth(url)) }; // one check for the whole run
}

export function blackboxEval(service: Service, judge?: ModelClient) {
  return defineEval({
    name: 'support-triage-blackbox',
    dataset: tickets,
    task: async (ticket, ctx) => {
      // With no service there is nothing to measure: skip the case, with the reason.
      const problem = await service.ready();
      if (problem) ctx.skip(problem);
      return callTriage(service.url, ticket, ctx);
    },
    scorers: triageScorers(judge),
    ...trialPolicy,
    checks,
  });
}

async function callTriage(baseUrl: string, ticket: string, ctx: TrialContext): Promise<Triage> {
  const url = endpoint(baseUrl, 'triage');
  ctx.attach('request', { method: 'POST', url, body: { ticket } }); // before the call, so a failed connection has it too
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ticket }),
    signal: ctx.signal,
  });
  const text = await response.text();
  const requestId = response.headers.get('x-request-id');
  if (requestId) ctx.traceId = requestId; // the link from the result to the log or the trace
  ctx.attach('response', { status: response.status, requestId, body: text });
  if (!response.ok) throw infrastructureError(`POST ${url}: HTTP ${response.status}`);
  return readTriage(text, url);
}

/** A response that is not a triage is an error of the service, never a failed score. */
function readTriage(text: string, url: string): Triage {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw infrastructureError(`POST ${url}: the response is not JSON`);
  }
  if (
    !isPlainObject(value) ||
    typeof value.category !== 'string' ||
    typeof value.priority !== 'number' ||
    typeof value.summary !== 'string'
  ) {
    throw infrastructureError(`POST ${url}: the response is not a triage`);
  }
  const { category, priority, summary } = value;
  return { category, priority, summary } as Triage; // the scorers judge the values
}

async function checkHealth(baseUrl: string): Promise<string | undefined> {
  const url = endpoint(baseUrl, 'health');
  const controller = new AbortController();
  // A timer that is not unref'd: `AbortSignal.timeout` would not keep a plain Node.js process alive.
  const timer = setTimeout(() => controller.abort(), SETUP_TIMEOUT_MS);
  try {
    const response = await fetch(url, { signal: controller.signal });
    await response.text();
    return response.ok ? undefined : `setup failed: GET ${url}: HTTP ${response.status}`;
  } catch (error) {
    const reason = controller.signal.aborted
      ? `no answer within ${SETUP_TIMEOUT_MS} ms`
      : errorMessage(error);
    return `setup failed: GET ${url}: ${reason}`;
  } finally {
    clearTimeout(timer);
  }
}

/** `<base>/<path>`, with or without a slash at the end of `base`: a service can sit under a prefix. */
function endpoint(base: string, path: string): string {
  return new URL(path, base.endsWith('/') ? base : `${base}/`).href;
}
```

```ts
// evals/guide-blackbox.test.ts: the target environment is configuration
import { evalSuite } from '@trialkit/vitest';
import { test } from 'vitest';
import { blackboxEval, connect } from './guide-blackbox.eval.ts';

const url = process.env.TRIAGE_URL;
if (url) {
  const service = connect(url);
  const { origin } = new URL(service.url);

  // The default reporter of Vitest does not print the reason of a skip: put it in the output.
  test(`setup: ${origin} is ready`, async () => {
    const problem = await service.ready();
    if (problem) throw new Error(problem);
  });

  evalSuite(blackboxEval(service), {
    name: `support-triage-blackbox [${origin}]`,
    partialChecks: 'fail', // a case that was skipped because of the setup must fail the run
    trialTimeoutMs: 60_000,
    labels: { target: origin },
  });
}
```

- **Select the environment by configuration.** The example reads `TRIAGE_URL`. When it is set, the eval calls that service, and the judge makes live calls. When it is not set, the test file starts the service in its own process on a free port, with the model behind it. Under the `replay` project, that model replays the recordings of the component eval. So the black-box eval runs in `pnpm test` with no model call.
- **Do not change state that other users share.** If a case must, restore the state in a teardown that also runs when the run is cancelled. The example starts its own service and closes it in `afterAll`.
- **Fail the run when the setup fails.** The task checks the service once, before the first case. The check has a time limit of 10 s, so a service that does not answer is not ready. When the check fails, `ctx.skip(reason)` skips every case, and a page of skipped tests looks like a pass. `partialChecks: 'fail'` makes a set check that covers skipped cases fail, so the run fails. The default reporter of Vitest does not print the reason of a skip, so the example adds a test, `setup: <origin> is ready`, that throws it.
- **Check facts with deterministic scorers.** The category and the priority are facts, so `exact` and `numeric` score them. The judge reads the summary only.
- **Attach the request and the response, and link a trace.** `ctx.attach` puts them in the record of the trial. `ctx.traceId` holds the id that links the trial to a trace or a log line. The example uses the `x-request-id` header, and the service logs a failed request with that id. With a tracing backend, put the trace id here.
- **A bad response is an error of the service.** `fetch` does not throw for an HTTP error status. So the task throws `infrastructureError` for a 502, for a body that is not JSON, and for a body that is not a triage, and the trial ends in `error`: a plain `Error` would be a `fail`. A wrong category is a failed score.
- **Read trends per case.** One red run is a data point. A repeated red is a finding (see [Choose the level](#choose-the-level)).
- **Run it on demand or on a schedule.** `pnpm blackbox` runs it live (`TRIAGE_URL=https://triage.example.com pnpm blackbox`). Do not gate a PR on a shared environment.

## Scorers: deterministic first

Use a deterministic scorer wherever the answer has a form that code can check. A deterministic scorer costs nothing, gives the same result every time, and names the exact reason for a failure.

| Output                        | Scorer                                                                       |
| ----------------------------- | ---------------------------------------------------------------------------- |
| A class or an identifier      | `exact`                                                                      |
| A number, with a tolerance    | `numeric`                                                                    |
| A date, an id, a code         | `regex`, or `exact` on the field                                             |
| A required phrase or citation | `includes`                                                                   |
| A list of items               | `setMatch` (F1, Jaccard, precision, recall)                                  |
| The tool calls of an agent    | `toolCalls` (exact order, in order, or any order; arguments equal or subset) |
| A shape of JSON               | `schema`, with the validator that the app already uses (Standard Schema)     |
| A limit that you can count    | your own scorer                                                              |

A scorer is an object with a `name`, a `version` and a `score` function. Write your own for a rule that only your product has. Change `version` when the logic changes, so `trialkit compare` can tell that two runs used different logic.

```ts
// evals/guide-scorers.ts
import type { Scorer } from '@trialkit/core';
import type { Triage } from '../src/triage.ts';

/** The product rule is a summary of at most 12 words. Code counts words better than a model. */
export function maxWords(limit: number): Scorer<string, Triage> {
  return {
    name: 'summary-words',
    version: '1',
    score: ({ output }) => {
      const words = output.summary.trim().split(/\s+/).length;
      const pass = words <= limit;
      return { value: pass ? 1 : 0, pass, reason: `${words} words, limit ${limit}` };
    },
  };
}
```

- Give `numeric` a `scale` for partial credit. One step off then passes with a lower value, and the score histogram of `trialkit report` shows it.
- A scorer that cannot score its input throws. Its score then does not pass, and its reason is the message of the error: the trial fails, and the other scorers still run. A missing `expected` is different: it is a mistake in the dataset. The trial ends in `error` with `category: case double-charge has no expected value`. Fix the dataset. A scorer that throws a value about infrastructure (a model call of your own scorer that got an HTTP 503) ends the trial in `error`.
- In the test form, `await score(scorer, output, expected?)` runs a scorer in a trial. For a check that one test alone needs, an `expect` in the body is enough.

Vitest and Jest also support `await expect(output).toPass(scorer, expected?)` after explicit `expect.extend(evalMatchers)` registration. It records the same score as `score`; `.not` and calls outside a running eval trial are refused. Setup and type declarations: [Vitest](../packages/vitest/README.md#optional-topass-matcher) and [Jest](../packages/jest/README.md#optional-topass-matcher).

Always await the matcher: discarded matcher promises cannot be detected. Use `score` for strict await enforcement.

## Judges for free text, with a calibration

Use a judge when only a reader can decide: whether a summary is faithful, whether an answer covers the points that it must, whether a tone is right. A judge is a scorer that calls a model.

```ts
// evals/guide-judge.ts
import type { ModelClient } from '@trialkit/core';
import { rubricJudge } from '@trialkit/judge';
import type { Triage } from '../src/triage.ts';

const RUBRIC = [
  'The output is a summary of the support ticket in the input. It meets the rubric only when both are true:',
  '1. It is faithful: it says what the customer reports or asks, and nothing that contradicts the ticket.',
  '2. It invents nothing: each amount, date, product name, cause and promise in it is also in the ticket.',
].join('\n');

export function summaryJudge(model: ModelClient) {
  return rubricJudge({
    name: 'summary',
    model,
    rubric: RUBRIC,
    output: (triage: Pick<Triage, 'summary'>) => triage.summary,
  });
}
```

In the test form, run the judge with `await score(judge, output)`. In the definition form, add it to `scorers`, next to the deterministic ones.

- **The judge sees only what you name.** It sees the case input and the picked output. It sees the `expected` value of the case only when that value is a string, or when the `expected` option picks a string from it. Here `expected` is an object, so the judge gets no reference answer.
- **A judge reply that cannot be read is an error, and so is a model call that fails.** The judge reads a strict JSON object. Anything else ends the trial in `error`, never in `pass` or `fail`. The judge also wraps every error of its model call as an infrastructure error: an HTTP error, a timeout, or a plain `Error` of a custom client. The message is `judge model call failed: <message>`, with the original as `cause`. Use `errorRetries` to retry both.
- **There is no response cache.** Each trial calls the judge again, so repeated trials also measure the variance of the judge.
- **Temperature.** The judge sends none by default, so the model runs at its own temperature. Set `temperature: 0` to lower the variance of the verdicts, for a model that accepts it. Some models reject one: the OpenAI gpt-5 models answer `temperature: 0` with HTTP 400.
- **The prompt is versioned data.** Each judge score records the template, a hash of the rendered system prompt and the judge model. When one of them changes, verdicts do not compare, and `trialkit compare` warns about it. Never change the text of a released template. Add a new version.
- **Use a judge from another model family than the model under test.** A judge can favor the wording of its own model, and the calibration does not measure that.

### Calibrate before you trust a judge

A judge that nobody calibrated is advisory. Label real outputs by hand, with the judge's verdict hidden, and include cases near the boundary. Then run `calibrate` on them. [`evals/summary-labels.json`](../examples/support-triage/evals/summary-labels.json) holds the labeled summaries of the example.

```ts
// evals/guide-calibration.test.ts
import { calibrate } from '@trialkit/judge';
import { expect, test } from 'vitest';
import { labeledSummaries } from './calibration.ts';
import { calibrationJudge } from './setup.ts';
import { summaryJudge } from './triage.eval.ts';

test('the summary judge agrees with the human labels', { timeout: 120_000 }, async () => {
  const report = await calibrate(summaryJudge(calibrationJudge()), labeledSummaries);
  expect(report.errors).toEqual([]); // a judge call that threw is not a disagreement
  expect(report.agreement).toBeGreaterThanOrEqual(0.9);
});
```

- A label is the human decision: a boolean for a rubric judge, a string for a classifier. It is not the `expected` value of a case.
- Read agreement together with Cohen's kappa. With 90 passes in 100 cases, a judge that always says "pass" agrees 90% of the time and has a kappa of 0.
- A small set gives a coarse number. With 14 labels, one more disagreement lowers the agreement from 0.929 to 0.857.
- Keep some labeled cases aside. Do not tune the rubric on the cases that you report.
- Calibrate again after a change of the rubric, the template or the judge model. The example runs its calibration in CI on recorded judge replies, so a change that breaks it fails the test run.

## Errors and failures

A thrown error is either a wrong answer or an infrastructure problem. A `fail` lowers the pass rate. An `error` leaves the pass rates, and `errorRetries` can retry it. `trialkit compare` fails the gate when a case that had a verdict now ends in `error`. One rule sorts what the task, a scorer, a set check or the body of a test throws, and the Python package has the same rule.

A thrown value is an `error` when it is about infrastructure. Every other value is a `fail`, and its message is the reason. The rule reads the value and the errors linked by `cause`, `lastError` and `errors`: at most three links and 64 values, breadth-first. Python follows `__cause__`, or an unsuppressed `__context__`, for `cause`. A value is about infrastructure when it has one of these signals:

- the brand of `infrastructureError` (see below);
- a name such as `AbortError`, `TimeoutError`, `APIConnectionTimeoutError`, `APITimeoutError` or `ReadTimeout`, or `RetryError` / `AI_RetryError` with `reason: 'maxRetriesExceeded'`. The full list is in [the spec](../spec/README.md#error-classification). Core reads the error's `name` and its constructor or class name, without importing an SDK;
- an integer `status` or `statusCode` from 400 to 599 on the error or its `response` (`status_code` in Python);
- a network `code`: `ECONNRESET`, `ECONNREFUSED`, `ECONNABORTED`, `ETIMEDOUT`, `ENOTFOUND`, `EAI_AGAIN`, `EPIPE`, `EHOSTUNREACH`, `ENETUNREACH`, and the undici codes for a socket error (`UND_ERR_SOCKET`) and for connect, headers and body timeouts;
- the `TypeError` `fetch failed` of Node.js.

An HTTP 4xx counts as well. A 401 means the key is wrong, and a 404 means the model or the recording is not there. A 400 means the request was refused, for example a prompt that is too long. None of them is an answer of the model.

| What the code throws                                               | Class   |
| ------------------------------------------------------------------ | ------- |
| `JSON.parse` of a reply that is not JSON (`SyntaxError`)           | `fail`  |
| `TypeError: Cannot read properties of undefined` in your code      | `fail`  |
| A failed `expect` or `assert`                                      | `fail`  |
| `new Error('unknown tool: unicorn')`                               | `fail`  |
| An SDK error with `status: 401`, `404` or `503`                    | `error` |
| `TypeError: fetch failed`, or an error with the cause `ECONNRESET` | `error` |
| The 404 of a replay that has no recording for a request            | `error` |
| `infrastructureError('POST /triage: HTTP 502')`                    | `error` |

A parser of the reply of the model is the first row. Let its `SyntaxError` through, and a reply that is not JSON fails the trial:

```ts
// evals/guide-errors.ts
import { infrastructureError, type TrialContext } from '@trialkit/core';

/** The reply of the model must be JSON. A reply that is not is a wrong answer: the `SyntaxError` fails the trial. */
export function readCategory(reply: string): string {
  return (JSON.parse(reply) as { category: string }).category;
}

/** `fetch` does not throw for an HTTP error status. Mark the reply that is not ok, so that the trial ends in `error`. */
export async function callService(
  url: string,
  ticket: string,
  ctx: TrialContext,
): Promise<unknown> {
  const response = await fetch(url, {
    method: 'POST',
    body: JSON.stringify({ ticket }),
    signal: ctx.signal,
  });
  const text = await response.text();
  if (!response.ok) throw infrastructureError(`POST ${url}: HTTP ${response.status}`);
  try {
    return JSON.parse(text);
  } catch (cause) {
    throw infrastructureError(`POST ${url}: the body is not JSON`, { cause });
  }
}
```

- **An SDK needs no mark for these signals.** OpenAI, Anthropic, the AI SDK and HTTP clients expose the listed names, statuses, network codes or linked errors. Other errors still need a signal: a plain `Error('HTTP 502')` would be a `fail`. Throw `infrastructureError(message, { cause })` for it. `callService` above does it.
- **Which side of the line is the service?** In a component eval, the code under test is yours: a parser that refuses the reply is a wrong answer. In a black-box eval, the service is the infrastructure: its bad reply is an `error`, and a wrong category is a failed score.
- **A validator that throws is a wrong answer.** The `schema` scorer gives a score that does not pass, with the message as the reason, so the trial fails. A validator that throws an error about infrastructure (an SDK error with `status: 503`) ends the trial in `error`.
- **A mistake in the use of trialkit is an `error`**, never a `fail`. For example: a `run` or a `score` that the body did not await, an input that is not JSON, a scorer result that is not valid, or a runner feature that does not combine with trials. The test error keeps its class (a `TypeError`) and points at your call.

## Trial policies

A model gives different answers to the same input. The trial fields say how many times to run each case and how the trials become one verdict (`TrialPolicy` is their type).

```ts
// evals/guide-policy.ts
import type { TrialPolicy } from '@trialkit/core';

/** A smoke check: stops after two trials that agree. */
export const smoke: TrialPolicy = { trials: 3, verdict: 'majority' };

/** A measurement: every case runs five times, so pass rates compare across runs. */
export const measure: TrialPolicy = {
  trials: 5,
  verdict: { atLeast: 4 },
  earlyStop: false,
  errorRetries: 1,
};
```

- `trials` is the most trials that count toward the verdict. `verdict` is `'all'`, `'majority'` or `{ atLeast: n }`.
- With `earlyStop: true` (the default), a case stops when the remaining trials cannot change its verdict. This saves model calls.
- `errorRetries` gives extra trials for trials that ended in `error`, which are infrastructure problems (see [Errors and failures](#errors-and-failures)). A trial that failed counts toward `trials`, so nothing retries it. Retries do not count toward `trials`. Transport retries (a 429, a 5xx) belong in the model client: set `maxRetries` on the SDK client.
- `ctx.skip(reason)` ends a case. While the counted trials have not decided the verdict, the case is `skip`. Once they have, the case keeps its verdict, also with `earlyStop: false`: a decided failure does not become a skip. The skipped trial has no result and no count, and its tokens still count toward `tokenBudget`.
- To compare two versions, use `earlyStop: false` and the same `trials` for both. Otherwise the trial counts differ by case, and the rates do not compare.
- The trial fields are top-level fields of a definition and options of `describeEval`. Spread an object of them: `defineEval({ name, dataset, task, scorers, ...measure })`, or `describeEval('support-triage', { task, ...measure }, (it) => { … })`. There is no `policy` key, and it throws. A key that is not a field (`trial`) throws too, with the name of the field that it is close to.

### One policy for each eval

Each `describeEval` call has its own policy, and so does each module or class that `describe_eval` marks in pytest. There is no policy for one case: put a case that needs another bar in a block of its own. Each block is its own eval and its own series in a report, so give it a distinct name.

```ts
// evals/guide-strict.eval.test.ts: one case with a higher bar, in a block of its own
import { describeEval } from '@trialkit/vitest';
import { expect } from 'vitest';
import { triageTicket } from '../src/triage.ts';
import { evalSetup } from './setup.ts';

const { target } = evalSetup('openrouter:z-ai/glm-5.3-flash');

describeEval(
  'support-triage-strict',
  {
    task: async (ticket: string, { signal }) =>
      (await triageTicket(ticket, { ...target, signal })).triage,
    trials: 20,
    verdict: { atLeast: 16 },
  },
  (it) => {
    it('double-charge', async ({ run }) => {
      expect((await run('I was charged twice for my March invoice.')).category).toBe('billing');
    });
  },
);
```

- With early stop (the default), the case stops after 16 passes, or after 5 failures, when 16 passes are no longer possible. With `earlyStop: false`, all 20 trials run.
- A verdict that needs more passes than there are `trials` throws when the block is declared.

### What a majority verdict tells you

A majority verdict per case is a smoke signal. It is not a measurement. A case with a true pass rate of 70% passes a majority of 3 in 78% of the runs, so a flaky case looks stable.

| True pass rate of a case | Passes, majority of 3 | Passes, majority of 5 |
| ------------------------ | --------------------- | --------------------- |
| 50%                      | 50%                   | 50%                   |
| 60%                      | 65%                   | 68%                   |
| 70%                      | 78%                   | 84%                   |
| 80%                      | 90%                   | 94%                   |
| 90%                      | 97%                   | 99%                   |

To compare two versions, run a fixed number of trials and compare the trial pass rates with their intervals (`trialkit compare` does this). One trial per case is not a gate for a nondeterministic task: its verdict is one sample, so the same code can pass today and fail tomorrow.

## Set checks and thresholds

A set check judges many cases together, for example a pass rate in one slice. `rate` builds one.

```ts
// evals/guide-checks.ts
import { rate, tag, wilson } from '@trialkit/core';

// A baseline of five runs of one model: 222 of 240 trials passed (92.5%).
const baseline = wilson(222, 240); // { low: 0.8845…, high: 0.9520… }

export const checks = [
  // Cases that must never fail. Cases are the unit by default.
  rate({ name: 'no regressions', where: tag('regression') }).atLeast(1),
  // The threshold is the low bound of the baseline, rounded down, not the rate of one run.
  rate({ name: 'overall', over: 'trials' }).atLeast(Math.floor(baseline.low * 100) / 100),
];
```

- Set a threshold from the low bound of a baseline, not from the rate of one run. A threshold at the observed rate of one run fails many later runs by chance.
- `over: 'cases'` (the default) counts passing cases. `over: 'trials'` counts all counted trials. Use it with a fixed number of trials (`earlyStop: false`).
- A check that covers cases which did not run is `skip`, never a pass. A check that finds no case to cover is `error`. An `error` case makes a check that covers it `error`.
- Keep the rates of a baseline in the history (see [History and reports](#history-and-reports)). Then the threshold comes from data.
- In the test form, give the checks to the `checks` option of `describeEval`.

## CI layout

Split the jobs by cost.

| Job                            | When                                                         | Calls a model | Gate                                                            |
| ------------------------------ | ------------------------------------------------------------ | ------------- | --------------------------------------------------------------- |
| Unit tests                     | Every PR, required                                           | No            | Yes                                                             |
| Component evals on replies     | Every PR, or the PRs that change their import graph          | No            | Yes: a replay is deterministic                                  |
| Component evals on real models | On demand (`workflow_dispatch`), or in a separate opt-in job | Yes           | Optional at first. Required when its rates are stable over runs |
| Black-box evals                | On a schedule and on demand, against an environment          | Yes           | No. Post the report link                                        |

The example splits these jobs with Vitest projects. A project is a named group of test files with its own settings.

```ts
// vitest.config.ts (shortened)
import { defineConfig } from 'vitest/config';

const evalFiles = ['evals/**/*.eval.test.ts'];
const blackboxFiles = ['evals/**/*.blackbox.test.ts'];

export default defineConfig({
  test: {
    projects: [
      // Every change: the code around the model call, on a fake HTTP backend.
      {
        test: {
          name: 'unit',
          include: ['test/**/*.test.ts'],
          setupFiles: ['./test/no-network.ts'],
        },
      },
      // Every change: the evals end to end on recorded replies. The black-box eval runs the
      // service inside the test process. No network but the loopback interface, no key, no fees.
      {
        test: {
          name: 'replay',
          include: [...evalFiles, ...blackboxFiles],
          env: { TRIALKIT_CASSETTES: 'replay', TRIAGE_URL: '' },
          setupFiles: ['./test/no-network.ts'],
        },
      },
      // On demand: the component eval on real models. It costs money.
      { test: { name: 'evals', include: evalFiles } },
      // On demand: the black-box eval against a real service (TRIAGE_URL). It costs money.
      { test: { name: 'blackbox', include: blackboxFiles, env: { TRIALKIT_CASSETTES: '' } } },
    ],
  },
});
```

The required job runs `vitest run --project unit --project replay`. It needs no secret. The job that runs real models runs only when a person starts it, and only its eval step gets the model key. The key is a secret of a GitHub environment that allows only the `main` branch, so a workflow on another branch cannot read it. The job can read the repository and nothing more: it has no token that can push.

```yaml
# .github/workflows/evals.yml (shortened)
on:
  workflow_dispatch:
    inputs:
      models:
        description: Comma-separated <provider>:<model> list (each call is billed)
        required: true
permissions:
  contents: read
jobs:
  eval:
    runs-on: ubuntu-latest
    timeout-minutes: 30
    environment: evals # the key is a secret of this environment
    env:
      TRIAGE_EVAL_MODELS: ${{ inputs.models }} # an input goes in env, never in a run: script
    steps:
      - uses: actions/checkout@fbc6f3992d24b796d5a048ff273f7fcc4a7b6c09 # v5.1.0
        with:
          persist-credentials: false
      - run: pnpm install --frozen-lockfile && pnpm build
      - run: pnpm eval
        working-directory: examples/support-triage
        env:
          OPENROUTER_API_KEY: ${{ secrets.OPENROUTER_API_KEY }} # only this step has the key
```

Pin each action to a full commit SHA, as the checkout step does. A tag can move to other code, and that code would run in a job that has the key. The real [`evals.yml`](../.github/workflows/evals.yml) also keeps the push of the history in a job of its own, which has no key.

- **Give each run a token budget.** `tokenBudget` is a positive integer. When the trials of a run have used that many tokens (input plus output, from `ctx.addUsage`, judges included), no new trial starts. The cases without a verdict end in `skip`. The closing hook fails the suite, because a run that did not run everything is not a pass.

  ```ts
  // evals/guide-budget.test.ts
  import { evalSuite } from '@trialkit/vitest';
  import { evalSetup } from './setup.ts';
  import { triageEval } from './triage.eval.ts';

  const { target, judge } = evalSetup('openrouter:z-ai/glm-5.3-flash');

  evalSuite(triageEval(target, judge), { tokenBudget: 400_000, trialTimeoutMs: 60_000 });
  ```

  For an outage, also set `runTimeoutMs: 600_000` or `maxErrors: 5` on `evalSuite` or `runEval` (Python: `run_timeout_ms`, `max_errors`). Both default to off. The deadline bounds case execution across the whole run; the error limit counts error trials, including retries. Either stops in-flight work and skips unstarted cases, with `stoppedBy: 'runTimeout'` or `'maxErrors'`. Partial set checks skip by default, and the closing hook and compare gate fail. Unlike `tokenBudget`, these guards do not need reported usage.

  Report the task's model usage with `ctx.addUsage(result.totalUsage)` for AI SDK v6 or v7, or wrap a plain task with `withUsage(task, result => result.totalUsage)`. Add `cost` in USD when the provider supplies it. The report separates scorer usage from task usage and shows metric means. `trialkit compare base head --max-cost 1.00` fails when the head run exceeds one dollar or any trial has unknown cost. No cost gate is set by default.

- **Run only what a change affects.** Vitest selects tests by changed files: `vitest run --changed origin/main` runs the test files whose import graph reaches a changed file. This works because the evals import the production code and the dataset (`import dataset from './tickets.json'`, not a file read). With a checkout, use `fetch-depth: 0`, so the base commit exists. For the other runners, see the table in [design section 10](design.md#10-runner-adapters).
- **Test the selection.** A selection that is too wide reruns evals for nothing. One that is too narrow lets a regression through unrun. [`scripts/changed-check.mjs`](../scripts/changed-check.mjs) (`pnpm check:changed`, the last step of `pnpm check`) tests the selection of the example. It copies the example into a temporary Git repository, makes one change at a time, and asserts the exact files that `vitest list --changed HEAD` selects:

  | Change                                         | Selected                                                                                                                                                                            |
  | ---------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
  | The prompt (`src/triage.ts`)                   | Every test file                                                                                                                                                                     |
  | The dataset (`evals/tickets.json`)             | The component eval, the black-box eval, the calibration and the tests that import the dataset                                                                                       |
  | The eval definition (`evals/triage.eval.ts`)   | The component eval, the black-box eval, the calibration and the tests of the eval wiring. Not the unit tests of the step, the cassette and the service                              |
  | The judge labels (`evals/summary-labels.json`) | The calibration and the test of the eval wiring `test/eval.test.ts`. Not the component eval and the black-box eval                                                                  |
  | The model port (`src/model.ts`)                | The component eval, the black-box eval, the calibration, and the tests of the eval wiring, the cassette and the step. Not the tests of the service, which import only types from it |
  | A unit test                                    | That test only                                                                                                                                                                      |
  | The HTTP service (`src/server.ts`)             | The black-box eval and the tests of the service. Not the component eval, because it calls the step directly                                                                         |
  | A recording or a README                        | Nothing. A test reads a recording from disk when it runs, so Vitest does not see it as an import                                                                                    |

  After a new recording, run the tests yourself.
- **Keep a time limit.** `trialTimeoutMs` (default 120 s) ends a hung trial in `error`. The runner's own test timeout is off for eval tests. Add `runTimeoutMs` to bound case execution across the run, not only one trial.
- **Label replayed runs** (`model=replay:<model>`), so they never mix with real runs in a report.

## Record and replay model replies

A whole eval can run in required CI with no model call. Record the HTTP replies of a real run once. Replay them on every change.

[`@trialkit/replay`](../packages/replay/README.md) has two `fetch` wrappers. Both go to the `fetch` option of the app's client, so the request builder, the SDK and the parser run in every mode. Only the network is replaced.

```ts
// evals/guide-replay.ts
import { fileURLToPath } from 'node:url';
import { type Cassette, recordingFetch, replayFetch } from '@trialkit/replay';
import { loadCassette, saveCassette } from '@trialkit/replay/node';
import { modelFromEnv } from '../src/model.ts';

const path = fileURLToPath(new URL('./cassettes/guide.json', import.meta.url));

/** Record: real requests, and each 2xx JSON reply or text stream goes into the cassette. */
export function recordingModel() {
  const cassette: Cassette = [];
  return modelFromEnv('openrouter:z-ai/glm-5.3-flash', process.env, {
    fetch: recordingFetch(fetch, cassette, { save: () => saveCassette(path, cassette) }),
  });
}

/** Replay: no network and no key. A request that was not recorded gets a 404. */
export function replayingModel() {
  return modelFromEnv(
    'openrouter:z-ai/glm-5.3-flash',
    { OPENROUTER_API_KEY: 'replay' },
    { fetch: replayFetch(loadCassette(path), { hint: 'Run `pnpm record` to record again.' }) },
  );
}
```

- A cassette is a JSON array. Each entry holds one request and the responses that the server gave to it, in the order of the calls. A whole-body response holds parsed JSON. A streamed response holds its status, headers and text chunks. A replay answers only the exact request that was recorded. No request header counts, unless the `matchHeaders` option names it. The option refuses a header that holds a credential (`authorization`, `cookie`, `x-api-key`). A key that an SDK puts in the URL needs `redactQuery`.
- A changed prompt, model, rubric or case is a different request. It gets a 404 that names the request and ends with your `hint`. A 404 is an HTTP error status, so the SDK error ends the trial in `error`: it never passes or fails by accident. A person records the changed request, because that costs money and no CI job does it.
- To add one case, load the current cassette and call `recordingFetch(fetch, cassette, { mode: 'auto', save })`. It replays a hit without a network call, calls the real server for a miss and saves the changed cassette file.
- The recorder keeps a 2xx JSON response only when it has no `error` member, so the SDK retries as in a live run, and an error never replays. It also keeps SSE and chunked JSON formats such as NDJSON as chunks. It writes no file itself: give it `save`, or save the cassette when the run ends. A stream calls `save` after its final chunk.
- A whole-body cassette response keeps parsed JSON, so a replay and `saveCassette` write it with `JSON.stringify`: `-0` comes back as `0`, and a number beyond the largest double (`1e400`) as `null`.
- A replay checks the wiring and the scoring, not the model. A recording is one sample. When a recording fails a case, that is a result: fix the prompt or the dataset, then record again. Do not edit a cassette, and do not mark the case `xfail` to hide it.
- Judge calls go through the same mechanism. Give the judge the same client, or the same wrapper. Then the calls of a model under test and the judge calls that grade it share one cassette.
- If you use a framework that makes the HTTP calls for you, record and replay at the same layer: the `fetch` that the SDK client takes. Do not add a test-only code path to the app.
- [`examples/minimal/openrouter.ts`](../examples/minimal/openrouter.ts) is a complete setup: replay (the default), live calls, and a mode that replays known calls while it records misses. `examples/support-triage` uses the same package for its model and judge calls.

## History and reports

Every run writes one JSON Lines file. The files are the history. Keep them in a Git branch, a bucket or CI artifacts. Label each run, so a report can group them.

```ts
// evals/guide-labels.ts
import type { ModelTarget } from '../src/model.ts';

export function labels(target: ModelTarget, env: NodeJS.ProcessEnv = process.env) {
  return {
    model: target.id, // '<provider>:<model>'; 'replay:<provider>:<model>' for a replayed run
    prompt: 'triage@4+879b9a', // the declared version plus a hash of the prompt text
    commit: env.GITHUB_SHA?.slice(0, 7) ?? 'local',
    env: env.CI ? 'ci' : 'local',
  };
}
```

Install `trialkit`. Then build a report from the files, and compare two sets of results.

```sh
trialkit report eval-history --by model,prompt                      # trialkit-report.html
trialkit report eval-history --by model --format markdown           # for a job summary
trialkit compare eval-history eval-results --format markdown --out comparison.md --fail-on-regression
```

- `trialkit report` shows, per series, the trial pass rate of each run over time with 95% intervals. It also shows the consistency of each case, the score histograms, and the cases that flipped since the last run.
- The report marks a run whose dataset or trial policy differs from the previous completed run of its series, because those rates do not compare. An incomplete run between two completed runs is skipped.
- When a series uses `earlyStop: true` with more than one trial, `report` and `compare` warn that its trial pass rate can be biased. Use `earlyStop: false` when you measure or compare rates.
- In the HTML file, select the start time of a run to see its cases and trials. A trial shows the input and output of each task call, the scores with their reasons, the judge of a score, and the errors.
- `trialkit compare <base> <head>` pairs the runs by eval name and `model` label. It shows the cases that changed outcome and the change of the pass rates with 95% intervals. It leaves out a case whose input changed.
- If both sides choose the same run id, `compare` exits 1 with a reason, even without `--fail-on-regression`.
- `trialkit compare` warns when the dataset, the policy, a scorer version, or the template, prompt hash or model of a judge differs. It lists the config fields that differ without a warning, because a config change is often the thing under test.
- With `--fail-on-regression`, `trialkit compare` exits 1 when:
  - a case tagged `regression` or a set check goes from pass to fail or error;
  - a case that passed or failed now ends in `error`;
  - the trial pass rate falls, and the whole 95% interval of the change is below 0;
  - the head run stopped early, or has fewer case results than `RunStarted.dataset.size` (`1 of 4 cases ran in head`);
  - a case that passed or failed in base and has a gated tag is absent in head (`removed`).
- Tag the cases that must never break `regression`. The flip of another case from pass to fail shows as `flipped`, and it does not fail the gate by itself.
- Label every run with `model`. When several runs of an eval have no label, `trialkit compare` stops, because it cannot tell which run stands for the eval.
- Declare each eval name and label mapping once per test file. The adapters reject two suites with the same name and value-equal labels in one file; they do not keep a process-wide registry.
- For the first pull request, which has no history, `--allow-missing-base` makes a missing or empty base pass with a notice.
- [`.github/workflows/evals.yml`](../.github/workflows/evals.yml) keeps the history on an `eval-history` branch, and builds the report from the whole branch. It runs only by hand.
- This repository gates its own pull requests with [`.github/workflows/check.yml`](../.github/workflows/check.yml). It requires successful base preparation and replay, then compares matched series and posts one updated comment. An entirely missing baseline or nothing compared fails the gate; unmatched head series do not. It does not use `--allow-missing-base`. Replays call no model.
- Details of both commands: [`packages/cli/README.md`](../packages/cli/README.md).

### Gate a config change

Labels name a run. The `config` option records the settings that the run tested, as a JSON object: the model, the effort, the prompts and the response schema, wherever the app keeps them. `RunStarted` records the config with its hash, so the commands can group and compare runs by it.

- `trialkit report --by config` makes one series per config, and `--by config.effort` one series per value of a field.
- `trialkit compare` lists the config fields that differ. A config difference never makes an eval regress, and the runs still compare.
- To gate a config that lives outside the code, run the eval on production and on the candidate into one history. Then compare the two configs of that history: `trialkit compare history history --by config --base-config sha256:<12 hex> --head-config sha256:<12 hex> --fail-on-regression`. A hash start as a report shows it, or a field such as `effort=low`, chooses the runs of each side.
- [`examples/config-from-db`](../examples/config-from-db) does this for a config in a database. For an MLflow Prompt Registry alias, `loadPrompt({ host, name, alias })` of [`@trialkit/report-mlflow`](../packages/report-mlflow/README.md) reads the prompt for the config.
- Keep API keys and other secrets out of `config`: the record holds it.

### Reports of this repository

Each text below is the output of `trialkit report` on the history that an example commits, not a screenshot. `pnpm docs:reports` writes the text, and `pnpm check` fails when a text is out of date. The docs site also shows the HTML report of each history in a frame under its text.

- [`history-sample/`](../examples/support-triage/history-sample) of `support-triage`: three models on three prompt versions, two runs each.
- [`history/compare-classify/`](../examples/compare-models/history/compare-classify) of `compare-models`: two runs each of two similarly priced models on one eval.
- [`history/routing/`](../examples/compare-models/history/routing) of `compare-models`: two runs each of a model router (`typesafe/jev-router`) and a fixed model.
- [`history/`](../examples/config-from-db/history) of `config-from-db`: two runs each of a production config and a candidate config, from a database.

<!-- report:start support-triage -->

<!-- Written by pnpm docs:reports from examples/support-triage/history-sample. Do not edit it: change the history. -->

The output of `trialkit report examples/support-triage/history-sample --by model,prompt --format markdown`:

#### trialkit report

1 eval, 18 runs, from 2026-10-31 14:36 to 2026-10-31 14:42 UTC. Series by model · prompt.

##### support-triage

| Series                                                    | Runs | Case pass rate (95% CI) | Trial pass rate (95% CI) | Trend | Error trials | Latest run (UTC) |
| :-------------------------------------------------------- | ---: | ----------------------: | -----------------------: | :---- | -----------: | :--------------- |
| openrouter:anthropic/claude-haiku-5.5 · triage@1+b590cb   |    2 |    100.0% (80.6–100.0%) |     100.0% (92.6–100.0%) | `██`  |            0 | 2026-10-31 14:39 |
| openrouter:anthropic/claude-haiku-5.5 · triage@2+1721e6   |    2 |    100.0% (80.6–100.0%) |     100.0% (92.6–100.0%) | `██`  |            0 | 2026-10-31 14:41 |
| openrouter:anthropic/claude-haiku-5.5 · triage@3+6de1a1   |    2 |    100.0% (80.6–100.0%) |     100.0% (92.6–100.0%) | `██`  |            0 | 2026-10-31 14:42 |
| openrouter:deepseek/deepseek-v4.1-flash · triage@1+b590cb |    2 |    100.0% (80.6–100.0%) |     100.0% (92.6–100.0%) | `██`  |            0 | 2026-10-31 14:39 |
| openrouter:deepseek/deepseek-v4.1-flash · triage@2+1721e6 |    2 |    100.0% (80.6–100.0%) |     100.0% (92.6–100.0%) | `██`  |            0 | 2026-10-31 14:41 |
| openrouter:deepseek/deepseek-v4.1-flash · triage@3+6de1a1 |    2 |    100.0% (80.6–100.0%) |     100.0% (92.6–100.0%) | `██`  |            0 | 2026-10-31 14:42 |
| openrouter:z-ai/glm-5.3-flash · triage@1+b590cb           |    2 |      87.5% (64.0–96.5%) |       87.5% (75.3–94.1%) | `▇▇`  |            0 | 2026-10-31 14:39 |
| openrouter:z-ai/glm-5.3-flash · triage@2+1721e6           |    2 |      93.8% (71.7–98.9%) |       91.7% (80.4–96.7%) | `█▇`  |            0 | 2026-10-31 14:41 |
| openrouter:z-ai/glm-5.3-flash · triage@3+6de1a1           |    2 |    100.0% (80.6–100.0%) |       97.9% (89.1–99.6%) | `██`  |            0 | 2026-10-31 14:42 |

_Trend: the trial pass rate of each completed run in the window, oldest first, on a fixed scale from ▁ 0% to █ 100%, so rows compare._

**openrouter:anthropic/claude-haiku-5.5 · triage@1+b590cb usage** (series total of completed runs): Tokens in / out / cached / reasoning: 48390 / 10667 / unknown / unknown; cost (USD): unknown; judge share: unknown tokens, unknown cost.

**openrouter:anthropic/claude-haiku-5.5 · triage@1+b590cb metric means**: none.

- Run `75a75702-874d-41a0-965f-ea935521e996`: Tokens in / out / cached / reasoning: 24195 / 5778 / unknown / unknown; cost (USD): unknown; judge share: unknown tokens, unknown cost.
- Run `9b0035e6-4312-42e2-8b11-4fc0cf4caa01`: Tokens in / out / cached / reasoning: 24195 / 4889 / unknown / unknown; cost (USD): unknown; judge share: unknown tokens, unknown cost.

**openrouter:anthropic/claude-haiku-5.5 · triage@2+1721e6 usage** (series total of completed runs): Tokens in / out / cached / reasoning: 51270 / 12268 / unknown / unknown; cost (USD): unknown; judge share: unknown tokens, unknown cost.

**openrouter:anthropic/claude-haiku-5.5 · triage@2+1721e6 metric means**: none.

- Run `d03d1344-15f2-4477-a509-22ee13950699`: Tokens in / out / cached / reasoning: 25635 / 6197 / unknown / unknown; cost (USD): unknown; judge share: unknown tokens, unknown cost.
- Run `03378131-9f85-483d-9096-fb35368d1e08`: Tokens in / out / cached / reasoning: 25635 / 6071 / unknown / unknown; cost (USD): unknown; judge share: unknown tokens, unknown cost.

**openrouter:anthropic/claude-haiku-5.5 · triage@3+6de1a1 usage** (series total of completed runs): Tokens in / out / cached / reasoning: 54438 / 14237 / unknown / unknown; cost (USD): unknown; judge share: unknown tokens, unknown cost.

**openrouter:anthropic/claude-haiku-5.5 · triage@3+6de1a1 metric means**: none.

- Run `b108cdab-a644-4e7b-a8a6-a7428b36490d`: Tokens in / out / cached / reasoning: 27219 / 7350 / unknown / unknown; cost (USD): unknown; judge share: unknown tokens, unknown cost.
- Run `581f294d-9557-4ab6-a412-250db41fab6d`: Tokens in / out / cached / reasoning: 27219 / 6887 / unknown / unknown; cost (USD): unknown; judge share: unknown tokens, unknown cost.

**openrouter:deepseek/deepseek-v4.1-flash · triage@1+b590cb usage** (series total of completed runs): Tokens in / out / cached / reasoning: 18364 / 23641 / unknown / unknown; cost (USD): unknown; judge share: unknown tokens, unknown cost.

**openrouter:deepseek/deepseek-v4.1-flash · triage@1+b590cb metric means**: none.

- Run `e00d49cb-a385-4d81-b929-51c9ceb67f69`: Tokens in / out / cached / reasoning: 9184 / 11375 / unknown / unknown; cost (USD): unknown; judge share: unknown tokens, unknown cost.
- Run `533881ac-803e-41c8-8075-e4569cc2258a`: Tokens in / out / cached / reasoning: 9180 / 12266 / unknown / unknown; cost (USD): unknown; judge share: unknown tokens, unknown cost.

**openrouter:deepseek/deepseek-v4.1-flash · triage@2+1721e6 usage** (series total of completed runs): Tokens in / out / cached / reasoning: 17922 / 22438 / unknown / unknown; cost (USD): unknown; judge share: unknown tokens, unknown cost.

**openrouter:deepseek/deepseek-v4.1-flash · triage@2+1721e6 metric means**: none.

- Run `6686e7b7-8372-4b3b-b42f-29db62cd13a9`: Tokens in / out / cached / reasoning: 8961 / 11164 / unknown / unknown; cost (USD): unknown; judge share: unknown tokens, unknown cost.
- Run `0cc6b085-9194-4d9f-893d-aae81e227695`: Tokens in / out / cached / reasoning: 8961 / 11274 / unknown / unknown; cost (USD): unknown; judge share: unknown tokens, unknown cost.

**openrouter:deepseek/deepseek-v4.1-flash · triage@3+6de1a1 usage** (series total of completed runs): Tokens in / out / cached / reasoning: 19854 / 25991 / unknown / unknown; cost (USD): unknown; judge share: unknown tokens, unknown cost.

**openrouter:deepseek/deepseek-v4.1-flash · triage@3+6de1a1 metric means**: none.

- Run `17fa6703-f6c5-486c-8355-b41482a566d3`: Tokens in / out / cached / reasoning: 9792 / 14538 / unknown / unknown; cost (USD): unknown; judge share: unknown tokens, unknown cost.
- Run `49b37ff7-f799-4c85-9e3d-f2aeccc2f4b3`: Tokens in / out / cached / reasoning: 10062 / 11453 / unknown / unknown; cost (USD): unknown; judge share: unknown tokens, unknown cost.

**openrouter:z-ai/glm-5.3-flash · triage@1+b590cb usage** (series total of completed runs): Tokens in / out / cached / reasoning: 14082 / 18683 / unknown / unknown; cost (USD): unknown; judge share: unknown tokens, unknown cost.

**openrouter:z-ai/glm-5.3-flash · triage@1+b590cb metric means**: none.

- Run `19c1db5c-c3a9-4dd7-a0bc-54a027ee2ef9`: Tokens in / out / cached / reasoning: 7053 / 9394 / unknown / unknown; cost (USD): unknown; judge share: unknown tokens, unknown cost.
- Run `04afa8f6-4ef2-46fc-85bd-aef41ae5358c`: Tokens in / out / cached / reasoning: 7029 / 9289 / unknown / unknown; cost (USD): unknown; judge share: unknown tokens, unknown cost.

**openrouter:z-ai/glm-5.3-flash · triage@2+1721e6 usage** (series total of completed runs): Tokens in / out / cached / reasoning: 16524 / 26971 / unknown / unknown; cost (USD): unknown; judge share: unknown tokens, unknown cost.

**openrouter:z-ai/glm-5.3-flash · triage@2+1721e6 metric means**: none.

- Run `95e215e0-380f-4982-9c55-4475c1229d2b`: Tokens in / out / cached / reasoning: 8253 / 13253 / unknown / unknown; cost (USD): unknown; judge share: unknown tokens, unknown cost.
- Run `36fd9f0d-411c-4a0d-848d-7f5d4a5afd43`: Tokens in / out / cached / reasoning: 8271 / 13718 / unknown / unknown; cost (USD): unknown; judge share: unknown tokens, unknown cost.

**openrouter:z-ai/glm-5.3-flash · triage@3+6de1a1 usage** (series total of completed runs): Tokens in / out / cached / reasoning: 18390 / 25833 / unknown / unknown; cost (USD): unknown; judge share: unknown tokens, unknown cost.

**openrouter:z-ai/glm-5.3-flash · triage@3+6de1a1 metric means**: none.

- Run `f1daf85e-fe94-45c1-bb51-bbbc600943ff`: Tokens in / out / cached / reasoning: 9189 / 13074 / unknown / unknown; cost (USD): unknown; judge share: unknown tokens, unknown cost.
- Run `029fb86b-4958-4fc2-b187-c6406017f867`: Tokens in / out / cached / reasoning: 9201 / 12759 / unknown / unknown; cost (USD): unknown; judge share: unknown tokens, unknown cost.

No flips since the previous completed run of each series.

<!-- report:end -->

<!-- report:start compare-models -->

<!-- Written by pnpm docs:reports from examples/compare-models/history/compare-classify. Do not edit it: change the history. -->

The output of `trialkit report examples/compare-models/history/compare-classify --by model --format markdown`:

#### trialkit report

1 eval, 4 runs, from 2026-11-02 03:28 to 2026-11-02 03:29 UTC. Series by model.

##### compare-classify

| Series                     | prompt | Runs | Case pass rate (95% CI) | Trial pass rate (95% CI) | Trend | Error trials | Latest run (UTC) |
| :------------------------- | :----- | ---: | ----------------------: | -----------------------: | :---- | -----------: | :--------------- |
| inclusionai/ling-3.0-flash | -      |    2 |    100.0% (75.8–100.0%) |       97.2% (85.8–99.5%) | `██`  |            0 | 2026-11-02 03:29 |
| z-ai/glm-5.3-flash         | -      |    2 |      91.7% (64.6–98.5%) |       94.4% (81.9–98.5%) | `▇█`  |            0 | 2026-11-02 03:29 |

_Trend: the trial pass rate of each completed run in the window, oldest first, on a fixed scale from ▁ 0% to █ 100%, so rows compare._

**inclusionai/ling-3.0-flash usage** (series total of completed runs): Tokens in / out / cached / reasoning: 54563 / 8185 / unknown / unknown; cost (USD): unknown; judge share: unknown tokens, unknown cost.

**inclusionai/ling-3.0-flash metric means**: none.

- Run `77e054ea-7575-447e-a628-f477c92e722b`: Tokens in / out / cached / reasoning: 27289 / 3931 / unknown / unknown; cost (USD): unknown; judge share: unknown tokens, unknown cost.
- Run `228174ab-dead-47ac-9b6a-153dab3347f0`: Tokens in / out / cached / reasoning: 27274 / 4254 / unknown / unknown; cost (USD): unknown; judge share: unknown tokens, unknown cost.

**z-ai/glm-5.3-flash usage** (series total of completed runs): Tokens in / out / cached / reasoning: 54673 / 8415 / unknown / unknown; cost (USD): unknown; judge share: unknown tokens, unknown cost.

**z-ai/glm-5.3-flash metric means**: none.

- Run `1fc4b72c-67ce-484a-a7b4-31271775362c`: Tokens in / out / cached / reasoning: 27341 / 4226 / unknown / unknown; cost (USD): unknown; judge share: unknown tokens, unknown cost.
- Run `22dda106-96fa-4aae-a9d9-7a511a9088a0`: Tokens in / out / cached / reasoning: 27332 / 4189 / unknown / unknown; cost (USD): unknown; judge share: unknown tokens, unknown cost.

No flips since the previous completed run of each series.

<!-- report:end -->

<!-- report:start compare-models-routing -->

<!-- Written by pnpm docs:reports from examples/compare-models/history/routing. Do not edit it: change the history. -->

The output of `trialkit report examples/compare-models/history/routing --by model --format markdown`:

#### trialkit report

1 eval, 4 runs, from 2026-11-02 04:40 to 2026-11-02 04:42 UTC. Series by model.

##### routing

| Series              | prompt | Runs | Case pass rate (95% CI) | Trial pass rate (95% CI) | Trend | Error trials | Latest run (UTC) |
| :------------------ | :----- | ---: | ----------------------: | -----------------------: | :---- | -----------: | :--------------- |
| typesafe/jev-router | -      |    2 |      90.0% (59.6–98.2%) |       90.0% (74.4–96.5%) | `▇▇`  |            0 | 2026-11-02 04:42 |
| z-ai/glm-5.3-flash  | -      |    2 |    100.0% (72.2–100.0%) |       93.3% (78.7–98.2%) | `██`  |            0 | 2026-11-02 04:42 |

_Trend: the trial pass rate of each completed run in the window, oldest first, on a fixed scale from ▁ 0% to █ 100%, so rows compare._

**typesafe/jev-router usage** (series total of completed runs): Tokens in / out / cached / reasoning: unknown / unknown / unknown / unknown; cost (USD): unknown; judge share: unknown tokens, unknown cost.

**typesafe/jev-router metric means**: costUsd: 0.0009284423333.

- Run `c1fd9ee0-26e5-47b9-b0b7-a3d482c454bb`: Tokens in / out / cached / reasoning: unknown / unknown / unknown / unknown; cost (USD): unknown; judge share: unknown tokens, unknown cost.
- Run `e6510e32-6e14-4556-9b3f-a090e42a655e`: Tokens in / out / cached / reasoning: unknown / unknown / unknown / unknown; cost (USD): unknown; judge share: unknown tokens, unknown cost.

**z-ai/glm-5.3-flash usage** (series total of completed runs): Tokens in / out / cached / reasoning: unknown / unknown / unknown / unknown; cost (USD): unknown; judge share: unknown tokens, unknown cost.

**z-ai/glm-5.3-flash metric means**: costUsd: 0.00007655463333.

- Run `172b1821-1e76-43a0-81fe-90be27286b01`: Tokens in / out / cached / reasoning: unknown / unknown / unknown / unknown; cost (USD): unknown; judge share: unknown tokens, unknown cost.
- Run `a1d65af4-5763-40ca-a1ce-322e7462cee2`: Tokens in / out / cached / reasoning: unknown / unknown / unknown / unknown; cost (USD): unknown; judge share: unknown tokens, unknown cost.

No flips since the previous completed run of each series.

<!-- report:end -->

<!-- report:start config-from-db -->

<!-- Written by pnpm docs:reports from examples/config-from-db/history. Do not edit it: change the history. -->

The output of `trialkit report examples/config-from-db/history --by config,configName --format markdown`:

#### trialkit report

1 eval, 4 runs, from 2026-11-02 05:03 to 2026-11-02 05:03 UTC. Series by config · configName.

##### ticket-category

| Series                            | prompt | Runs | Case pass rate (95% CI) | Trial pass rate (95% CI) | Trend | Error trials | Latest run (UTC) |
| :-------------------------------- | :----- | ---: | ----------------------: | -----------------------: | :---- | -----------: | :--------------- |
| sha256:3224dc6fbb33… · candidate  | -      |    2 |      71.4% (35.9–91.8%) |       71.4% (50.0–86.2%) | `▆▆`  |            0 | 2026-11-02 05:03 |
| sha256:e45aace9b6d9… · production | -      |    2 |    100.0% (64.6–100.0%) |       95.2% (77.3–99.2%) | `██`  |            0 | 2026-11-02 05:03 |

_Trend: the trial pass rate of each completed run in the window, oldest first, on a fixed scale from ▁ 0% to █ 100%, so rows compare._

**sha256:3224dc6fbb33… · candidate usage** (series total of completed runs): Tokens in / out / cached / reasoning: unknown / unknown / unknown / unknown; cost (USD): unknown; judge share: unknown tokens, unknown cost.

**sha256:3224dc6fbb33… · candidate metric means**: none.

- Run `81fb8293-356d-4f61-bf80-af3a09fb5632`: Tokens in / out / cached / reasoning: unknown / unknown / unknown / unknown; cost (USD): unknown; judge share: unknown tokens, unknown cost.
- Run `f6552169-59ac-4fa4-ba1b-5d2e6f4b6c04`: Tokens in / out / cached / reasoning: unknown / unknown / unknown / unknown; cost (USD): unknown; judge share: unknown tokens, unknown cost.

**sha256:e45aace9b6d9… · production usage** (series total of completed runs): Tokens in / out / cached / reasoning: unknown / unknown / unknown / unknown; cost (USD): unknown; judge share: unknown tokens, unknown cost.

**sha256:e45aace9b6d9… · production metric means**: none.

- Run `05b9d3af-aafc-4e90-86c3-c6db4465a9ea`: Tokens in / out / cached / reasoning: unknown / unknown / unknown / unknown; cost (USD): unknown; judge share: unknown tokens, unknown cost.
- Run `e81bb33f-e10b-45ed-b49e-3da2bb2d39c5`: Tokens in / out / cached / reasoning: unknown / unknown / unknown / unknown; cost (USD): unknown; judge share: unknown tokens, unknown cost.

No flips since the previous completed run of each series.

<!-- report:end -->

## Python

The same approach works in Python with [`trialkit-core`](../python/core/README.md) and [`pytest-trialkit`](../python/pytest/README.md). `describe_eval(...)` marks a module or a class. Each test function in it is one case, and its body runs as the trials of the case. The fixture `run` calls the task, and the fixture `score` runs a scorer. `@pytest.mark.parametrize` is the table form, and an `EvalCase` parameter gives its marks to its case:

```python
# test_triage.py
import pytest
from trialkit.core import EvalCase
from trialkit.pytest import describe_eval

from app.triage import triage_ticket  # your app's own function: (ticket) -> a dict

TICKETS = [
    EvalCase(
        id="double-charge", input="I was charged twice.", expected="billing", tags=["regression"]
    ),
    EvalCase(id="outage", input="Nothing loads since this morning.", expected="bug"),
]

pytestmark = describe_eval(
    "support-triage",
    task=triage_ticket,
    trials=3,
    verdict="majority",
)


@pytest.mark.parametrize("ticket", TICKETS, ids=lambda ticket: ticket.id)
def test_ticket(run, ticket):
    assert run(ticket.input)["category"] == ticket.expected
```

- `pytest -v` shows the trial counts of each case that passed: `test_triage.py::test_ticket[double-charge] PASSED (2/2 trials passed)`.
- `eval_suite(definition)` is the definition form, for an `EvalDefinition` that a script shares.
- A Python run writes the same JSON Lines events as a TypeScript run, so `trialkit report` and `trialkit compare` read both, and a history can mix runs from both. It writes them to `eval-results/` unless you give `reporters`. Both languages write a number as JavaScript does, give one dataset one hash, and read a folder of runs in the same files and the same order.
- `skip` and `xfail` of an `EvalCase` are a reason (a non-empty string) or `None`. A `False` or an empty string raises a `TypeError` when the run starts, so a row of data with `"xfail": false` cannot hide a failure. In pytest, `eval_case(skip=..., xfail=...)` follows the same rule, and a bad value fails the collection of that test. The closest mark wins: a class with its own `describe_eval` beats the one that it inherits, and the closest `eval_case` replaces the ones farther away.
- Python has deterministic scorers in [`trialkit-scorers`](../python/scorers/README.md), and judges, calibration and an OpenAI-compatible model client in [`trialkit-judge`](../python/judge/README.md). You can also write a scorer with `@scorer`. The [pytest adapter README](../python/pytest/README.md) has the runner options and their defaults.
- A coroutine task that ignores cancellation gets one loop turn, then core cancels it again and closes it so it cannot keep a Python session open. Do not call a blocking SDK or `time.sleep` directly in an `async def` task. If it returns after `trial_timeout_ms`, Python reports that it blocked the event loop; a call that never returns cannot be interrupted. Use a plain `def` task for an unbounded synchronous call. `asyncio.to_thread` keeps the loop free, but its default-executor work can delay session shutdown.
- With pytest-xdist, require `--dist loadfile` (`--dist loadscope` for a class eval) so one eval stays in one worker. If default distribution already split an eval, the partial-run rule of `trialkit compare` catches the partial runs.

An offline judge test can use a fake model reply:

```python
from trialkit.judge import ModelReply, from_function, rubric_judge
from trialkit.pytest import describe_eval

model = from_function(
    "fake:judge",
    lambda request: ModelReply(text='{"reason":"It gives the limit.","pass":true}', model="fake"),
)
judge = rubric_judge(model=model, rubric="The answer gives the 30 day refund limit.")
pytestmark = describe_eval("refund", task=lambda question: "Refunds are available for 30 days.")


def test_refund(run, score):
    score(judge, run("Can I get a refund?"))
```

This example makes no network call. Check a judge against a real model by hand, and calibrate it against human labels before relying on it.


## Anti-patterns

| Anti-pattern                                                               | Do this instead                                                                                                                                                                                |
| -------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| One trial per case as a gate for a nondeterministic task                   | A trial policy with several trials, and a set check with a threshold from a baseline                                                                                                           |
| An infrastructure error (a judge 5xx, a timeout) counted as a failure      | Let the SDK error through when it has a listed name, status, code or linked error. The trial ends in `error` and pass rates leave it out. For an error of your own, use `infrastructureError`. |
| A plain `throw new Error('HTTP 502')` for an outage                        | It has no signal, so it is a `fail`. Throw `infrastructureError(message, { cause })`                                                                                                           |
| A judge response cache during a measurement                                | No cache: each trial calls the model, so trials also measure the variance                                                                                                                      |
| Assertions on the exact model text                                         | A scorer for the part that matters (a class, a number, a required phrase), or a judge                                                                                                          |
| A threshold taken from one small run                                       | The low bound of the interval of a baseline (`wilson`)                                                                                                                                         |
| Set checks or reporting in `afterAll` hooks                                | Set checks (`checks`) and reporters: a reporter reads events and does not copy to tests                                                                                                        |
| Test-only routes, or debug fields in production responses, to reach a step | Import the step in a component eval                                                                                                                                                            |
| A comparison of runs whose judge prompt, judge model or dataset changed    | Compare only runs with the same dataset hash, policy, scorer versions and judge; `trialkit compare` warns when they differ                                                                     |
| A judge that nobody calibrated                                             | `calibrate` on human labels; keep a held-out set                                                                                                                                               |
| A real model call in required CI                                           | A fake `fetch` for unit tests; recorded replies for the whole eval                                                                                                                             |
| A failing recording "fixed" by marking cases `xfail`                       | Fix the cause (the prompt), record again, and say so in the change                                                                                                                             |
| A judge for a class, a field or a number                                   | `exact`, `numeric`, `schema` or `setMatch`                                                                                                                                                     |
