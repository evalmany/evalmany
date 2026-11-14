# Guide: unit tests, component evals and black-box evals

trialkit adds the primitives that a test runner lacks for LLM code: repeated trials with a verdict rule, an `error` outcome for outages, scorers, judges and JSON Lines results. It runs in Vitest, Jest, `node:test` or pytest, with your own model client and no platform. Each package needs only core and the tool it integrates, at the version you already use.

Install the adapter for your runner and core:

```sh
npm install --save-dev @trialkit/core @trialkit/vitest vitest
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

- Use a unit test for code around a model call, a component eval for one model step, and a black-box eval for the product boundary.
- Use deterministic scorers first. Add a calibrated judge only for a rule that code cannot decide.
- Record real replies once; replay them in required CI.

See [`examples/minimal`](../examples/minimal) for a complete small eval, [`examples/support-triage`](../examples/support-triage) for all three levels, [migrating.md](migrating.md) for a move from another tool, and [design.md](design.md) for the design.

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

- A unit test covers parsing, retries, fallbacks, caching and error handling.
- A component eval covers a prompt or model change in one step.
- A black-box eval covers a change across steps or a question about what users see.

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

Use a unit test when code around a model call must handle known replies without a network call.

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
- A parser `SyntaxError` or `TypeError` is a wrong answer in a component eval. It is a `fail`, not an infrastructure `error`.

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
      const { triage, usage } = await triageTicket(ticket, { client, model, signal: ctx.signal });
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
- `it(name, marks, body)` declares one case; `it.for(rows)` declares a table. Marks include `tags`, `metadata`, `skip` and `xfail`; `skip` and `xfail` are non-empty reasons or absent, never `false`, `0` or `''`.
- A failed `expect` or score fails a trial. The default adapter reporter writes one JSON Lines file under `eval-results/`; `reporters: []` writes none. Keep held-out and prompt-quoted cases distinct in metadata.

The [runner adapter](../packages/vitest/README.md) documents test-form options and defaults. The [core reference](../packages/core/README.md) documents dataset hashes, reporters, input-change handling and the same API for Jest and `node:test`.

### The test form

Use the test form when the cases belong in the runner test file.

`run(input)` calls `task` for a trial. `score(scorer, output, expected?)` records a score. TypeScript infers `run` from `task` and `score` from the scorer and its output; do not add generic arguments. The `output` of `score` can be evidence that the body builds from the result of `run`, if the scorer reads it. A body can catch a task error when refusal itself is the assertion.

### The definition form: when a script shares the eval

Use a definition when a test, a script or calibration must share the same dataset and scoring rules.

```ts
import { evalSuite } from '@trialkit/vitest';
import { evaluation } from './evaluation.ts';

evalSuite(evaluation, { concurrency: 4, trialTimeoutMs: 60_000 });
```

- `defineEval` is data and functions; importing it runs nothing. `evalSuite` makes one test per case and a final `set checks` test.
- A runner name filter leaves a covered set check `skip` with `partial: <k> of <n> cases ran`. A test-form eval must stay in order; do not use `test.concurrent` or `it.concurrent`.
- `runEval` runs the same definition outside a test runner. It has no default file reporter, so give a script a reporter such as `jsonlFile({ dir: 'eval-results' })`.

The [core reference](../packages/core/README.md) has definition, `runEval`, concurrency and runner-adapter details. A case that needs another policy belongs in a separate eval with a distinct name.

### Cases from a file

Use a reviewed file when a test and a script share cases.

```ts
import { readCases } from '@trialkit/core/node';

const dataset = { id: 'support-tickets-v1', cases: await readCases('tickets.jsonl') };
```

JSON Lines rows have `id` and `input`, with optional `expected`, `tags`, `xfail` and `metadata`; values can be objects. CSV uses `id,input,expected,tags`, with `;`-separated tags and other columns as string metadata. The reader returns unknown values, identifies a bad row by path and physical line, and gives file and code datasets the same hash. See the [core reader](../packages/core/README.md#cases-from-a-file).

For long or multi-line inputs, keep cases in YAML or TOML with [`@trialkit/cases`](../packages/cases/README.md) (Python: [`trialkit-cases`](../python/cases/README.md)). The file has one `cases` list with the same fields. The readers are synchronous, so a test file can declare cases without top-level `await`, and the parser is an optional peer, so core stays dependency-free:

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

See the [core reference](../packages/core/README.md#cases-from-rows) and the [Python reference](../python/core/README.md#cases-from-rows). To edit these cases on a page and run them, see [Edit and run in the studio](#edit-and-run-in-the-studio).

### Draft cases with a model

Use `generateCases` when you have a few real cases and want more to review. It asks a model once, drops repeats, and gives rows that `writeCases` saves as a draft file. A person edits the draft and copies the approved cases into the dataset: the references that a model writes are not ground truth.

```ts
import { writeCases } from '@trialkit/cases/node';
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

```python
from trialkit.cases import write_cases
from trialkit.core import read_cases
from trialkit.judge.generate import generate_cases

result = await generate_cases(
    model=model, source={"cases": read_cases("seeds.jsonl")}, count=12, seed=7
)
write_cases("draft.yaml", result.rows)
```

