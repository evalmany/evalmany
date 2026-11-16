# Guide: unit tests, component evals and black-box evals

trialkit adds what a test runner lacks for LLM code: repeated trials with a verdict rule, an `error` outcome for outages, scorers, judges and JSON Lines results. It runs in Vitest, Jest, `node:test` or pytest, with your own model client and no platform. Versions and install commands: [Requirements](../README.md#requirements-and-install).

```sh
npm install --save-dev @trialkit/core @trialkit/vitest vitest   # TypeScript
pip install pytest-trialkit                                      # Python
```

Start with one production call and one fact:

```ts
import { describeEval } from '@trialkit/vitest';
import { expect } from 'vitest';
import { classify } from './classify.ts';

describeEval(
  'classify',
  {
    task: (text: string, { signal }) => classify(text, { signal }),
    trials: 3,
    verdict: 'majority',
  },
  (it) => {
    it('refund', async ({ run }) => {
      expect(await run('How do I get a refund?')).toBe('billing');
    });
  },
);
```

The same eval in pytest:

```python
from classify import classify
from trialkit.pytest import RunFixture, describe_eval

pytestmark = describe_eval("classify", task=classify, trials=3, verdict="majority")


def test_refund(run: RunFixture) -> None:
    assert run("How do I get a refund?") == "billing"
```

- Use deterministic scorers first. Add a calibrated judge only for a rule that code cannot decide.
- Record real replies once; replay them in required CI.

[`examples/minimal`](../examples/minimal) is a complete small eval. [`examples/support-triage`](../examples/support-triage) has all three levels. [migrating.md](migrating.md) covers a move from another tool, and [design.md](design.md) says why trialkit works this way.

Pick a section:

- Choose a test: [the levels](#the-levels), [Level 1](#level-1-a-unit-test), [Level 2](#level-2-a-component-eval), [Level 3](#level-3-a-black-box-eval).
- Load cases: [from a file](#cases-from-a-file), [from a database or API](#cases-from-a-database-or-api), [drafted by a model](#draft-cases-with-a-model).
- Score output: [scorers](#scorers-deterministic-first), [judges](#judges-for-free-text-with-a-calibration), [agent sessions](#agent-sessions).
- Handle noise and outages: [errors](#errors-and-failures), [trial policies](#trial-policies), [time limits](#time-limits), [set checks](#set-checks-and-thresholds).
- Run in CI: [CI layout](#ci-layout), [record and replay](#record-and-replay-model-replies), [history and reports](#history-and-reports).
- Use pytest: [Python](#python).

## The levels

Use this table when you need to choose the smallest test that can answer the question.

|          | Unit test                    | Component eval                        | Black-box eval                    |
| -------- | ---------------------------- | ------------------------------------- | --------------------------------- |
| Calls    | Code around a model call     | One production step                   | Product's public interface        |
| Model    | Fake                         | Real                                  | Real                              |
| Other IO | Fake                         | Fake or absent                        | Test environment                  |
| Answers  | Does code handle this reply? | Does this step work for these inputs? | Does the product work end to end? |
| Runs     | Every PR                     | Changed import graph and on demand    | Schedule and on demand            |
| Cost     | None                         | One step's calls                      | Full pipeline                     |

Required CI uses fakes and recordings, never a paid model call.

## Choose the level

Use this path when a black-box failure needs a durable fix.

| Failure                     | Next test                                   |
| --------------------------- | ------------------------------------------- |
| A public request fails      | Find the failing step in its trace.         |
| One step is wrong           | Add the case to that step's component eval. |
| Code around a call is wrong | Add a unit test with a fake reply.          |

Keep the component case after the fix. It protects the regression in PR CI.

## Level 1: a unit test

Use a unit test when code around a model call (parsing, retries, fallbacks, caching, error handling) must handle known replies without a network call.

```ts
import { expect, test } from 'vitest';
import { triageTicket } from '../src/triage.ts';
import { fakeOpenAI } from './fake-openai.ts';

test('reads a strict reply', async () => {
  const client = fakeOpenAI(() => ({
    content: '{"category":"billing","priority":2,"summary":"Double charge"}',
  }));
  const result = await triageTicket('charged twice', { client, model: 'm' });
  expect(result.triage.category).toBe('billing');
});
```

- Give the app's real SDK client a fake `fetch`. Test the request, returned value and thrown error; do not assert on live model text.
- Block the network so an accidental call fails at once. Keep a strict parser in production and test its bad replies.

[`examples/support-triage/test`](../examples/support-triage/test) has the fake client and network guard.

## Level 2: a component eval

Use a component eval when a prompt or model change affects one production step.

```ts
import { exact } from '@trialkit/scorers';
import { describeEval } from '@trialkit/vitest';
import { triageTicket } from '../src/triage.ts';

const category = exact({
  name: 'category',
  output: (value: { category: string }) => value.category,
});

describeEval(
  'support-triage',
  {
    task: async (ticket: string, ctx) => {
      const { triage, usage } = await triageTicket(ticket, {
        client,
        model: 'gpt-5-mini',
        signal: ctx.signal,
      });
      ctx.addUsage(usage);
      return triage;
    },
    trials: 3,
    verdict: 'majority',
  },
  (it) => {
    it.for([{ id: 'double-charge', input: 'I was charged twice.', expected: 'billing' }])(
      '$id',
      async ({ input, expected }, { run, score }) => {
        await score(category, await run(input), expected);
      },
    );
  },
);
```

- Call the production function. Pass `ctx.signal` to its model call and send its usage to `ctx.addUsage`, so cancellation, token budgets and reports work.
- `run(input)` calls `task` for a trial. `score(scorer, output, expected?)` records a score. TypeScript infers both from `task` and the scorer: write no generic argument.
- `it(name, marks, body)` declares one case, with the marks `tags`, `metadata`, `skip` and `xfail`. `it.for(rows)` declares a table. Keep held-out and prompt-quoted cases distinct in metadata.
- A failed `expect` or score fails a trial. A body can catch a task error when refusal itself is the assertion.

This is the test form: the cases belong in the runner test file. Options and defaults: the [Vitest adapter](../packages/vitest/README.md) and the [core reference](../packages/core/README.md). Jest and `node:test` have the same API.

### The definition form: when a script shares the eval

Use a definition when a test, a script or calibration must share the same dataset and scoring rules.

```ts
import { evalSuite } from '@trialkit/vitest';
import { evaluation } from './evaluation.ts';

evalSuite(evaluation, { concurrency: 4, trialTimeoutMs: 60_000 });
```

- `defineEval` is data and functions; importing it runs nothing. `evalSuite` makes one test per case and a final `set checks` test.
- `runEval` runs the same definition outside a test runner. It has no default file reporter, so give a script one, such as `jsonlFile({ dir: 'eval-results' })`.
- A runner name filter leaves a covered set check `skip` with `partial: <k> of <n> cases ran`. A test-form eval must stay in order: do not use `test.concurrent` or `it.concurrent`.

### Cases from a file

Use a reviewed file when a test and a script share cases.

```ts
import { readCases } from '@trialkit/core/node';

const dataset = { id: 'support-tickets-v1', cases: await readCases('tickets.jsonl') };
```

JSON Lines rows have `id` and `input`, with optional `expected`, `tags`, `metadata`, `skip` and `xfail`; values can be objects. CSV uses `id,input,expected,tags`. The reader returns `unknown` values and names a bad row by path and physical line. See the [core reader](../packages/core/README.md#cases-from-a-file).

For long or multi-line inputs, keep cases in YAML or TOML with [`@trialkit/cases`](../packages/cases/README.md) (Python: [`trialkit-cases`](../python/cases/README.md)). The file has one `cases` list with the same fields. The readers are synchronous, so a test file can declare cases without top-level `await`:

```yaml
# yaml-language-server: $schema=https://raw.githubusercontent.com/lzehrung/trialkit/main/spec/schemas/cases.schema.json
cases:
  - id: double-charge
    tags: [regression]
    input: |
      Hi, I was charged twice for my March invoice.
      The second charge appeared on the 14th.
    expected: billing
```

```ts
import { readYamlCases } from '@trialkit/cases/yaml';
import { describeEval } from '@trialkit/vitest';
import { expect } from 'vitest';

describeEval('triage', { task, trials: 3, verdict: 'majority' }, (it) => {
  it.for(readYamlCases('evals/tickets.yaml'))('$id', async ({ input, expected }, { run }) => {
    expect((await run(input)).category).toBe(expected);
  });
});
```

### Cases from a database or API

Use `casesFromRows` when the cases are in a database or behind an API. It checks each row with the rules of the file readers and returns cases. It reads no file.

```ts
import { casesFromRows } from '@trialkit/core';
import { describeEval } from '@trialkit/vitest';
import { expect } from 'vitest';

const cases = casesFromRows(await db.query('select id, input, expected from eval_cases'), {
  source: 'tickets table',
});

describeEval('triage', { task, trials: 3, verdict: 'majority' }, (it) => {
  it.for(cases)('$id', async ({ input, expected }, { run }) => {
    expect((await run(input)).category).toBe(expected);
  });
});
```

- `source` names the origin in messages: a table, `tickets-api` or a file path. A bad row gives `tickets table: row 3: <reason>`. If the origin has line numbers, pass `lines` (one for each row) to get `source:line` instead.
- Query before `describeEval`: Vitest, `node:test` and Jest in ESM mode (`node --experimental-vm-modules`) accept top-level `await`.
- Jest in CommonJS mode has no top-level `await`, and pytest builds its test list before any fixture runs. For these two, snapshot the rows to a file in a step before the tests start (a Jest `globalSetup` module, or a script that runs before pytest). Then read that file with a synchronous reader: `readYamlCases` or `readTomlCases` in TypeScript, `read_cases` in Python.
- Select the case fields in the query. A column that is not a case field is an error.

See the [core reference](../packages/core/README.md#cases-from-rows) and the [Python reference](../python/core/README.md#cases-from-rows). The alpha [studio](../packages/studio/README.md) can edit these cases on a page and run them.

### Draft cases with a model

Use `generateCases` when you have a few real cases and want more to review. It asks a model once and gives rows that `writeCases` saves as a draft. A person edits the draft and copies the approved cases into the dataset: the references that a model writes are not ground truth.

```ts
import { writeCases } from '@trialkit/cases/write';
import { readCases } from '@trialkit/core/node';
import { generateCases } from '@trialkit/judge/generate';
import { openaiModel } from '@trialkit/judge/openai';

const model = openaiModel({ client, model: 'gpt-5-mini' });
const result = await generateCases({
  model,
  source: { cases: await readCases('seeds.jsonl') },
  count: 12,
  seed: 7,
});
await writeCases('draft.yaml', result.rows);
```

- The source is seed cases, `{ documents: [{ id, text }] }` that you loaded, or `{ description }`. Pass the dataset that the draft will join as `existing`, so that the model does not repeat it. Keep the generation metadata of each row after the review: it records the origin.
- There is no command: run this in a script of your app, with your own credentials. [`examples/generate-cases`](../examples/generate-cases) runs offline with a fake model.

The [TypeScript](../packages/judge/README.md#generate-cases) and [Python](../python/judge/README.md#generate-cases) references have the options, limits and errors.

## Agent sessions

Use spans when an agent's calls, tools or intermediate messages are part of the behavior to assess.

```ts
import type { TrialContext } from '@trialkit/core';

async function answer(question: string, ctx: TrialContext) {
  ctx.log('Looking up an order', { source: 'orders' });
  const result = await executeTool('lookup_order', { question }, { signal: ctx.signal });
  ctx.span({
    name: 'execute_tool lookup_order',
    spanId: 'tool-0',
    attributes: { 'gen_ai.operation.name': 'execute_tool', 'gen_ai.tool.name': 'lookup_order' },
    status: 'ok',
  });
  return result;
}
```

- Record each parent before its children. `ctx.spans` starts empty for a trial and is read-only; call `ctx.addUsage` because span attributes do not count tokens.
- Capture tool arguments, results and messages only when they are safe to send or store. Redact before a trajectory judge sees them.
- Logs are opt-in trial attachments (Python: `ctx.log("Looking up an order", data={"source": "orders"})`). They have a sequence and a monotonic offset, not a span parent. Redact before capture: a collapsed report value is not redaction.
- View the trace tree and the log list with `trialkit report eval-results` (HTML, or `--format markdown` for bounded text). A failed or errored case also shows bounded logs in the runner output.

The [core reference](../packages/core/README.md#agent-spans) defines span fields, `toolCalls`, `modelCalls`, AI SDK capture and OpenTelemetry import.

### Score the session

Use `toolCalls` for required calls and order, `toolPolicy` for forbidden tools, a limit or repeated calls, and `trajectoryJudge` for a semantic process rule.

```ts
import { toolPolicy } from '@trialkit/scorers';

export const policy = toolPolicy({
  forbidden: ['delete_order'],
  maxCalls: 5,
  allowRepeated: false,
});
```

Use it as any scorer: `await score(policy, await run('Where is order 42?'))`. A missing span list is missing evidence, not a passing policy; a recorded model-only session has zero tool calls. Compare `toolCalls(ctx.spans)` and `modelCalls(ctx.spans)` by their `index` values only after confirming both calls exist. Order proves recording order, not semantic use. See the [scorers](../packages/scorers/README.md) and [judge](../packages/judge/README.md) references.

### Import existing OpenTelemetry spans

Use the converter when your app already collects finished SDK spans locally.

```ts
import type { TrialContext } from '@trialkit/core';
import { type ReadableSpan, spansOf } from '@trialkit/core/otel';

export function record(finishedSpans: readonly ReadableSpan[], ctx: TrialContext) {
  for (const span of spansOf(finishedSpans)) ctx.span(span);
}
```

Pass a local collector to the app's tracing provider; do not register a global provider. The converter orders included parents before children, rejects mixed traces, imports attributes and status only, and omits times unless the supplied origin is this trial's start. See the [core reference](../packages/core/README.md#agent-spans).

## Level 3: a black-box eval

Use a black-box eval when a change crosses steps, or when you need what users see: measure the product through the same interface as a user.

```ts
import { infrastructureError, type TrialContext } from '@trialkit/core';

async function callTriage(url: string, ticket: string, ctx: TrialContext) {
  ctx.attach('request', { method: 'POST', url, body: { ticket } });
  const response = await fetch(url, {
    method: 'POST',
    body: JSON.stringify({ ticket }),
    signal: ctx.signal,
  });
  const text = await response.text();
  ctx.attach('response', { status: response.status, body: text });
  if (!response.ok) throw infrastructureError(`POST ${url}: HTTP ${response.status}`);
  try {
    return JSON.parse(text);
  } catch (cause) {
    throw infrastructureError(`POST ${url}: response is not JSON`, { cause });
  }
}
```

- Select the environment by configuration. Check it once with a time limit; if setup skips cases, use `partialChecks: 'fail'` and expose the setup reason as a test failure.
- Keep shared state unchanged or restore it in cancellation-safe teardown. Score response facts deterministically. Attach requests and responses, and put a request or trace id in `ctx.traceId`.
- Treat a bad status, unreadable body or invalid response shape as infrastructure; a valid response with a wrong field is a failed score. Run a shared-environment eval on demand or on a schedule, not as a PR gate.

[`examples/blackbox`](../examples/blackbox) and the [support-triage black-box eval](../examples/support-triage/evals/triage.blackbox.ts) show health checks, shape validation and replay.

## Scorers: deterministic first

Use a deterministic scorer when code can decide the rule.

| Output                      | Scorer                                            |
| --------------------------- | ------------------------------------------------- |
| Class, id or field          | `exact`                                           |
| Number with tolerance       | `numeric`                                         |
| Date, id or code            | `regex` or `exact`                                |
| Required phrase or citation | `includes`                                        |
| List                        | `setMatch`                                        |
| Agent calls                 | `toolCalls` or `toolPolicy`                       |
| JSON shape                  | `schema` with the app's Standard Schema validator |

```ts
import type { Scorer } from '@trialkit/core';

const maxWords: Scorer<string, { summary: string }> = {
  name: 'summary-words',
  version: '1',
  score: ({ output }) => {
    const count = output.summary.trim().split(/\s+/).length;
    return { value: count <= 12 ? 1 : 0, pass: count <= 12, reason: `${count} words` };
  },
};
```

- A scorer has a unique `name`, `version` and `score`. Change the version when its logic changes, so comparison does not mix measurements.
- In a test form, use `await score(scorer, output, expected?)`. The optional `toPass` matcher needs `await` too: never discard its promise.

The [scorers reference](../packages/scorers/README.md) lists every scorer, option and default. For a whole-string pattern, an exact match without surrounding whitespace, or a JSON check, see the recipes for [TypeScript](../packages/scorers/README.md#whole-string-and-json-checks) and [Python](../python/scorers/README.md#whole-string-and-json-checks).

## Judges for free text, with a calibration

Use a judge only when deterministic checks cannot decide whether output meets a free-text rule.

```ts
import { rubricJudge } from '@trialkit/judge';

export const summary = rubricJudge({
  name: 'summary',
  model,
  rubric: 'The summary is faithful to the ticket and invents no fact.',
  output: (triage: { summary: string }) => triage.summary,
});
```

- Use it as any scorer: `await score(summary, triage)` in a test, or in the `scorers` of a definition. A judge sees the case input and picked output. It sees expected only when it is a string or the `expected` picker returns a string.
- Strict reply parsing, a failed model call and an unreadable reply are `error`; `errorRetries` retries them. There is no task or judge response cache. No `temperature` is sent unless you set it.
- Templates, rendered-prompt hashes and judge models are recorded. Do not edit a released template; use another model family than the model under test when possible.

The [judge reference](../packages/judge/README.md) documents rubric, classifier and trajectory judges, model clients, templates and defaults.

### Calibrate before you trust a judge

Use calibration before a judge affects an engineering decision.

```ts
import { calibrate } from '@trialkit/judge';
import { expect } from 'vitest';
import { summary } from './judges.ts';

const labeledOutputs = [
  {
    evalCase: { id: 'double-charge', input: 'I was charged twice.' },
    output: { summary: 'Charged twice.' },
    label: true,
  },
];

const report = await calibrate(summary, labeledOutputs);
expect(report.errors).toEqual([]);
expect(report.agreementInterval.low).toBeGreaterThanOrEqual(0.7);
```

- Labels are human decisions: boolean for a rubric judge and a string for a classifier. They are not case `expected` values.
- Read agreement with Cohen's kappa. A judge that always passes can agree often and still have kappa 0.
- Read `agreementInterval`, the 95% interval of `agreement`, next to it: 6 of 6 agree gives 0.61 to 1, so a small set cannot show 100%. A gate on its `low` bound fails when few cases ran, and when every case errored.
- `report.judge` holds the `template`, `model`, `promptHash`, `settingsHash` and `promptSource` of the judge that gave the verdicts (`built-in`, or `override` for a `metricJudge` with a `prompt`). Compare it with `data.judge` of the scores of your eval, to check that they came from the calibrated configuration. `calibrate` rejects verdicts that come from more than one judge, also a built-in prompt mixed with an override.
- Label real outputs with the judge hidden, include boundary cases, reserve a holdout set and calibrate again after a rubric, template or judge-model change.

Use recorded judge replies in CI. The [judge reference](../packages/judge/README.md#calibrate) explains calibration reports and classifier labels.

### Optional metric recipes

Choose a built-in metric when code cannot decide entailment, relevance, observed completion or a conversational obligation. A metric fixes the prompt, and you give typed evidence. Keep each scorer separate; these are trialkit definitions, not DeepEval-compatible numbers.

```ts
import { metricJudge } from '@trialkit/judge';
import { faithfulnessV2 } from '@trialkit/judge/metrics';

export const faithful = metricJudge(faithfulnessV2, { model });
```

- Give the evidence as the second argument of `score` (`await score(faithful, { request, answer, sources })`), or build it from the case and the output with `evidence` in a definition. Python: `metric_judge(faithfulness_v2, model=model)`, with `faithfulness_v2` from `trialkit.judge.metrics`.
- The [judge reference](../packages/judge/README.md#metric-judges) lists every metric with its evidence fields and rules. The [template contract](../spec/judge-templates/README.md) defines the prompts.
- Calibrate a metric on your own labeled data before it gates anything. The [person-run example](../examples/metric-recipes/README.md) has the paid calibration commands for both languages; no command runs in CI.

## Errors and failures

Use this rule whenever a task, scorer, set check or test body throws. A `fail` lowers the pass rate. An `error` leaves it out, may use `errorRetries`, and makes a former verdict an error regression in `trialkit compare`.

### The rule

Infrastructure is `error`; every other throw is `fail` with its message as the reason.

| Throw                                                    | Outcome |
| -------------------------------------------------------- | ------- |
| Reply parser `SyntaxError`, assertion or app `TypeError` | `fail`  |
| SDK HTTP 400–599, timeout or network error               | `error` |
| `TypeError: fetch failed` or missing replay (404)        | `error` |
| `infrastructureError('POST /triage: HTTP 502')`          | `error` |

- Core also looks inside wrapped errors. [The spec](../spec/errors.md#error-classification) has the complete rule, in both languages.
- A plain `Error('HTTP 502')` is a `fail`. Mark your own infrastructure failure with `infrastructureError(message, { cause })`, as the [black-box eval](#level-3-a-black-box-eval) does.
- In a component eval, a parser rejects the model's bad answer, so it fails. In a black-box eval, the service's malformed response is infrastructure, so mark it as an error. Trialkit misuse is always an `error`.

## Trial policies

Use a trial policy when output can vary between otherwise identical calls.

```ts
export const measure = {
  trials: 5,
  verdict: { atLeast: 4 },
  earlyStop: false,
  errorRetries: 1,
};
```

- `verdict` is `'all'`, `'majority'` or `{ atLeast: n }`, counted over `trials`. `earlyStop` stops when the remaining trials cannot change the verdict. `errorRetries` adds trials for infrastructure errors only; errors never count toward `trials`.
- Put these fields at the top level of `defineEval` or `describeEval`: there is no `policy` key. The [core reference](../packages/core/README.md#trialpolicy) has the defaults and the validation rules.
- `ctx.skip(reason)` is not a trial. Before a verdict it skips the case; after a verdict it keeps that verdict. Its tokens still count toward a token budget.
- Give a case that needs another bar its own eval with a distinct name, not a per-case policy: `describeEval('support-triage-strict', { task, trials: 20, verdict: { atLeast: 16 } }, declare)`. Each eval is its own run and report series. To compare runs, use the same `trials` and `earlyStop: false`.

### What a majority verdict tells you

Use majority for a smoke signal, not as a rate measurement.

| True pass rate | Majority of 3 | Majority of 5 |
| -------------- | ------------- | ------------- |
| 50%            | 50%           | 50%           |
| 60%            | 65%           | 68%           |
| 70%            | 78%           | 84%           |
| 80%            | 90%           | 94%           |
| 90%            | 97%           | 99%           |

At a true 70% pass rate, majority-of-three passes 78% of runs. Compare fixed trial pass rates with intervals; one trial is not a gate for a nondeterministic task.

## Time limits

Use these options when a model call is slow or can hang. You do not need to change the runner's config.

```ts
import { describeEval } from '@trialkit/vitest';

describeEval('triage', { task, trials: 5, trialTimeoutMs: 30_000, runTimeoutMs: 600_000 }, (it) => {
  it('refund', async ({ run }) => {
    await run('How do I get a refund?');
  });
});
```

- The adapter turns off the runner's own timeout for the eval's tests and closing hook only; other tests keep theirs. A `timeout` mark that you put on a pytest eval stays in force. Each adapter README gives its mechanism.
- `trialTimeoutMs` limits each trial; a trial that runs over ends in `error`, not `fail`. `runTimeoutMs` limits the whole eval. `errorRetries` and `maxErrors` limit retries and outage loops. Python uses `trial_timeout_ms` and `run_timeout_ms`. The defaults are in the [run options](../packages/core/README.md#running-and-options).
- `node --test` has its own `--test-timeout` for each whole file, and the adapter cannot change it. Leave the flag out, or run eval files in their own command ([node:test adapter](../packages/node-test/README.md)).

## Set checks and thresholds

Use a set check when a requirement applies to a slice or to the whole eval.

```ts
import { rate, tag, wilson } from '@trialkit/core';

const baseline = wilson(222, 240);
export const checks = [
  rate({ name: 'no regressions', where: tag('regression') }).atLeast(1),
  rate({ name: 'overall', over: 'trials' }).atLeast(Math.floor(baseline.low * 100) / 100),
];
```

- Set a threshold from the low bound of a baseline, not one observed rate.
- `over: 'cases'` is the default; `over: 'trials'` needs fixed trials (`earlyStop: false`).
- A check over unrun cases is `skip`, not pass. A check with no covered case is `error`, and a covered error case makes the check `error`.

Give `checks` to `describeEval` or the definition. The [core reference](../packages/core/README.md#set-checks) has predicates and result rules.

## CI layout

Use separate jobs when cost or environment changes.

| Job                                | When                             | Model call | Gate           |
| ---------------------------------- | -------------------------------- | ---------- | -------------- |
| Unit tests                         | Every PR                         | No         | Yes            |
| Replayed component evals           | Every PR or changed import graph | No         | Yes            |
| Live component evals               | On demand                        | Yes        | Start optional |
| Shared-environment black-box evals | Schedule and on demand           | Yes        | No             |

```ts
import { evalSuite } from '@trialkit/vitest';
import { evaluation } from './evaluation.ts';

evalSuite(evaluation, {
  tokenBudget: 400_000,
  trialTimeoutMs: 60_000,
  runTimeoutMs: 600_000,
  maxErrors: 5,
});
```

- A required job replays recordings with no secret. A person starts paid jobs; grant the key only to their eval step and pin every action by commit SHA.
- `tokenBudget`, `runTimeoutMs` and `maxErrors` stop new work; incomplete cases skip, partial checks follow `partialChecks`, and the closing hook and compare gate fail the incomplete run.
- Report task and judge usage with `ctx.addUsage`. Label replays `model: 'replay:<model>'`. Import code and datasets so that `vitest run --changed` selects the eval; [`examples/support-triage`](../examples/support-triage/README.md) tests its selection.

The [core run options](../packages/core/README.md#running-and-options) and [CONTRIBUTING.md](../CONTRIBUTING.md) cover limits, usage, CI and secrets.

## Record and replay model replies

Use replay when required CI must exercise the real request builder, SDK and parser without a model call.

```ts
import { type Cassette, recordingFetch, replayFetch } from '@trialkit/replay';
import { loadCassette, saveCassette } from '@trialkit/replay/node';

function recorder(): typeof fetch {
  const cassette: Cassette = []; // A fresh recording needs no existing file.
  return recordingFetch(fetch, cassette, {
    save: () => saveCassette('cassettes/triage.json', cassette),
  });
}

function replayer(): typeof fetch {
  return replayFetch(loadCassette('cassettes/triage.json'), {
    hint: 'Record this request again.',
  });
}
```

- Give either wrapper to the app client's `fetch` option. A replay matches the recorded request exactly; headers count only when `matchHeaders` names them, and credentials must be redacted.
- A changed prompt, model, rubric or case gets a replay 404 and therefore a trial `error`. A person records that change. Use `mode: 'auto'` to replay hits and record misses.
- Cassettes hold valid 2xx JSON replies and streams in call order. Replay tests wiring and scoring, not a new model sample; fix a bad recording and record again instead of editing it or hiding it with `xfail`.

Use the same wrapper for task and judge calls. The [replay reference](../packages/replay/README.md) covers cassette matching, redaction, streams and files, and [`examples/replay`](../examples/replay) runs a whole eval offline.

Python has no replay package: record the HTTP replies with VCR.py and pytest-recording. See [Record and replay](../python/pytest/README.md#record-and-replay) for the recipe that makes a missing recording a trial `error`.

## History and reports

Use JSON Lines history when you need trends, a pull-request gate or a comparison between runs.

```sh
trialkit report eval-history --by model,prompt
trialkit report eval-history --by model --format markdown
trialkit compare eval-history eval-results --format markdown --out comparison.md --fail-on-regression
```

- Keep one file per run in a branch, bucket or CI artifact. Label runs with `model`; `trialkit compare` pairs by eval name and model label, and leaves out an input that changed. [`examples/compare-models`](../examples/compare-models) compares models this way.
- Reports show run trends with 95% intervals, case consistency, score histograms and flips. They warn when a dataset, policy, scorer version or judge changes; `earlyStop: true` can bias multi-trial rates.
- `--fail-on-regression` gates regression-tag flips, set-check flips, a former verdict that becomes error, a significant trial-rate fall, incomplete head runs and removed gated cases. Other flips are reported as noise.

For first history, use `--allow-missing-base` deliberately. This repository instead requires base preparation and at least one compared series; unmatched head series are `notCompared`. See the [CLI reference](../packages/cli/README.md) and [`examples/history`](../examples/history), which gates a pull request.

### Gate a config change

Use `config` when the setting under test lives outside the code.

```sh
trialkit compare history history --by config --base-config sha256:<12-hex> --head-config sha256:<12-hex> --fail-on-regression
```

`config` is a JSON record in `RunStarted`, not an applied setting. Reports group with `--by config` or a field such as `--by config.effort`; comparison lists changed config fields without treating them as a regression. Keep secrets out of it. [`examples/config-from-db`](../examples/config-from-db) shows the pattern, and its [studio](../packages/studio/README.md) (alpha, parked) edits the candidate before the gate sees it.

### An example report

The generated report below comes from the committed history of [`examples/compare-models`](../examples/compare-models). `pnpm docs:reports` rewrites it; do not edit the generated block. The example READMEs show the other reports: [`support-triage`](../examples/support-triage/README.md), [`config-from-db`](../examples/config-from-db/README.md) and the [routing report](../examples/compare-models/README.md#routing) of `compare-models`.

<!-- report:start compare-models -->

<!-- Written by pnpm docs:reports from examples/compare-models/history/compare-classify. Do not edit it: change the history. -->

The output of `trialkit report examples/compare-models/history/compare-classify --by model --format markdown`, without its `Source JSONL` lines:

#### trialkit report

1 eval, 4 runs, from 2026-11-02 03:28 to 2026-11-02 03:29 UTC. Series by model.

##### compare-classify

| Series                     | prompt | Runs | Cases           | Case pass rate (95% CI) | Trial pass rate (95% CI) | Trend | Error trials | Mean trial | Latest run (UTC) |
| :------------------------- | :----- | ---: | :-------------- | ----------------------: | -----------------------: | :---- | -----------: | ---------: | :--------------- |
| inclusionai/ling-3.0-flash | -      |    2 | 12 pass         |    100.0% (75.8–100.0%) |       97.2% (85.8–99.5%) | `██`  |            0 |      5.1 s | 2026-11-02 03:29 |
| z-ai/glm-5.3-flash         | -      |    2 | 11 pass, 1 fail |      91.7% (64.6–98.5%) |       94.4% (81.9–98.5%) | `▇█`  |            0 |      2.7 s | 2026-11-02 03:29 |

_Trend: the trial pass rate of each completed run in the window, oldest first, on a fixed scale from ▁ 0% to █ 100%, so rows compare._

| Series                     | Tokens in | Tokens out |
| :------------------------- | --------: | ---------: |
| inclusionai/ling-3.0-flash |     54563 |       8185 |
| z-ai/glm-5.3-flash         |     54673 |       8415 |

No flips since the previous completed run of each series.

<!-- report:end -->

## Python

Use pytest when your app is Python and you want the same trial policies, JSON Lines records and CLI reports. The example at the top of this guide is the whole setup.

- `eval_suite(definition)` is the shared-definition form. Python and TypeScript write the same JSON Lines events, hashes and run ordering; the default file is under `eval-results/`.
- `skip` and `xfail` are non-empty reasons or `None`. Use `--dist loadfile` for a module eval (`--dist loadscope` for a class) so xdist does not split one run.
- Do not call a blocking SDK or `time.sleep` in an `async def` task. Use a plain `def` for unbounded synchronous work; core runs it in a daemon thread. A cancelled coroutine gets one loop turn, then core closes it.

See [`pytest-trialkit`](../python/pytest/README.md), [`trialkit-core`](../python/core/README.md), [`trialkit-scorers`](../python/scorers/README.md) and [`trialkit-judge`](../python/judge/README.md) for options, defaults and fake-model tests.
