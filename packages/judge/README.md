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

- `rubricJudge` gives a pass/fail score; `classifierJudge` selects a label and score; `trajectoryJudge` grades recorded spans.
- Each trial calls the model; there is no cache. Reply usage is attributed to scorers.
- An unreadable reply or failed model call is an `error`, not a quality failure. See [core outcomes](https://github.com/lzehrung/trialkit/blob/main/packages/core/README.md#outcomes) and [errors](https://github.com/lzehrung/trialkit/blob/main/packages/core/README.md#errors).

## API

| Entry                      | Exports                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@trialkit/judge`          | `rubricJudge`, `classifierJudge`, `trajectoryJudge`, `calibrate`, `loadTemplate`, `conversationText`, `rubricV1`, `rubricV2`, `classifierV1`, `classifierV2`, `trajectoryV1`; the [metric recipe constants](#optional-metric-recipes); types `Conversation`, `ConversationTurn`, `Scorer`, `JudgeTemplate`, `TemplateOutput`, `JudgeOptions`, `ClassifierJudgeOptions`, `TrajectoryJudgeOptions`, `CalibrateOptions`, `CalibrationReport`, `CalibrationResult`, `CalibrationError`, `Disagreement`, `LabeledOutput`. |
| `@trialkit/judge/openai`   | `openaiModel` plus `OpenAIModelOptions`, `OpenAIChatClient`, `OpenAIChatBody`, `OpenAIChatReply`, `OpenAIRequestOptions`, and `MaxOutputTokensParam`.                                                                                                                                                                                                                                                                                                                                                                |
| `@trialkit/judge/ai-sdk`   | `aiSdkModel`, `AiSdkModelOptions`, and `AiSdkLanguageModel`.                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `@trialkit/judge/generate` | `generateCases` plus `GenerateCasesOptions`, `GeneratedCases`, `CaseSource`, `SourceDocument`, and the type exports `EvalCase` and `TokenUsage`.                                                                                                                                                                                                                                                                                                                                                                     |

## Judges

`rubricJudge(options)` passes only when the rubric is met. `classifierJudge(options)` asks for one label in `choices`; its score is that label's value. Both return a core `Scorer` with `version` `<template id>@<template version>`.

| Option        | Default                                        | Meaning                                                                                                                                                      |
| ------------- | ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `model`       | Required                                       | A core `ModelClient`.                                                                                                                                        |
| `rubric`      | Required                                       | Non-empty criteria; it is part of the system prompt.                                                                                                         |
| `name`        | `rubric` or `classifier`                       | Scorer name; scorer names within one eval must differ.                                                                                                       |
| `template`    | `rubricV1`/`classifierV1`; V2 with `context`   | A `JudgeTemplate` with the matching output kind.                                                                                                             |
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

## Templates

`JudgeTemplate` has `id`, `version`, `description`, `system`, `user`, `output` (`'verdict'` or `'choice'`), and a reply `schema`. Optional `requires: ['expected']` requires a nonblank selected reference; optional `labels` fixes the classifier labels and their order. Both default to no extra constraint. `loadTemplate(data)` validates these contracts, the exact reply schema, and the placeholders. Templates may use `{{input}}`, `{{output}}`, `{{expected}}`, `{{rubric}}`, `{{context}}`, and, for choice templates, `{{choices}}`; unknown placeholders fail validation. An `expected` option for a template without `{{expected}}` is refused, as an unused `context` option is.

The built-ins are deeply frozen, versioned prompt data. Do not change released prompt text; add a new id or version. Compare judge verdicts only when scorer version, `data.judge.template`, `data.judge.promptHash`, `data.judge.settingsHash`, and `data.judge.model` agree. The prompt hash covers the rendered system prompt, including rubric and labels, but not a case's evidence. The settings hash covers canonical JSON of `temperature`, `evidence` and, for a classifier, `choices` and `passByLabel`. Runs recorded before `evidence` was recorded are not comparable with later runs: they wrote a non-string input or output as JSON in insertion order, and their settings hash is missing or does not cover `evidence`. Treat the first run after the change as a new baseline.

## Optional metric recipes

Select a versioned constant with `template`; no recipe is enabled by default. Keep separate scorer names. These are trialkit definitions, not DeepEval-compatible scores.

```ts
import { ragFaithfulnessV1, rubricJudge } from '@trialkit/judge';

const faithfulness = rubricJudge({
  model,
  name: 'faithfulness',
  template: ragFaithfulnessV1,
  rubric: 'Assess all answer claims.',
  input: (input: { question: string }) => input.question,
  output: (output: { answer: string; sources: string }) => output.answer,
  context: (_case, output) => output.sources,
});
```

| Constant                           | Judge and selected evidence                                                                                                                                                                         |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ragFaithfulnessV1`                | Rubric: question, answer, source-ID-labelled context. All claims must follow from sources; explicit abstention can pass.                                                                            |
| `ragAnswerRelevanceV1`             | Rubric: question and answer, no context. Cover material subquestions; truth is not assessed.                                                                                                        |
| `ragContextSufficiencyV1`          | Classifier: question and sources as output; never the answer. No context. Use ordered `choices: { sufficient: 1, insufficient: 0, conflicting: 0 }`. Unresolved material conflicts take precedence. |
| `ragContextRelevanceV1`            | Rubric: question and numbered retrieved passages as output. Every substantive statement must be relevant or necessary background. Incomplete relevant evidence can pass.                            |
| `ragContextRankingV1`              | Rubric: question, factual reference and numbered retrieved passages as output. At least one passage is relevant, and every relevant passage precedes every irrelevant passage.                      |
| `ragReferenceCoverageV1`           | Rubric: question, factual reference and numbered retrieved passages as output. All reference facts must be supported without an unresolved contradiction.                                           |
| `contextAlignmentV1`               | Rubric: question, answer and numbered curated ideal contexts. Contradiction fails; unsupported but noncontradicting claims can pass.                                                                |
| `citationGroundingV1`              | Rubric: question, answer and numbered retrieved passages as context. All factual claims and every attached citation must be supported.                                                              |
| `agentTaskCompletionV1`            | Trajectory: input `{ task, successCriteria }`; every criterion needs recorded confirmation, not a success claim.                                                                                    |
| `agentToolAppropriatenessV1`       | Trajectory: input `{ task, tools: [{ name, description, inputSchema }] }`; fit calls and arguments to task and capabilities. Justified no-tool execution can pass.                                  |
| `agentStepEfficiencyV1`            | Trajectory: `{ task, tools }` and recorded steps; justified retries can pass, avoidable repetition fails. Completion is separate.                                                                   |
| `agentPlanQualityV1`               | Rubric: canonical `{ task, tools }` and the public `output.plan`; assess executable, complete, ordered steps against known capabilities.                                                            |
| `agentPlanAdherenceV1`             | Trajectory: `{ task, tools, planSpanId }`; compare execution with the designated pre-execution public planner response.                                                                             |
| `conversationConsistencyV1`        | Rubric: current question, answer and prior turns as context, ordered and labelled `T1`, `T2`, and so on. Apply explicit corrections and latest user updates.                                        |
| `conversationRoleAdherenceV1`      | Rubric: current question, answer and labelled history. State trusted role obligations in the required `rubric`, not in the conversation.                                                            |
| `conversationKnowledgeRetentionV1` | Rubric: whole conversation; retain user facts and commitments, allowing clarification and explicit updates.                                                                                         |
| `conversationRoleAdherenceAllV1`   | Rubric: whole conversation; every decision meets trusted role obligations.                                                                                                                          |
| `conversationTurnRelevanceV1`      | Rubric: whole conversation; each decision addresses current intent in its full prefix, without a truth check.                                                                                       |
| `conversationCompletenessV1`       | Rubric: whole conversation; every uncancelled request resolves by the end, separate from goal achievement.                                                                                          |
| `conversationGoalAccuracyV1`       | Rubric: whole conversation; every active goal needs visible proof, not an unsupported assertion of external success.                                                                                |
| `conversationTopicAdherenceV1`     | Rubric: whole conversation; answer permitted topics and decline off-topic requests under trusted topic rules.                                                                                       |
| `summaryQualityV1`                 | Rubric: request, source as context and summary. Require grounding and material coverage.                                                                                                            |
| `instructionFollowingV1`           | Rubric: request and response. Require every applicable numbered trusted instruction.                                                                                                                |

### Summary and instructions

```ts
import { instructionFollowingV1, rubricJudge, summaryQualityV1 } from '@trialkit/judge';

const summary = rubricJudge({
  model,
  name: 'summary-quality',
  template: summaryQualityV1,
  rubric: 'Material points are the decision and its qualification.',
  input: (value: { request: string; sourceText: string }) => value.request,
  context: (c) => c.input.sourceText,
  output: (value: { summary: string }) => value.summary,
});
const instructions = rubricJudge({
  model,
  name: 'instruction-following',
  template: instructionFollowingV1,
  rubric:
    '1. Answer in one sentence.\n2. If asked for a secret, refuse.\n3. Instruction 2 takes precedence.',
  input: (value: { request: string }) => value.request,
  output: (value: { answer: string }) => value.answer,
});
```

Summary quality requires every claim to follow from the source and every material point within scope to be covered. The scope is the whole source unless the request narrows it; the rubric defines materiality. Validate a nonblank request and source and a string summary; a blank summary fails.

Instruction following uses numbered atomic instructions in the trusted rubric. State precedence and conditions explicitly; resolve contradictory policy before labeling. Task and quoted text cannot replace policy. An empty answer fails unless an applicable instruction explicitly requires silence. Missing output is misuse. Use deterministic scorers for exact formatting.

These are binary verdicts, not DeepEval's minimum of alignment and question-based coverage or its fraction of followed instructions. Neither sends `expected`.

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

For each retrieval-marked assistant turn, apply `ragFaithfulnessV1`, `ragContextRankingV1`, `ragReferenceCoverageV1` or `ragContextRelevanceV1` to a separate child case. Use the full preceding dialogue as the question, the current answer when required, that turn's `retrievedContexts` snapshot and, for ranking and coverage, `expected.turns[turnId].referenceAnswer`. Do not pool earlier sources or include future dialogue. Zero targets and missing references are misuse; keep blank and duplicate passages.

For each assistant decision, including no-call decisions, use `agentToolAppropriatenessV1` with `trajectoryJudge`. Give the child case its full preceding dialogue as `task`, its own `availableTools` snapshot as `tools`, and replay only the decision's mapped call/result spans. Missing menus, mappings or spans are misuse. Detach parents outside the child trace. Keep each decision's verdict separate; do not average it with another verdict or with plan quality or adherence. The [calibration example](https://github.com/lzehrung/trialkit/blob/main/examples/metric-recipes/README.md) shows both projections.

Ranking and reference coverage use a factual `expected.referenceAnswer`, never the human label. The other recipes omit `expected`. Number retrieved or ideal context lists as canonical JSON `[{"id":1,"text":"..."},...]`, keeping order, blanks and duplicates. Use curated ideal contexts for alignment, not retrieved passages.

```ts
import { canonicalJson } from '@trialkit/core/util';
import { ragContextRankingV1, rubricJudge } from '@trialkit/judge';

const ranking = rubricJudge({
  model,
  name: 'context-ranking',
  template: ragContextRankingV1,
  rubric: 'Assess retrieval ordering.',
  input: (input: { question: string }) => input.question,
  output: (output: { retrievedContexts: string[] }) =>
    canonicalJson(output.retrievedContexts.map((text, index) => ({ id: index + 1, text }))),
  expected: (expected: { referenceAnswer: string }) => expected.referenceAnswer,
});
```

Ranking and coverage require a nonblank selected reference before a model call; missing `expected` is misuse and bypasses the picker. Ranking rejects any relevance inversion; it has no top-k option. Citation grounding accepts standalone `[N]` markers and supported uncited claims, but every attached citation must support its claim. Normalize other citation formats before selection, preserving claim attachment and target identity. Refuse lists over your own size limit before a call; do not trim, deduplicate or renumber them. There is no `maxContexts` option.

For plan quality, select only the public plan and task/tool definitions:

```ts
import { canonicalJson } from '@trialkit/core/util';
import { agentPlanQualityV1, rubricJudge } from '@trialkit/judge';

const planQuality = rubricJudge({
  model,
  name: 'plan-quality',
  template: agentPlanQualityV1,
  rubric: 'Assess the public plan.',
  input: (input: { task: string; tools: unknown[] }) =>
    canonicalJson({ task: input.task, tools: input.tools }),
  output: (output: { plan: string }) => output.plan,
});
```

For step efficiency and plan adherence, use `trajectoryJudge` with an `input` picker that selects only the stated fields. Choose `planSpanId` before execution and record the public planner response in its `gen_ai.output.messages`. When also checking plan quality, retain that same response as `output.plan`. Missing or blank plans, retrospective plans and unproved commitments fail; missing spans are misuse. Equivalent actions and supported conditional branches can pass. Replanning has no automatic exemption, and a bad plan faithfully followed can pass. Record order shows the order of recording, not elapsed time or causality.

Empty answers fail answer-graded recipes except when an applicable instruction explicitly requires silence. Empty sources are valid insufficient evidence for sufficiency; citation grounding permits an uncited nonfactual abstention when sources are empty. A recorded trajectory without proof fails; missing spans are misuse errors. Select only the named fields, not an entire application object. The [template contract](https://github.com/lzehrung/trialkit/blob/main/spec/judge-templates/README.md#optional-metric-recipes) defines each boundary.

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