- The source is seed cases, `{ documents: [{ id, text }] }` that you loaded, or `{ description }` that says what an input and a reference look like. Give the dataset that the draft will join as `existing`, so that the model does not repeat it.
- `count` asks for candidates. `result.discarded` says how many repeated a case, and nothing refills them.
- Each row has the tag `generated` and metadata with the model, the template (`cases@1`), the seed and two hashes. Keep them after the review: they record the origin.
- A failed call, a reply that cannot be read and a reply with no new case are infrastructure errors, and no file is written. `writeCases` never overwrites a file.
- There is no command: run this in a script of your app, with your own credentials. [`examples/generate-cases`](../examples/generate-cases) runs offline with a fake model.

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
- The [core reference](../packages/core/README.md#agent-spans) defines span fields, `toolCalls`, `modelCalls`, AI SDK capture and OpenTelemetry import.

Use `ctx.log("Looking up an order", data={"source": "orders"})` in Python. Logs are opt-in trial attachments. They have a sequence and a monotonic offset, not a span parent. Invalid or over-limit data is a misuse error. Redact before capture: a collapsed report value is not redaction.

Run `trialkit report eval-results` to inspect the static HTML trace tree and log list. Use `--format markdown` for bounded text. Both report formats show each run's source JSONL path and any omissions. The selected-run read warns about malformed logs and sequence gaps. A failed or errored case also shows bounded logs in the runner output.

### Score the session

Use `toolCalls` for required calls and order, `toolPolicy` for forbidden tools, a limit or repeated calls, and `trajectoryJudge` for a semantic process rule.

```ts
import { toolPolicy } from '@trialkit/scorers';

const policy = toolPolicy({ forbidden: ['delete_order'], maxCalls: 5, allowRepeated: false });
await score(policy, await run('Where is order 42?'));
```

A missing span list is missing evidence, not a passing policy; a recorded model-only session has zero tool calls. Compare `toolCalls(ctx.spans)` and `modelCalls(ctx.spans)` by their `index` values only after confirming both calls exist. Order proves recording order, not semantic use. See the [scorers](../packages/scorers/README.md) and [judge](../packages/judge/README.md) references.

### Import existing OpenTelemetry spans

Use the converter when your app already collects finished SDK spans locally.

```ts
import { spansOf } from '@trialkit/core/otel';

for (const span of spansOf(finishedSpans)) ctx.span(span);
```

Pass a local collector to the app's tracing provider; do not register a global provider. The converter orders included parents before children, rejects mixed traces, imports attributes and status only, and omits times unless the supplied origin is this trial's start. See the [core reference](../packages/core/README.md#agent-spans).

## Level 3: a black-box eval

Use a black-box eval when you must measure the product through the same interface as a user.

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
- `numeric({ scale })` gives partial credit. A scorer that cannot score input fails the trial while other scorers run; a missing required `expected` is a dataset error. Infrastructure throws remain `error`.
- In a test form, prefer `await score(scorer, output, expected?)`. Vitest and Jest also support awaited `toPass` after setup; never discard its promise.

The [scorers reference](../packages/scorers/README.md) lists every scorer, option and default.

For a whole-string pattern, an exact match without surrounding whitespace, or a JSON check, see the recipes for [TypeScript](../packages/scorers/README.md#whole-string-and-json-checks) and [Python](../python/scorers/README.md#whole-string-and-json-checks).

## Judges for free text, with a calibration

Use a judge only when deterministic checks cannot decide whether output meets a free-text rule.

```ts
import { rubricJudge } from '@trialkit/judge';

const summary = rubricJudge({
  name: 'summary',
  model,
  rubric: 'The summary is faithful to the ticket and invents no fact.',
  output: (triage: { summary: string }) => triage.summary,
});

await score(summary, triage);
```

- A judge sees the case input and picked output. It sees expected only when it is a string or the `expected` picker returns a string.
- Strict reply parsing, a failed model call and an unreadable reply are `error`; `errorRetries` retries them. There is no task or judge response cache. No `temperature` is sent unless you set it.
- Templates, rendered-prompt hashes and judge models are recorded. Do not edit a released template; use another model family than the model under test when possible.

The [judge reference](../packages/judge/README.md) documents rubric, classifier and trajectory judges, model clients, templates and defaults.

### Calibrate before you trust a judge

Use calibration before a judge affects an engineering decision.

```ts
const report = await calibrate(summary, labeledOutputs);
expect(report.errors).toEqual([]);
expect(report.agreement).toBeGreaterThanOrEqual(0.9);
```

- Labels are human decisions: boolean for a rubric judge and a string for a classifier. They are not case `expected` values.
- Read agreement with Cohen's kappa. A judge that always passes can agree often and still have kappa 0.
- Read `agreementInterval`, the 95% interval of `agreement`, next to it: 6 of 6 agree gives 0.61 to 1, so a small set cannot show 100%. A gate on its `low` bound fails when few cases ran, and when every case errored.
- `report.judge` holds the `template`, `model`, `promptHash` and `settingsHash` of the judge that gave the verdicts. Compare it with `data.judge` of the scores of your eval, to check that they came from the calibrated configuration. `calibrate` rejects verdicts that come from more than one judge.
- Label real outputs with the judge hidden, include boundary cases, reserve a holdout set and calibrate again after a rubric, template or judge-model change.

Use recorded judge replies in CI. The [judge reference](../packages/judge/README.md#calibrate) explains calibration reports and classifier labels.

### Optional metric recipes

Choose a built-in metric when code cannot decide entailment, relevance, observed completion or a conversational obligation. Keep each scorer separate; these are trialkit definitions, not DeepEval-compatible numbers. The twenty-one metrics are version 2 constants for `metricJudge`: you give typed evidence, and the metric fixes the prompt. They replace the version 1 recipes (ids without `rag-`, `agent-` and `conversation-`), so the first run is a new baseline.

```ts
import { contextRankingV2, faithfulnessV2, metricJudge } from '@trialkit/judge';

// Test form: the evidence is the second argument of `score`. Python: `metric_judge(faithfulness_v2, model=model)`.
await score(metricJudge(faithfulnessV2, { model }), {
  request: question,
  answer: reply.text,
  sources: reply.passages,
});

// Definition form: `evidence` builds the evidence from the case and the output of the task.
const ranking = metricJudge(contextRankingV2, {
  model,
  evidence: ({ input, expected }: EvalCase<Question, Reference>, output: Reply) => ({
    request: input.question,
    sources: output.passages,
    reference: expected?.referenceAnswer,
  }),
});
```

`answerRelevanceV2` checks question/answer relevance without a truth check. `contextSufficiencyV2` takes `request` and `sources` and gives one label: `sufficient` (1), `insufficient` (0) or `conflicting` (0). Unresolved material conflicts take precedence; an explicit superseding policy can resolve an old conflict.

For retrieval diagnostics, `contextRelevanceV2` checks for noise; `contextRankingV2` rejects relevance inversions against a factual reference; `referenceCoverageV2` checks full reference support without unresolved contradiction. They grade `sources`, not the answer. `contextAlignmentV2` checks the answer for contradictions against curated ideal contexts; unsupported but noncontradicting additions can pass. `citationGroundingV2` checks claim support and every attached citation target; supported uncited claims can pass.

Give each source list as an array of strings: the judge numbers it as canonical JSON `[{"id":1,"text":"..."},...]` and keeps blanks and duplicates. For ranking and reference coverage, give `expected.referenceAnswer` as the factual `reference`, not a human label; a case without `expected` is misuse and bypasses the `evidence` function. Normalize other citation formats to standalone `[N]` markers while preserving claim attachment and target identity. Refuse an oversized list before a model call; the judge never trims, deduplicates or renumbers. There is no `maxContexts` option.

Use `taskCompletionV2` (`task_completion_v2` in Python) with `metricJudge` and the evidence `{ request, successCriteria }`: `request` is the task, and `successCriteria` is a nonempty list of nonblank strings that the judge numbers. Use `toolAppropriatenessV2` with `{ request, tools }`, where `tools` is a list of `{ name, description, inputSchema }`: the judge sends no other key of a tool. These metrics also grade the spans that the trial recorded, so the evidence has no field for them. A completion claim is not a side-effect receipt; absent proof fails. No-tool execution can be appropriate, but missing spans are errors. Calibration items can include `spans`; `calibrate` replays them through `ctx.span` before scoring.

Use `stepEfficiencyV2` with `{ request, tools }` and recorded spans. It judges justified steps, not task completion. For `planQualityV2`, give `{ request, tools, plan }`, where `plan` is the public plan, for example `output.plan`: it reads no spans, so do not send execution results or hidden reasoning. A blank plan is valid evidence and fails. For `planAdherenceV2`, give `{ request, tools, planSpanId }` and record the actual public planner response in that span's `gen_ai.output.messages` before execution. Use the same text for quality and adherence. Missing plans or proof fail; a missing trajectory is misuse. Equivalent actions and supported conditional branches can pass. Replanning has no automatic exemption; faithfully following a bad plan can pass adherence.

Use `summaryQualityV2` (`summary_quality_v2` in Python): `request` is `input.request`, `sources` has `input.sourceText` as its one item and `answer` is `output.summary`. Require a nonblank request and source and a string summary. The summary must be grounded and cover material points in the request's scope, or the whole source by default. A blank summary or refusal alone fails.

Use `instructionFollowingV2` (`instruction_following_v2`) with `request` and `answer` only; its `rubric` is required. List atomic instructions and explicit precedence in the trusted rubric; resolve contradictions before labeling. An empty answer fails unless an applicable instruction explicitly requires silence. Missing output is misuse. Prefer deterministic checks for exact formats. These are binary verdicts, not DeepEval's component minimum or instruction fraction.

For a conversation, choose `knowledgeRetentionV2`, `roleAdherenceV2`, `topicAdherenceV2`, `turnRelevanceV2`, `completenessV2` or `goalAccuracyV2` (Python: `knowledge_retention_v2` and so on) with `metricJudge` and the evidence `{ conversation }`. Put the seed in `input.conversation` and the completed transcript in `output.conversation`, preserving the seed exactly. The judge validates the conversation and shows each turn with its number, calls and results, and no menu, snapshot or span ID; it never selects or truncates turns. State role and topic rules in the trusted `rubric` (required for `roleAdherenceV2` and `topicAdherenceV2`), not in the conversation. Each reply uses its full preceding prefix, without a window or pooled retrievals. A topic change does not cancel an earlier request. A justified refusal can resolve a request, but a promise or pending clarification alone cannot. Dialogue completeness and proved goal achievement are separate.

To grade one reply, add a `target`, the ID of an assistant turn: `{ conversation, target: 'a2' }`. The first four metrics then grade only that reply, with every earlier turn as context, and no later turn reaches the model. A target that names no assistant turn is misuse. Without a target, they grade every assistant reply.

Executing an explicitly cancelled action afterward fails completeness. An acknowledged stop request with observed cessation can be resolved.

Goal accuracy requires visible evidence of each active goal. A success claim alone does not prove an external action. A correction replaces the affected goal; cancellation removes its obligation but forbids subsequent execution. An acknowledged stop with observed cessation can succeed.

To score retrieval per turn, call `retrievalTurns(conversation, references?)` (`retrieval_turns` in Python). It returns one object for each assistant turn that has a `retrievedContexts` snapshot: the full preceding dialogue as `request`, the snapshot as `sources`, the answer as `answer` and, with `references` (the factual reference answer of each turn, by turn ID), a `reference`. Give each object to a metric as it is: `faithfulnessV2` reads the answer, and the other retrieval metrics read the passages. Do not pool sources or send future dialogue. A conversation without a retrieval turn, or a retrieval turn without a reference, is misuse.

To score tool use per decision, call `toolDecisions(conversation, spans)` (`tool_decisions`). It returns one object for every assistant decision, including decisions with no calls: the full preceding dialogue as `request`, its `availableTools` snapshot as `tools`, and `spans`, only the spans that the decision and its tool results map, with parents outside them detached. Grade each decision in a trial of its own that records `decision.spans`, with `toolAppropriatenessV2` and `metricJudge` (Python: `tool_appropriateness_v2` and `metric_judge`). Missing menus, mappings or spans are misuse. Report each verdict separately; do not combine it with plan quality or adherence.

The [person-run example](../examples/metric-recipes/README.md) gives paid calibration commands for both languages. Supply a model module yourself; no command runs in CI. Freeze before holdout, require full `n` and zero errors, save the report metadata, and inspect every disagreement. Twelve fictional MIT examples per recipe are smoke calibration, not universal accuracy. Use application-held-out data before gating.

Select only the stated text fields, not an entire application object. Only ranking and reference coverage send the selected factual reference; the other recipes omit `expected`. Redact sources, messages, arguments and tool results before recording or sending them. Reports can contain judge reasons; review them before sharing.


## Errors and failures

Use this rule whenever a task, scorer, set check or test body throws.

```ts
const response = await fetch(url, { signal: ctx.signal });
if (!response.ok) throw infrastructureError(`GET ${url}: HTTP ${response.status}`);
```

A `fail` lowers the pass rate. An `error` leaves it out, may use `errorRetries`, and makes a former verdict an error regression in `trialkit compare`.

### The rule

Infrastructure is `error`; every other throw is `fail` with its message as the reason.

| Throw                                                    | Outcome |
| -------------------------------------------------------- | ------- |
| Reply parser `SyntaxError`, assertion or app `TypeError` | `fail`  |
| SDK HTTP 400–599, timeout or network error               | `error` |
| `TypeError: fetch failed` or missing replay (404)        | `error` |
| `infrastructureError('POST /triage: HTTP 502')`          | `error` |

- Core follows `cause`, `lastError` and `errors` (and Python follows `__cause__` or unsuppressed `__context__`). It recognizes the infrastructure brand, timeout and retry names, HTTP statuses, network codes and `fetch failed`; the complete rule is in [the spec](../spec/README.md#error-classification).
- A plain `Error('HTTP 502')` is a `fail`. Mark your own infrastructure failure with `infrastructureError(message, { cause })`.
- In a component eval, a parser rejects the model's bad answer, so it fails. In a black-box eval, the service's malformed response is infrastructure, so mark it as an error. Trialkit misuse is always an `error`.

## Trial policies

Use a trial policy when output can vary between otherwise identical calls.

```ts
const measure = {
  trials: 5,
  verdict: { atLeast: 4 },
  earlyStop: false,
  errorRetries: 1,
};
```

| Field          | Default | Meaning                                              |
| -------------- | ------- | ---------------------------------------------------- |
| `trials`       | `1`     | Maximum counted trials                               |
| `verdict`      | `'all'` | `'all'`, `'majority'` or `{ atLeast: n }`            |
| `earlyStop`    | `true`  | Stop when remaining trials cannot change the verdict |
| `errorRetries` | `0`     | Extra trials for infrastructure errors only          |

- Spread these top-level fields into `defineEval` or `describeEval`; there is no `policy` key. Invalid fields or a verdict above `trials` throw.
- `ctx.skip(reason)` has no count. Before a verdict it skips the case; after a verdict it preserves that verdict. Its tokens still count toward a token budget.
- For comparison, use the same `trials` and `earlyStop: false`. Put a case with a different bar in a separately named eval.

The [core reference](../packages/core/README.md#trialpolicy) defines validation and defaults.

### One policy for each eval

Use another eval, not a per-case policy, when one case needs a stricter bar.

```ts
describeEval('support-triage-strict', { task, trials: 20, verdict: { atLeast: 16 } }, declare);
```

With default early stop, this stops after 16 passes or 5 failures. With `earlyStop: false`, it runs all 20. Each block is its own run and report series.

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
describeEval('triage', { task, trials: 5, trialTimeoutMs: 30_000, runTimeoutMs: 600_000 }, (it) => {
  // ...
});
```

- The adapter turns off the runner's own timeout for the eval's tests and closing hook only: Vitest `timeout: 0`, the longest timer of Jest and node:test, and `timeout(0)` for pytest-timeout. Other tests keep `testTimeout`, `hookTimeout` and their marks. A `timeout` mark that you put on a pytest eval stays in force.
- `trialTimeoutMs` (default 120 s) limits each trial; a trial that runs over ends in `error`, not `fail`. `runTimeoutMs` (default off) limits the whole eval. `errorRetries` and `maxErrors` limit retries and outage loops. Python uses `trial_timeout_ms` and `run_timeout_ms`.
- node:test 22.23.4 also applies `--test-timeout` to each whole file, and the adapter cannot change that. Leave the flag out, or run eval files in their own command.

## Set checks and thresholds

Use a set check when a requirement applies to a slice or to the whole eval.

```ts
import { rate, tag, wilson } from '@trialkit/core';

const baseline = wilson(222, 240);
const checks = [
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
evalSuite(evaluation, {
  tokenBudget: 400_000,
  trialTimeoutMs: 60_000,
  runTimeoutMs: 600_000,
  maxErrors: 5,
});
```

- A required job replays recordings with no secret. A person starts paid jobs; grant the key only to their eval step and pin every action by commit SHA.
- `trialTimeoutMs` defaults to 120 seconds. `tokenBudget`, `runTimeoutMs` and `maxErrors` stop new work; incomplete cases skip, partial checks follow `partialChecks`, and the closing hook and compare gate fail the incomplete run.
- Report task and judge usage with `ctx.addUsage`. Label replays `model: 'replay:<model>'`. Import code and datasets so changed-file selection can reach them; test the selection with `pnpm check:changed`.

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

Use the same wrapper for task and judge calls. The [replay reference](../packages/replay/README.md) covers cassette matching, redaction, streams and files.

Python has no replay package: record the HTTP replies with VCR.py and pytest-recording. See [Record and replay](../python/pytest/README.md#record-and-replay) for the recipe that makes a missing recording a trial `error`.

## Edit and run in the studio

> Alpha, parked: the studio works and is tested, but its design may change or it may be removed. Do not build a workflow that depends on it yet.

Use the studio when the config or the cases of an eval live outside the code, and you want to try a change before you save it: edit a prompt, run a few trials, and compare with the saved config on one page. It runs on your machine and stores nothing: your own functions load and save the config and the cases.

```ts
// evals/triage.studio.ts
import { studio } from '@trialkit/studio';

export default studio({
  eval: (config: Config) => triageEval(client, config),
  config: {
    load: () => readConfig('candidate'),
    save: (next, { loaded }) => writeCandidate(next, { expect: loaded }),
  },
});
```

```sh
npm install --save-dev @trialkit/studio @trialkit/core trialkit
npx trialkit-studio evals/triage.studio.ts
```

- `eval(config)` builds the eval that a run uses. A run replaces its cases with the selection on the page and its `trials` with the count that you set. Add `cases` with `load` and `save` to edit the cases in your own store (see [Cases from a database or API](#cases-from-a-database-or-api)).
- A run makes real model calls. The page shows the call estimate before you start and writes each run to `eval-studio/`. A comparison shows a regression verdict only when every case ran and the cases match the loaded ones; a selection or edited cases get flips and rates without a verdict.
- Save writes a candidate through your `save` function, after a completed run. It never promotes: [`trialkit compare`](#gate-a-config-change) in CI or in a promotion script still decides what goes live. Stop ends a load, run or save. A load or save has a 60-second deadline; a run has your `runTimeoutMs` (10 minutes by default) plus 5 seconds. A run that reaches `runTimeoutMs` ends as a partial run: the page says that the run time limit stopped it, and a stopped run is not a completed run. The page keeps a stopped draft and lets you retry.

- "Run and compare" runs your changes and compares them with the saved config on the same cases. It reuses an earlier saved-config run when that run covers the same cases, inputs and trial count; otherwise it runs the saved config first. "Run without comparing" runs only your changes. Each trial cell shows its trajectory: the model calls and tool steps that the trial recorded with `ctx.span` or `spansOf`.
- An eval in the test form works too: point `test: { runner, file }` at the `describeEval` file, and in that file read your changes from the page with `studioDraft` from `@trialkit/studio/draft`. Your runner config, setup files and assertions apply. Edited cases run only when the test body is row-driven (`it.for(cases)`).

The [package README](../packages/studio/README.md) has the options, the security model and the limits. [`examples/config-from-db`](../examples/config-from-db) is a complete app.

## History and reports

Use JSON Lines history when you need trends, a pull-request gate or a comparison between runs.

```sh
trialkit report eval-history --by model,prompt
trialkit report eval-history --by model --format markdown
trialkit compare eval-history eval-results --format markdown --out comparison.md --fail-on-regression
```

- Keep one file per run in a branch, bucket or CI artifact. Label runs with `model`; `trialkit compare` pairs by eval name and model label, and leaves out an input that changed.
- Reports show run trends with 95% intervals, case consistency, score histograms and flips. They warn when a dataset, policy, scorer version or judge changes; `earlyStop: true` can bias multi-trial rates.
- `--fail-on-regression` gates regression-tag flips, set-check flips, a former verdict that becomes error, a significant trial-rate fall, incomplete head runs and removed gated cases. Other flips are reported as noise.

For first history, use `--allow-missing-base` deliberately. This repository instead requires base preparation and at least one compared series; unmatched head series are `notCompared`. See the [CLI reference](../packages/cli/README.md).

### Gate a config change

Use `config` when the setting under test lives outside the code.

```sh
trialkit compare history history --by config --base-config sha256:<12-hex> --head-config sha256:<12-hex> --fail-on-regression
```

`config` is a JSON record in `RunStarted`, not an applied setting. Reports group with `--by config` or a field such as `--by config.effort`; comparison lists changed config fields without treating them as a regression. Keep secrets out of it. [`examples/config-from-db`](../examples/config-from-db) shows the pattern, and its studio edits the candidate before the gate sees it (see [Edit and run in the studio](#edit-and-run-in-the-studio)).

### Reports of this repository

The generated reports below come from the committed example histories. `pnpm docs:reports` rewrites them; do not edit the generated blocks.

<!-- report:start support-triage -->

<!-- Written by pnpm docs:reports from examples/support-triage/history-sample. Do not edit it: change the history. -->

The output of `trialkit report examples/support-triage/history-sample --by model,prompt --format markdown`:

#### trialkit report

1 eval, 18 runs, from 2026-10-31 14:36 to 2026-10-31 14:42 UTC. Series by model · prompt.

##### support-triage

| Series                                                    | Runs | Cases           | Case pass rate (95% CI) | Trial pass rate (95% CI) | Trend | Error trials | Mean trial | Latest run (UTC) |
| :-------------------------------------------------------- | ---: | :-------------- | ----------------------: | -----------------------: | :---- | -----------: | ---------: | :--------------- |
| openrouter:anthropic/claude-haiku-5.5 · triage@1+b590cb   |    2 | 16 pass         |    100.0% (80.6–100.0%) |     100.0% (92.6–100.0%) | `██`  |            0 |      1.3 s | 2026-10-31 14:39 |
| openrouter:anthropic/claude-haiku-5.5 · triage@2+1721e6   |    2 | 16 pass         |    100.0% (80.6–100.0%) |     100.0% (92.6–100.0%) | `██`  |            0 |      1.4 s | 2026-10-31 14:41 |
| openrouter:anthropic/claude-haiku-5.5 · triage@3+6de1a1   |    2 | 16 pass         |    100.0% (80.6–100.0%) |     100.0% (92.6–100.0%) | `██`  |            0 |      1.4 s | 2026-10-31 14:42 |
| openrouter:deepseek/deepseek-v4.1-flash · triage@1+b590cb |    2 | 16 pass         |    100.0% (80.6–100.0%) |     100.0% (92.6–100.0%) | `██`  |            0 |      1.2 s | 2026-10-31 14:39 |
| openrouter:deepseek/deepseek-v4.1-flash · triage@2+1721e6 |    2 | 16 pass         |    100.0% (80.6–100.0%) |     100.0% (92.6–100.0%) | `██`  |            0 |      1.2 s | 2026-10-31 14:41 |
| openrouter:deepseek/deepseek-v4.1-flash · triage@3+6de1a1 |    2 | 16 pass         |    100.0% (80.6–100.0%) |     100.0% (92.6–100.0%) | `██`  |            0 |     980 ms | 2026-10-31 14:42 |
| openrouter:z-ai/glm-5.3-flash · triage@1+b590cb           |    2 | 14 pass, 2 fail |      87.5% (64.0–96.5%) |       87.5% (75.3–94.1%) | `▇▇`  |            0 |      1.7 s | 2026-10-31 14:39 |
| openrouter:z-ai/glm-5.3-flash · triage@2+1721e6           |    2 | 15 pass, 1 fail |      93.8% (71.7–98.9%) |       91.7% (80.4–96.7%) | `█▇`  |            0 |      1.9 s | 2026-10-31 14:41 |
| openrouter:z-ai/glm-5.3-flash · triage@3+6de1a1           |    2 | 16 pass         |    100.0% (80.6–100.0%) |       97.9% (89.1–99.6%) | `██`  |            0 |      1.8 s | 2026-10-31 14:42 |

_Trend: the trial pass rate of each completed run in the window, oldest first, on a fixed scale from ▁ 0% to █ 100%, so rows compare._

| Series                                                    | Tokens in | Tokens out |
| :-------------------------------------------------------- | --------: | ---------: |
| openrouter:anthropic/claude-haiku-5.5 · triage@1+b590cb   |     48390 |      10667 |
| openrouter:anthropic/claude-haiku-5.5 · triage@2+1721e6   |     51270 |      12268 |
| openrouter:anthropic/claude-haiku-5.5 · triage@3+6de1a1   |     54438 |      14237 |
| openrouter:deepseek/deepseek-v4.1-flash · triage@1+b590cb |     18364 |      23641 |
| openrouter:deepseek/deepseek-v4.1-flash · triage@2+1721e6 |     17922 |      22438 |
| openrouter:deepseek/deepseek-v4.1-flash · triage@3+6de1a1 |     19854 |      25991 |
| openrouter:z-ai/glm-5.3-flash · triage@1+b590cb           |     14082 |      18683 |
| openrouter:z-ai/glm-5.3-flash · triage@2+1721e6           |     16524 |      26971 |
| openrouter:z-ai/glm-5.3-flash · triage@3+6de1a1           |     18390 |      25833 |

No flips since the previous completed run of each series.

Source JSONL for run 75a75702-874d-41a0-965f-ea935521e996: examples/support-triage/history-sample/support-triage.75a75702-874d-41a0-965f-ea935521e996.jsonl

Source JSONL for run 9b0035e6-4312-42e2-8b11-4fc0cf4caa01: examples/support-triage/history-sample/support-triage.9b0035e6-4312-42e2-8b11-4fc0cf4caa01.jsonl

Source JSONL for run d03d1344-15f2-4477-a509-22ee13950699: examples/support-triage/history-sample/support-triage.d03d1344-15f2-4477-a509-22ee13950699.jsonl

Source JSONL for run 03378131-9f85-483d-9096-fb35368d1e08: examples/support-triage/history-sample/support-triage.03378131-9f85-483d-9096-fb35368d1e08.jsonl

Source JSONL for run b108cdab-a644-4e7b-a8a6-a7428b36490d: examples/support-triage/history-sample/support-triage.b108cdab-a644-4e7b-a8a6-a7428b36490d.jsonl

Source JSONL for run 581f294d-9557-4ab6-a412-250db41fab6d: examples/support-triage/history-sample/support-triage.581f294d-9557-4ab6-a412-250db41fab6d.jsonl

Source JSONL for run e00d49cb-a385-4d81-b929-51c9ceb67f69: examples/support-triage/history-sample/support-triage.e00d49cb-a385-4d81-b929-51c9ceb67f69.jsonl

Source JSONL for run 533881ac-803e-41c8-8075-e4569cc2258a: examples/support-triage/history-sample/support-triage.533881ac-803e-41c8-8075-e4569cc2258a.jsonl

Source JSONL for run 6686e7b7-8372-4b3b-b42f-29db62cd13a9: examples/support-triage/history-sample/support-triage.6686e7b7-8372-4b3b-b42f-29db62cd13a9.jsonl

Source JSONL for run 0cc6b085-9194-4d9f-893d-aae81e227695: examples/support-triage/history-sample/support-triage.0cc6b085-9194-4d9f-893d-aae81e227695.jsonl

Source JSONL for run 17fa6703-f6c5-486c-8355-b41482a566d3: examples/support-triage/history-sample/support-triage.17fa6703-f6c5-486c-8355-b41482a566d3.jsonl

Source JSONL for run 49b37ff7-f799-4c85-9e3d-f2aeccc2f4b3: examples/support-triage/history-sample/support-triage.49b37ff7-f799-4c85-9e3d-f2aeccc2f4b3.jsonl

Source JSONL for run 19c1db5c-c3a9-4dd7-a0bc-54a027ee2ef9: examples/support-triage/history-sample/support-triage.19c1db5c-c3a9-4dd7-a0bc-54a027ee2ef9.jsonl

Source JSONL for run 04afa8f6-4ef2-46fc-85bd-aef41ae5358c: examples/support-triage/history-sample/support-triage.04afa8f6-4ef2-46fc-85bd-aef41ae5358c.jsonl

Source JSONL for run 95e215e0-380f-4982-9c55-4475c1229d2b: examples/support-triage/history-sample/support-triage.95e215e0-380f-4982-9c55-4475c1229d2b.jsonl

Source JSONL for run 36fd9f0d-411c-4a0d-848d-7f5d4a5afd43: examples/support-triage/history-sample/support-triage.36fd9f0d-411c-4a0d-848d-7f5d4a5afd43.jsonl

Source JSONL for run f1daf85e-fe94-45c1-bb51-bbbc600943ff: examples/support-triage/history-sample/support-triage.f1daf85e-fe94-45c1-bb51-bbbc600943ff.jsonl

Source JSONL for run 029fb86b-4958-4fc2-b187-c6406017f867: examples/support-triage/history-sample/support-triage.029fb86b-4958-4fc2-b187-c6406017f867.jsonl

<!-- report:end -->

<!-- report:start compare-models -->

<!-- Written by pnpm docs:reports from examples/compare-models/history/compare-classify. Do not edit it: change the history. -->

The output of `trialkit report examples/compare-models/history/compare-classify --by model --format markdown`:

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

Source JSONL for run 77e054ea-7575-447e-a628-f477c92e722b: examples/compare-models/history/compare-classify/inclusionai-ling-3.0-flash/compare-classify.77e054ea-7575-447e-a628-f477c92e722b.jsonl

Source JSONL for run 228174ab-dead-47ac-9b6a-153dab3347f0: examples/compare-models/history/compare-classify/inclusionai-ling-3.0-flash/compare-classify.228174ab-dead-47ac-9b6a-153dab3347f0.jsonl

Source JSONL for run 1fc4b72c-67ce-484a-a7b4-31271775362c: examples/compare-models/history/compare-classify/z-ai-glm-5.3-flash/compare-classify.1fc4b72c-67ce-484a-a7b4-31271775362c.jsonl

Source JSONL for run 22dda106-96fa-4aae-a9d9-7a511a9088a0: examples/compare-models/history/compare-classify/z-ai-glm-5.3-flash/compare-classify.22dda106-96fa-4aae-a9d9-7a511a9088a0.jsonl

<!-- report:end -->

<!-- report:start compare-models-routing -->

<!-- Written by pnpm docs:reports from examples/compare-models/history/routing. Do not edit it: change the history. -->

The output of `trialkit report examples/compare-models/history/routing --by model --format markdown`:

#### trialkit report

1 eval, 4 runs, from 2026-11-02 04:40 to 2026-11-02 04:42 UTC. Series by model.

##### routing

| Series              | prompt | Runs | Cases          | Case pass rate (95% CI) | Trial pass rate (95% CI) | Trend | Error trials | Mean trial | Latest run (UTC) |
| :------------------ | :----- | ---: | :------------- | ----------------------: | -----------------------: | :---- | -----------: | ---------: | :--------------- |
| typesafe/jev-router | -      |    2 | 9 pass, 1 fail |      90.0% (59.6–98.2%) |       90.0% (74.4–96.5%) | `▇▇`  |            0 |      2.3 s | 2026-11-02 04:42 |
| z-ai/glm-5.3-flash  | -      |    2 | 10 pass        |    100.0% (72.2–100.0%) |       93.3% (78.7–98.2%) | `██`  |            0 |      1.6 s | 2026-11-02 04:42 |

_Trend: the trial pass rate of each completed run in the window, oldest first, on a fixed scale from ▁ 0% to █ 100%, so rows compare._

| Series              | Metric means              |
| :------------------ | :------------------------ |
| typesafe/jev-router | costUsd: 0.0009284423333  |
| z-ai/glm-5.3-flash  | costUsd: 0.00007655463333 |

No flips since the previous completed run of each series.

Source JSONL for run c1fd9ee0-26e5-47b9-b0b7-a3d482c454bb: examples/compare-models/history/routing/typesafe-jev-router/routing.c1fd9ee0-26e5-47b9-b0b7-a3d482c454bb.jsonl

Source JSONL for run e6510e32-6e14-4556-9b3f-a090e42a655e: examples/compare-models/history/routing/typesafe-jev-router/routing.e6510e32-6e14-4556-9b3f-a090e42a655e.jsonl

Source JSONL for run 172b1821-1e76-43a0-81fe-90be27286b01: examples/compare-models/history/routing/z-ai-glm-5.3-flash/routing.172b1821-1e76-43a0-81fe-90be27286b01.jsonl

Source JSONL for run a1d65af4-5763-40ca-a1ce-322e7462cee2: examples/compare-models/history/routing/z-ai-glm-5.3-flash/routing.a1d65af4-5763-40ca-a1ce-322e7462cee2.jsonl

<!-- report:end -->

<!-- report:start config-from-db -->

<!-- Written by pnpm docs:reports from examples/config-from-db/history. Do not edit it: change the history. -->

The output of `trialkit report examples/config-from-db/history --by config,configName --format markdown`:

#### trialkit report

1 eval, 4 runs, from 2026-11-02 05:03 to 2026-11-02 05:03 UTC. Series by config · configName.

##### ticket-category

| Series                            | prompt | Runs | Cases          | Case pass rate (95% CI) | Trial pass rate (95% CI) | Trend | Error trials | Mean trial | Latest run (UTC) |
| :-------------------------------- | :----- | ---: | :------------- | ----------------------: | -----------------------: | :---- | -----------: | ---------: | :--------------- |
| sha256:3224dc6fbb33… · candidate  | -      |    2 | 5 pass, 2 fail |      71.4% (35.9–91.8%) |       71.4% (50.0–86.2%) | `▆▆`  |            0 |     447 ms | 2026-11-02 05:03 |
| sha256:e45aace9b6d9… · production | -      |    2 | 7 pass         |    100.0% (64.6–100.0%) |       95.2% (77.3–99.2%) | `██`  |            0 |     648 ms | 2026-11-02 05:03 |

_Trend: the trial pass rate of each completed run in the window, oldest first, on a fixed scale from ▁ 0% to █ 100%, so rows compare._

No flips since the previous completed run of each series.

Source JSONL for run 81fb8293-356d-4f61-bf80-af3a09fb5632: examples/config-from-db/history/ticket-category.81fb8293-356d-4f61-bf80-af3a09fb5632.jsonl

Source JSONL for run f6552169-59ac-4fa4-ba1b-5d2e6f4b6c04: examples/config-from-db/history/ticket-category.f6552169-59ac-4fa4-ba1b-5d2e6f4b6c04.jsonl

Source JSONL for run 05b9d3af-aafc-4e90-86c3-c6db4465a9ea: examples/config-from-db/history/ticket-category.05b9d3af-aafc-4e90-86c3-c6db4465a9ea.jsonl

Source JSONL for run e81bb33f-e10b-45ed-b49e-3da2bb2d39c5: examples/config-from-db/history/ticket-category.e81bb33f-e10b-45ed-b49e-3da2bb2d39c5.jsonl

<!-- report:end -->

## Python

Use pytest when your app is Python and you want the same trial policies, JSON Lines records and CLI reports.

```python
import pytest
from trialkit.core import EvalCase
from trialkit.pytest import describe_eval

pytestmark = describe_eval("support-triage", task=triage_ticket, trials=3, verdict="majority")


@pytest.mark.parametrize("ticket", [EvalCase(id="refund", input="Refund?", expected="billing")])
def test_ticket(run, ticket):
    assert run(ticket.input)["category"] == ticket.expected
```

- `eval_suite(definition)` is the shared-definition form. Python and TypeScript write the same JSON Lines events, hashes and run ordering; the default file is under `eval-results/`.
- `skip` and `xfail` are non-empty reasons or `None`. Use `--dist loadfile` for a module eval (`--dist loadscope` for a class) so xdist does not split one run.
- Do not call a blocking SDK or `time.sleep` in an `async def` task. Use a plain `def` for unbounded synchronous work; core runs it in a daemon thread. A cancelled coroutine gets one loop turn, then core closes it.

See [`pytest-trialkit`](../python/pytest/README.md), [`trialkit-core`](../python/core/README.md), [`trialkit-scorers`](../python/scorers/README.md) and [`trialkit-judge`](../python/judge/README.md) for options, defaults and fake-model tests.
