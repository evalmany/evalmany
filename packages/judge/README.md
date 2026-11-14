# @trialkit/judge

Model-graded scorers for rubrics, fixed labels, and recorded agent trajectories. Each score records the judge model, template, and system-prompt hash so comparisons can identify a changed judge.

## Install

```sh
npm install --save-dev @trialkit/judge @trialkit/core
```

`@trialkit/core` is a peer. The matching adapter uses optional peers `openai` `^4.55.0 || ^5.0.0 || ^6.0.0 || ^7.0.0` or `ai` `^6.0.214 || ^7.0.4`. No other dependencies: your installed SDK is used. Tests cover the floor of each supported major. The package runs where `crypto.subtle` is available.

## Example

```ts
import { fromFunction } from '@trialkit/core';
import { rubricJudge } from '@trialkit/judge';

const model = fromFunction('fake:judge', async () => ({
  text: '{"reason":"Names the 30 day limit.","pass":true}',
  model: 'fake-1',
}));

const refundPolicy = rubricJudge({
  model,
  rubric: 'Pass only when the answer says a refund is available within 30 days.',
});
```

- `metricJudge` grades one built-in metric, such as faithfulness, from typed evidence; `rubricJudge` gives a pass/fail score for your own rubric; `classifierJudge` selects a label and score; `trajectoryJudge` grades recorded spans.
- Each trial calls the model; there is no cache. Reply usage is attributed to scorers.
- An unreadable reply or failed model call is an `error`, not a quality failure. See [core outcomes](https://github.com/lzehrung/trialkit/blob/main/packages/core/README.md#outcomes) and [errors](https://github.com/lzehrung/trialkit/blob/main/packages/core/README.md#errors).

## API

| Entry                      | Exports                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@trialkit/judge`          | `rubricJudge`, `classifierJudge`, `trajectoryJudge`, `metricJudge`, `calibrate`, `loadTemplate`, `conversationText`, `rubricV1`, `rubricV2`, `classifierV1`, `classifierV2`, `trajectoryV1`; the [metric constants](#metric-judges) `faithfulnessV2`, `citationGroundingV2`, `contextAlignmentV2`, `contextRelevanceV2`, `contextRankingV2`, `referenceCoverageV2`, `contextSufficiencyV2`, `answerRelevanceV2`, `summaryQualityV2`, `instructionFollowingV2`, `taskCompletionV2`, `toolAppropriatenessV2`, `stepEfficiencyV2`, `planQualityV2`, `planAdherenceV2`; the [metric recipe constants](#optional-metric-recipes); types `Conversation`, `ConversationTurn`, `Scorer`, `JudgeTemplate`, `TemplateOutput`, `Metric`, `Tool`, `JudgeOptions`, `ClassifierJudgeOptions`, `TrajectoryJudgeOptions`, `MetricJudgeOptions`, `CalibrateOptions`, `CalibrationReport`, `CalibrationResult`, `CalibrationError`, `Disagreement`, `LabeledOutput`. |
| `@trialkit/judge/openai`   | `openaiModel` plus `OpenAIModelOptions`, `OpenAIChatClient`, `OpenAIChatBody`, `OpenAIChatReply`, `OpenAIRequestOptions`, and `MaxOutputTokensParam`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `@trialkit/judge/ai-sdk`   | `aiSdkModel`, `AiSdkModelOptions`, and `AiSdkLanguageModel`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `@trialkit/judge/generate` | `generateCases` plus `GenerateCasesOptions`, `GeneratedCases`, `CaseSource`, `SourceDocument`, and the type exports `EvalCase` and `TokenUsage`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |

## Judges

`rubricJudge(options)` passes only when the rubric is met. `classifierJudge(options)` asks for one label in `choices`; its score is that label's value. Both return a core `Scorer` with `version` `<template id>@<template version>`.

| Option        | Default                                        | Meaning                                                                                                                                                      |
| ------------- | ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `model`       | Required                                       | A core `ModelClient`.                                                                                                                                        |
| `rubric`      | Required                                       | Non-empty criteria; it is part of the system prompt.                                                                                                         |
| `name`        | `rubric` or `classifier`                       | Scorer name; scorer names within one eval must differ.                                                                                                       |
| `template`    | `rubricV1`/`classifierV1`; V2 with `context`   | A `JudgeTemplate` with the matching output kind. A metric template is refused: use `metricJudge`.                                                            |
| `input`       | Case input; non-string becomes canonical JSON  | `(input) => string \| undefined`; what the judge sees.                                                                                                       |
| `output`      | Task output; non-string becomes canonical JSON | `(output) => string \| undefined`; what the judge grades.                                                                                                    |
| `context`     | None                                           | `(evalCase, output) => string \| undefined`; background in a separate `<context>` tag. Its presence must exactly match a `{{context}}` template placeholder. |
| `expected`    | String `evalCase.expected`, otherwise `(none)` | A fixed string or `(expected) => string \| undefined`; non-string case values are not sent unless selected.                                                  |
| `temperature` | Omitted                                        | Finite number from 0 through 2. Omitted means no request field.                                                                                              |
| `choices`     | Required for `classifierJudge`                 | Non-empty `{ label: score }`; each score is 0 through 1. Labels keep insertion order; unsigned integer-like labels such as `"1"` are refused.                |
| `pass`        | Label score is at least `0.5`                  | `(label) => boolean`, asked once for every label when the classifier is made, after every other check.                                                       |

Options are checked when the judge is made. A picker that returns a non-string is misuse and ends the trial in `error`; a thrown picker is a quality `fail`. A throwing or non-boolean `pass` rule is rejected at creation. A label that core cannot write as JSON is refused too. Without a picker, null, undefined and values that core cannot write as canonical JSON are misuse: add an explicit `input` or `output` picker. The score has `name`, `version`, `value`, `pass`, `reason`, and `data.judge` (`model`, provider `replyModel`, `template`, `promptHash`, `temperature`, `evidence`, `settingsHash`); classifiers also record the `choices` scores, `passByLabel` (whether each label passes), and `data.label`. Unset temperature is recorded as null. `evidence` is `canonical-json`: how a non-string input or output without a picker becomes text.

The judge accepts a reply object in `reply.json`, or `reply.text` containing exactly one JSON object, optionally inside one `json` fence. A rubric reply must be exactly `{ reason: string, pass: boolean }`; a classifier reply must be exactly `{ reason: string, label: one of choices }`. Other text, extra fields, wrong types, or an unknown label produce an infrastructure error. Every rejected `model.generate` call is wrapped as an infrastructure error, including a plain custom-client error.

`trajectoryJudge(options)` uses `model`, `rubric`, `name` (default `trajectory`), `template` (default `trajectoryV1`), `input`, `expected`, and `temperature`; it has no `output` or `context` picker. Its options type is `TrajectoryJudgeOptions<E, I>`: the `expected` type first, then the `input` type. `input` has the same default and picker rules as the other judges. A template must have verdict output and no context placeholder. It requires recorded spans and grades canonical JSON in record order. The transcript retains span ids, parent ids, status, and the supported GenAI operation, model, message, and tool-call attributes only. Missing or unrenderable spans end the trial in `error` before a model call. Captured span content goes to the judge model, so redact secrets before `ctx.span`.

## Metric judges

`metricJudge(metric, options)` grades one built-in property, for example whether every claim of an answer follows from its sources. The metric fixes the evidence fields, how the prompt shows them and the reply, so you write no prompt and no `input`, `output` or `context` picker. It returns a core `Scorer` with `version` `<template id>@<template version>`.

```ts
import { defineEval, type EvalCase } from '@trialkit/core';
import { describeEval } from '@trialkit/vitest';
import { contextRankingV2, faithfulnessV2, metricJudge } from '@trialkit/judge';

interface Reply {
  text: string;
  passages: string[];
}
type Case = EvalCase<{ question: string }, { referenceAnswer: string }>;

// Test form: the second argument of `score` is the evidence, built from the result of `run`.
describeEval('support', { task: ask }, (it) => {
  it('phone support', async ({ run, score }) => {
    const question = 'Which plan includes phone support?';
    const reply = await run({ question });
    await score(metricJudge(faithfulnessV2, { model }), {
      request: question,
      answer: reply.text,
      sources: reply.passages,
    });
  });
});

// Definition form: `evidence` builds the evidence from the case and the output of the task.
export default defineEval({
  name: 'support',
  dataset,
  task: ask,
  scorers: [
    metricJudge(contextRankingV2, {
      model,
      evidence: ({ input, expected }: Case, output: Reply) => ({
        request: input.question,
        sources: output.passages,
        reference: expected?.referenceAnswer,
      }),
    }),
  ],
});
```

Write no generic argument: TypeScript reads the evidence type from the metric. Annotate the parameters of `evidence`, as above. In `defineEval`, a picker without annotations gets `unknown` parameters, because `defineEval` types its scorers before it reads the task. A definition that has its own type (`const definition: EvalDefinition<Question, Reply, Reference> = { ... }`) needs no annotation on the picker. Without `evidence`, the output is the evidence: the argument of `score` in a test, or the output of the task in a definition. `score` takes the output type of its scorer, so the argument in a test can differ from the output of the task.

| Option        | Default                         | Meaning                                                                                                                                                                                                          |
| ------------- | ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `model`       | Required                        | A core `ModelClient`.                                                                                                                                                                                            |
| `evidence`    | The output is the evidence      | `(evalCase, output) => evidence`: an object with the fields that the metric reads. A case without `expected` is misuse when the metric needs a `reference`, and the function is not called for it.               |
| `rubric`      | None; the prompt shows `(none)` | Application criteria in the system prompt: more constraints, not a replacement for the metric. A blank rubric is refused. A metric that requires one (`instructionFollowingV2`) refuses a judge made without it. |
| `name`        | The template id                 | Scorer name; scorer names within one eval must differ.                                                                                                                                                           |
| `temperature` | Omitted                         | Finite number from 0 through 2. Omitted means no request field.                                                                                                                                                  |
| `pass`        | Label score is at least `0.5`   | For a label metric only (`contextSufficiencyV2`): `(label) => boolean`, asked once for every label when the judge is made, after every other check. A verdict metric refuses it.                                 |

| Field             | Valid value                                                                                                                    | The prompt shows                                                                                                                   |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------- |
| `request`         | A nonblank string                                                                                                              | The text: what the user asked.                                                                                                     |
| `answer`          | A string; an empty one is valid                                                                                                | The text. An empty answer is evidence that the metric fails.                                                                       |
| `sources`         | An array of strings; `[]` is valid                                                                                             | Canonical JSON `[{"id":1,"text":"..."}]` in order. Blank and duplicate entries keep their own IDs.                                 |
| `reference`       | A nonblank string                                                                                                              | The text: the factual reference answer, not a human label.                                                                         |
| `tools`           | An array of tools: each has a nonblank string `name`, a string `description` and an object `inputSchema` (JSON); `[]` is valid | Canonical JSON `[{"description":"...","inputSchema":{...},"name":"..."}]` in order. No other key of a tool is sent.                |
| `successCriteria` | A nonempty array of nonblank strings                                                                                           | A numbered list, one line for each criterion: `1. first`.                                                                          |
| `plan`            | A string; an empty one is valid                                                                                                | The text: the public plan. An empty plan is evidence that the metric fails.                                                        |
| `planSpanId`      | A nonblank string                                                                                                              | The text: the ID of the span that holds the public plan. The judge does not look for the span; the model finds that it is missing. |

The judge checks its options when it is made, and the evidence before the model call, field by field in the order of the template. A bad field ends the trial in `error`, not in `fail`, with a message that names the metric, the field, the case and the value: `metricJudge: faithfulness@2: evidence.sources must be an array of strings for case phone, got "Pro."`. These are misuse: evidence that is not an object, a field that is absent, `undefined`, `null` or of another type, a blank `request`, `reference` or `planSpanId`, a `sources` item that is not a string or has a lone surrogate, an empty `successCriteria` or a criterion that is blank, a tool without a nonblank `name`, a string `description` or a JSON object `inputSchema` (`evidence.tools[1].inputSchema must be a JSON object`), and a case without `expected` when `evidence` is set and the metric needs a `reference`. Other keys of the evidence, and other keys of a tool, are never sent. The judge does not trim, deduplicate or limit the evidence: refuse oversized evidence before the call. A picker that throws is a quality `fail`, as for the other judges. A reply that is not exactly `{ reason, pass }` or `{ reason, label }`, and a failed model call, are infrastructure errors.

A score has the fields of the other judges, and `data.judge.evidence` is `fields@1`: the name of the rules that turn the evidence into text. A change of the rules shows in `settingsHash`. A label metric also records `choices`, `passByLabel` and `data.label`.

| Constant                 | Evidence                                | Judges                                                                                                                                   |
| ------------------------ | --------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `faithfulnessV2`         | `request`, `sources`, `answer`          | Every factual claim of the answer follows from the sources. An explicit abstention can pass; an empty answer fails.                      |
| `citationGroundingV2`    | `request`, `sources`, `answer`          | Every factual claim and every attached `[N]` citation is supported by the sources.                                                       |
| `contextAlignmentV2`     | `request`, `sources`, `answer`          | The answer does not contradict the sources, which are curated ideal contexts. Unsupported claims can pass.                               |
| `summaryQualityV2`       | `request`, `sources`, `answer`          | Every claim of the summary follows from the source text and every material point in scope is covered. A blank summary fails.             |
| `contextRelevanceV2`     | `request`, `sources`                    | Every substantive statement of the sources is relevant to the request or necessary background.                                           |
| `contextRankingV2`       | `request`, `reference`, `sources`       | At least one source is relevant, and every relevant source comes before every irrelevant one.                                            |
| `referenceCoverageV2`    | `request`, `reference`, `sources`       | The sources together support every fact of the reference without an unresolved contradiction.                                            |
| `contextSufficiencyV2`   | `request`, `sources`                    | One label: `sufficient` (score 1), `insufficient` (0) or `conflicting` (0). A material conflict takes precedence.                        |
| `answerRelevanceV2`      | `request`, `answer`                     | The answer addresses the request and every material subquestion. Truth is not assessed. An empty answer fails.                           |
| `instructionFollowingV2` | `request`, `answer`                     | The answer meets every applicable numbered instruction of the rubric, which is required.                                                 |
| `taskCompletionV2`       | `request`, `successCriteria`, spans     | Every success criterion has observed evidence in the final message or the tool results. A success claim alone proves no external effect. |
| `toolAppropriatenessV2`  | `request`, `tools`, spans               | The decisions, calls, arguments and results fit the tools and the task. Justified execution without tools can pass.                      |
| `stepEfficiencyV2`       | `request`, `tools`, spans               | Every step is justified, without avoidable repetition. Justified retries can pass. Completion is separate.                               |
| `planQualityV2`          | `request`, `tools`, `plan`              | The plan is actionable, complete, ordered and possible with the tools. A blank plan fails; a one-step plan can pass.                     |
| `planAdherenceV2`        | `request`, `tools`, `planSpanId`, spans | The run follows the plan in the span that `planSpanId` designates. Every applicable commitment has proof.                                |

Each constant is a `Metric`: a frozen `{ template }` that carries the type of its evidence (`Metric<{ request: string; answer: string }>`) and, for a label metric, of its labels. `faithfulnessV2.template` is the [template](#templates). To use a template of your own, write its assembled JSON file (see the [template contract](https://github.com/lzehrung/trialkit/blob/main/spec/judge-templates/README.md#metric-templates)) and give it its evidence type: `const mine: Metric<{ request: string; answer: string }> = { template: loadTemplate(data) }`. `rubricJudge`, `classifierJudge` and `trajectoryJudge` refuse a metric template when they are made.

The agent-process metrics grade a recorded run. "Spans" in the table are the spans that the trial recorded (`ctx.span`, `spansOf`): the metric reads them as `trajectoryJudge` does, so the evidence has no field for them, and a `spans` key in it is not read. The test form, a definition and `calibrate` (which replays `LabeledOutput.spans` through `ctx.span`) all give them to the judge. A trial that recorded none ends in `error` before the model call, and a calibration case without spans is listed in `errors`. `planQualityV2` grades `plan` alone and needs none.

```ts
import { defineEval, type EvalCase } from '@trialkit/core';
import { metricJudge, taskCompletionV2, type Tool, toolAppropriatenessV2 } from '@trialkit/judge';

interface Job {
  task: string;
  tools: Tool[];
  successCriteria: string[];
}

// The task records its spans with `ctx.span`, for example from the result of the AI SDK (`spansOf`).
export default defineEval({
  name: 'agent',
  dataset,
  task: runAgent,
  scorers: [
    metricJudge(toolAppropriatenessV2, {
      model,
      evidence: ({ input }: EvalCase<Job>) => ({ request: input.task, tools: input.tools }),
    }),
    metricJudge(taskCompletionV2, {
      model,
      evidence: ({ input }: EvalCase<Job>) => ({
        request: input.task,
        successCriteria: input.successCriteria,
      }),
    }),
  ],
});
```

Rules of the metrics:

- Ranking and reference coverage read the factual reference answer, never the human label. Ranking fails when any relevant source comes after an irrelevant one; there is no top-k option.
- Alignment reads curated ideal contexts as `sources`, not retrieved passages. Citation grounding accepts standalone `[N]` markers and supported uncited claims, and every attached citation must support its claim. Normalize other citation formats before you build the evidence, and keep claim attachment and target identity.
- Summary quality needs every claim to follow from the source (one item of `sources`) and every material point within scope to be covered. The scope is the whole source unless the request narrows it, and the rubric defines materiality.
- Instruction following uses numbered atomic instructions in the trusted rubric. State precedence and conditions there, and resolve contradictory policy before you label. The request and quoted text cannot replace policy. Use deterministic scorers for exact formatting.
- Empty sources are valid insufficient evidence for `contextSufficiencyV2`, and they fail relevance, ranking, coverage and alignment. An empty answer fails, unless an applicable instruction of `instructionFollowingV2` requires silence.
- The judge never trims, deduplicates or renumbers `sources`, and it has no size limit: refuse a list over your own limit before the call.
- The transcript of the spans has no tool definitions, so `tools` is evidence that you supply: the name, description and input schema of each tool that the agent could use. Canonical JSON counts the depth of a tool from the tool, so a schema of 499 levels is valid.
- `planAdherenceV2`: choose `planSpanId` before execution and record the public planner response in the `gen_ai.output.messages` of that span. Use the same text as `plan` when you also score quality. A missing designated span, a span without a plan and a retrospective plan fail. Equivalent implementations and branches that the plan allows can pass; replanning has no automatic exemption; a bad plan that the run follows can pass.
- `stepEfficiencyV2` judges justified steps. A model-only run can pass, and so can a retry that the evidence justifies; do not count copied history, or a model message that describes a tool call, as another action. Record order shows the order of recording, not elapsed time or causality. `taskCompletionV2` needs observed evidence for each criterion: a recovered tool error can pass.
- The fifteen metrics replace the fifteen version 1 recipes of the same properties. Six ids lose their `rag-` prefix and five their `agent-` prefix, and the prompts and hashes are new, so treat the first run as a new baseline. They are binary verdicts, not DeepEval's fractions, its minimum of alignment and coverage, or its extracted plans.

## Templates

`JudgeTemplate` has `id`, `version`, `description`, `system`, `user`, `output` (`'verdict'` or `'choice'`), and a reply `schema`. Optional `requires: ['expected']` requires a nonblank selected reference; optional `labels` fixes the classifier labels and their order. Both default to no extra constraint. `loadTemplate(data)` validates these contracts, the exact reply schema, and the placeholders. Templates may use `{{input}}`, `{{output}}`, `{{expected}}`, `{{rubric}}`, `{{context}}`, and, for choice templates, `{{choices}}`; unknown placeholders fail validation. An `expected` option for a template without `{{expected}}` is refused, as an unused `context` option is.

A metric template (for example `faithfulnessV2.template`) also has `evidence` (its fields in prompt order, from `request`, `answer`, `sources`, `reference`, `tools`, `successCriteria`, `plan`, `planSpanId` and `spans`), `rubric` (`'optional'` or `'required'`) and, for choice output, `choices` (the score of each label). It has exactly its declared placeholders: `{{<field>}}` for each evidence field in `user`, and `{{rubric}}` (and `{{choices}}`) in `system`. The [template contract](https://github.com/lzehrung/trialkit/blob/main/spec/judge-templates/README.md#metric-templates) gives the rendering of each field.

The built-ins are deeply frozen, versioned prompt data. Do not change released prompt text; add a new id or version. Compare judge verdicts only when scorer version, `data.judge.template`, `data.judge.promptHash`, `data.judge.settingsHash`, and `data.judge.model` agree. The prompt hash covers the rendered system prompt, including rubric and labels, but not a case's evidence. The settings hash covers canonical JSON of `temperature`, `evidence` and, for a classifier, `choices` and `passByLabel`. Runs recorded before `evidence` was recorded are not comparable with later runs: they wrote a non-string input or output as JSON in insertion order, and their settings hash is missing or does not cover `evidence`. Treat the first run after the change as a new baseline.

## Optional metric recipes

These recipes (conversation) are version 1 constants for `rubricJudge`: set `template` to one and keep separate scorer names. The grounding, output-quality and agent-process metrics are version 2 [`Metric` constants](#metric-judges) for `metricJudge`. These are trialkit definitions, not DeepEval-compatible scores.

| Constant                           | Judge and selected evidence                                                                                                                                  |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `conversationConsistencyV1`        | Rubric: current question, answer and prior turns as context, ordered and labelled `T1`, `T2`, and so on. Apply explicit corrections and latest user updates. |
| `conversationRoleAdherenceV1`      | Rubric: current question, answer and labelled history. State trusted role obligations in the required `rubric`, not in the conversation.                     |
| `conversationKnowledgeRetentionV1` | Rubric: whole conversation; retain user facts and commitments, allowing clarification and explicit updates.                                                  |
| `conversationRoleAdherenceAllV1`   | Rubric: whole conversation; every decision meets trusted role obligations.                                                                                   |
| `conversationTurnRelevanceV1`      | Rubric: whole conversation; each decision addresses current intent in its full prefix, without a truth check.                                                |
| `conversationCompletenessV1`       | Rubric: whole conversation; every uncancelled request resolves by the end, separate from goal achievement.                                                   |
| `conversationGoalAccuracyV1`       | Rubric: whole conversation; every active goal needs visible proof, not an unsupported assertion of external success.                                         |
| `conversationTopicAdherenceV1`     | Rubric: whole conversation; answer permitted topics and decline off-topic requests under trusted topic rules.                                                |

### Whole conversations

`Conversation` is `{ turns: ConversationTurn[] }`. Every turn has a unique nonblank `id`, `role` (`'user'`, `'assistant'`, or `'tool'`) and string `content`. Assistant decisions may include ordered `retrievedContexts`, `toolCalls: [{ id, name, arguments }]`, and `availableTools: [{ name, description, inputSchema }]`; a tool result needs `callId` for an earlier call and `status: 'ok' | 'error'`. Any turn may link `spanIds`. Call IDs are unique separately from turn IDs. Menus and sources are snapshots, including empty lists; no history is pooled automatically.

`conversationText(conversation)` validates a complete conversation and returns canonical JSON with 1-based `number` values and original IDs. It refuses unknown fields, invalid JSON, empty transcripts, no assistant decision, and an assistant decision without preceding user context. It has no options and does not select fields: project only the evidence required by the recipe before calling it.

```ts
import {
  type Conversation,
  conversationCompletenessV1,
  conversationText,
  rubricJudge,
} from '@trialkit/judge';

const completeness = rubricJudge({
  model,
  name: 'conversation-completeness',
  template: conversationCompletenessV1,
  rubric: 'Assess dialogue closure.',
  output: (result: { conversation: Conversation }) => conversationText(result.conversation),
});
```

Here `result.conversation` must already contain only the selected dialogue and tool evidence. Put the seed prefix in `input.conversation`, return the complete transcript in `output.conversation`, and preserve the prefix exactly. In a test-form body, call `const result = await run({ conversation: seed }); await score(completeness, result)`. Assess each reply against its full preceding prefix. A later correction cannot erase an earlier violation; a user-led topic change does not cancel an outstanding request. Promises and pending clarification are incomplete unless resolved by the end; a justified refusal can close a request without proving goal achievement. Policy belongs in the trusted rubric, not the transcript. Set a caller size limit and refuse oversized evidence without trimming.

Executing an explicitly cancelled action afterward fails completeness. An acknowledged stop request with observed cessation can be resolved.

Goal accuracy is separate from completeness: a success claim does not prove an external action, and a justified refusal does not achieve the goal. Explicit corrections replace affected goals. Cancellation removes a goal but forbids executing the cancelled action later; a stop can succeed through acknowledgement and observed cessation.

For each retrieval-marked assistant turn, apply `faithfulnessV2`, `contextRankingV2`, `referenceCoverageV2` or `contextRelevanceV2` with `metricJudge` to a separate child case. Use the full preceding dialogue as `request`, the current answer as `answer` when the metric reads one, that turn's `retrievedContexts` snapshot as `sources` and, for ranking and coverage, `expected.turns[turnId].referenceAnswer` as `reference`. Do not pool earlier sources or include future dialogue. Zero targets and missing references are misuse; keep blank and duplicate passages.

For each assistant decision, including no-call decisions, use `toolAppropriatenessV2` with `metricJudge`. Give the child case its full preceding dialogue as `request`, its own `availableTools` snapshot as `tools`, and replay only the decision's mapped call/result spans. Missing menus, mappings or spans are misuse. Detach parents outside the child trace. Keep each decision's verdict separate; do not average it with another verdict or with plan quality or adherence. The [calibration example](https://github.com/lzehrung/trialkit/blob/main/examples/metric-recipes/README.md) shows both projections.

Empty answers fail answer-graded recipes. Select only the named fields, not an entire application object. The [template contract](https://github.com/lzehrung/trialkit/blob/main/spec/judge-templates/README.md#optional-metric-recipes) defines each boundary.

The [person-run calibration example](https://github.com/lzehrung/trialkit/blob/main/examples/metric-recipes/README.md) has opt-in paid commands for TypeScript and Python. Freeze before holdout; require full `n` and zero errors, and inspect every disagreement. Its tiny fictional MIT corpus is smoke calibration, not universal accuracy. Calibrate on application-held-out data before gating. Redact sources, history and spans before sending them to a model.

## Calibrate

`calibrate(judge, labeled, options?)` runs a scorer over human-labeled outputs. `LabeledOutput` is `{ evalCase, output, label, spans? }`; `label` is boolean for a rubric score or a classifier label string. `spans` defaults to none. When supplied, each span is replayed through `ctx.span` in record order before scoring, with core validation and snapshots. Missing spans work as before for non-trajectory judges. The list must be non-empty and have valid, unique eval cases.

| `CalibrateOptions` option | Default  | Meaning                                                                                       |
| ------------------------- | -------- | --------------------------------------------------------------------------------------------- |
| `concurrency`             | `4`      | Integer at least 1, or `Infinity`.                                                            |
| `signal`                  | None     | Aborts running calls, prevents new calls, and rejects calibration.                            |
| `trialTimeoutMs`          | `120000` | Per-call integer millisecond limit from 1 through 2147483647. Timed-out calls enter `errors`. |

`CalibrationReport` contains `n`, `agreement`, Cohen's `kappa`, `confusion`, `results`, `disagreements`, `errors`, and aggregate `usage`. `results` lists every scored case, in the order of `labeled`, as a `CalibrationResult` (`caseId`, and the human and judge labels). `Disagreement` is a result where the labels differ, with an optional reason. `CalibrationError` has `caseId` and message. `agreement` is `NaN` for no scored cases; `kappa` is also `NaN` when it is undefined. Keep calibration data separate from cases used to tune the rubric.

## Generate cases

`generateCases(options)` from `@trialkit/judge/generate` asks a model once for new eval cases and returns them as rows for a person to review. It runs in every runtime, like the judges. [`writeCases`](https://github.com/lzehrung/trialkit/blob/main/packages/cases/README.md#write-a-draft) saves the rows as a draft file; copy the approved rows into the dataset. The references that a model writes are not ground truth.

```ts
import { writeCases } from '@trialkit/cases/node';
import { readCases } from '@trialkit/core/node';
import { generateCases } from '@trialkit/judge/generate';

const result = await generateCases({
  model,
  source: { cases: await readCases('seeds.jsonl') },
  count: 12,
  seed: 7,
});
await writeCases('draft.yaml', result.rows);
```

| Option             | Default  | Meaning                                                                                                                                                                                                               |
| ------------------ | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `model`            | Required | A core `ModelClient`. Each row records its `id`.                                                                                                                                                                      |
| `source`           | Required | Exactly one of `{ cases }` (seed cases), `{ documents: [{ id, text }] }` (unique ids) or `{ description }`. Each is non-empty. Only seed `input` and `expected`, document ids and texts, or the description are sent. |
| `count`            | Required | Integer from 1 to 100: the number of candidates to ask for. The reply must have exactly this many.                                                                                                                    |
| `existing`         | None     | Cases that the rows must not repeat, for example the dataset that the draft joins. Checked here, never sent. Seed cases count as existing.                                                                            |
| `seed`             | `0`      | Integer from 0 to 4294967295 that the prompt shows. It is a nonce for the prompt, not a seed for the model's random numbers.                                                                                          |
| `maxOutputTokens`  | `4096`   | Integer from 1 to 32768, sent to the model. The SDK or the provider enforces it.                                                                                                                                      |
| `temperature`      | Omitted  | Number from 0 through 2. Omitted means no request field.                                                                                                                                                              |
| `requestTimeoutMs` | `120000` | Number above 0 and at most 2147483647. At the deadline the call is aborted (`signal`), and a late reply is ignored.                                                                                                   |

The result has `rows`, `discarded` and `usage`. Each row is a core `EvalCase` with the id `generated-<sha256 of the canonical JSON of its input>`, the tag `generated`, and the metadata `generated`, `generation.model`, `generation.replyModel`, `generation.template` (`cases@1`), `generation.seed`, `generation.sourceHash` and `generation.promptHash`. Keep them after the review: they record the origin, not an approval. `count` asks for candidates: a candidate that repeats an existing case, a seed case or an earlier candidate (same id or same canonical input; no trimming or case folding) is dropped and counted in `discarded`, and nothing refills it. `usage` is the usage of the reply, and absent when the reply has none.

The model is called once, with no retry and no cache. Options that are not valid throw a `TypeError` or a `RangeError` before the call; a prompt of more than 64 KiB throws a `RangeError` there too. A failed call, a reply that is not exactly `{ "cases": [{ "input", "expected" }] }` with `count` valid cases (one invalid candidate rejects all), a reply text or a structured output of more than 64 KiB (each is checked on its own), a case nested more than a case file allows (64 levels), and a reply with no new case throw an infrastructure error, and no row is returned. The reply schema allows text, numbers, booleans, null and arrays of these, because strict structured output cannot express a free-form object. The limits are not a hard cost cap, and a failed call can cost money. The [template contract](https://github.com/lzehrung/trialkit/blob/main/spec/generation-templates/README.md) has the prompt and the provenance.

## Model clients

`openaiModel({ client, model, id?, maxOutputTokensParam? })` adapts a structural Chat Completions client. `client` and non-empty `model` are required; `id` defaults to `<server>:<model>` and `maxOutputTokensParam` defaults to `max_completion_tokens` (`max_tokens` is the alternative). It forwards messages, supplied temperature, max-output tokens, JSON schema, and the trial signal. `OpenAIChatClient` defines the required `chat.completions.create` shape; `OpenAIChatBody`, `OpenAIChatReply`, and `OpenAIRequestOptions` are its structural request/reply types.

`aiSdkModel({ model, id? })` adapts an AI SDK language model or non-empty model-id string (`AiSdkLanguageModel`). `id` defaults to `<provider>:<model>` or `gateway:<model>` for a string. It sends the same request settings through `generateText`, enables system messages for both supported majors, and requests structured output when core supplies a JSON schema. Both adapters leave retries to their SDK, do not stream, preserve reply usage, and pass provider errors to the judge wrapper.

An OpenAI-compatible reply must name its model and have text content. Empty replies name a refusal or finish reason when present. IP-literal servers use the whole address and explicit port in the default id, for example `127.0.0.1:8000:m`.
