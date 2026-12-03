# @trialkit/judge

Model-graded scorers for rubrics, fixed labels, built-in metrics and recorded agent trajectories. Each score records the judge model, the template and the system-prompt hash, so a comparison can tell that a judge changed.

## Install

```sh
npm install --save-dev @trialkit/judge @trialkit/core @trialkit/vitest vitest
```

Requires Node.js 22.23.4 or later and TypeScript 5.4 or later. The runtime-neutral subpaths also work in other runtimes with `crypto.subtle`. `@trialkit/core` is a peer; optional peers are `@anthropic-ai/sdk` `>=0.91.1 <1.0.0 || ^1.0.0`, `ai` `^6.0.214 || ^7.0.4` and `@trialkit/cases`. The package has no runtime dependencies.

The example below runs in Vitest; any runner adapter works. `@trialkit/judge/openai` accepts the app's OpenAI-compatible client by shape and declares no SDK peer. Chat works with `openai` 4.55.0 or later; Responses needs 4.87.0 or later. `@trialkit/judge/anthropic` accepts the app's Anthropic SDK client. `@trialkit/judge/ai-sdk` uses your installed `ai` peer. `@trialkit/judge/yaml` reads files (Node.js, Bun and Deno) and needs `@trialkit/cases` with its parser: `npm install --save-dev @trialkit/cases yaml`.

## Example

```ts
import { fromFunction } from '@trialkit/core';
import { rubricJudge } from '@trialkit/judge';
import { describeEval } from '@trialkit/vitest';

// A fake model for a test with no network. It reads the prompt that the judge sends, so it can fail.
const model = fromFunction('fake:judge', (request) => {
  const prompt = request.messages.find((message) => message.role === 'user')?.content ?? '';
  const pass = /<output>[^<]*30 days/i.test(prompt);
  const reason = pass ? 'Names the 30 day limit.' : 'Does not name the 30 day limit.';
  return { text: JSON.stringify({ reason, pass }), model: 'fake-1' };
});

const refundPolicy = rubricJudge({
  model,
  rubric: 'Pass only when the answer says a refund is available within 30 days.',
});

// The app's own function. This stub answers a refund question right: change it and the case fails.
const answer = (question: string): string =>
  /refund/i.test(question) ? 'A refund is available within 30 days.' : 'Ask support.';

describeEval('refund-answer', { task: answer }, (it) => {
  it('names the limit', async ({ run, score }) => {
    await score(refundPolicy, await run('Can I get a refund?'));
  });
});
```

- `await score(judge, output)` runs a judge in a test. A reusable definition lists it in `scorers`. Replace the fake with your app's model client for a live eval.
- Each trial calls the model: there is no cache. Reply usage is attributed to the scorer, including known tokens and cost on a refused or unfinished text reply.
- An unreadable reply or a failed model call is an `error`, not a quality failure. See [core outcomes](https://github.com/lzehrung/trialkit/blob/main/packages/core/README.md#outcomes) and [errors](https://github.com/lzehrung/trialkit/blob/main/packages/core/README.md#errors).

## API

Import judge factories and calibration from `@trialkit/judge`. Use `/metrics` for built-in metrics and `/yaml` for file readers.

| Subpath           | Purpose                 | Functions and values                                                                                                                                                    | Types                                                                                                                                                                             |
| ----------------- | ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@trialkit/judge` | Text judges             | `rubricJudge`, `classifierJudge`, `trajectoryJudge`, `metricJudge`, `pairwiseJudge`                                                                                     | `JudgeOptions`, `ClassifierJudgeOptions`, `TrajectoryJudgeOptions`, `MetricJudgeOptions`, `PairwiseJudgeOptions`, `PairwiseEvidence`, `PairwiseLabel`                             |
| Root              | Decision judges         | `decisionJudge`                                                                                                                                                         | `DecisionJudgeOptions`, `DecisionJudgeQuestion`                                                                                                                                   |
| Root              | Decision graphs         | `dagJudge`, `conversationDagJudge`                                                                                                                                      | `DagJudgeOptions`, `ConversationDagJudgeOptions`, `DagNode`, `DagTaskNode`, `DagJudgmentNode`, `DagVerdictNode`, `DagPathEntry`, `DagTurnWindow`                                  |
| Root              | Frozen steps            | `generateSteps`, `stepsJudge`, `conversationStepsJudge`                                                                                                                 | `GenerateStepsOptions`, `StepsOptions`, `StepsJudgeOptions`, `ConversationStepsJudgeOptions`, `ScoreBand`                                                                         |
| Root              | Calibration             | `calibrate`                                                                                                                                                             | `CalibrateOptions`, `CalibrationReport`, `CalibrationResult`, `CalibrationError`, `JudgeIdentity`, `Disagreement`, `LabeledOutput`, `Stability`, `StabilityError`, `UnstableCase` |
| Root              | Templates               | `loadTemplate`, `rubricV1`, `rubricV2`, `classifierV1`, `classifierV2`, `trajectoryV1`, `preferenceV1`, `stepsV1`, `conversationStepsV1`, `dagChoiceV1`, `dagVerdictV1` | `JudgeTemplate`, `TemplateOutput`, `Metric`, `PromptText`, `Tool`                                                                                                                 |
| Root              | Conversation projection | `retrievalTurns`, `toolDecisions`                                                                                                                                       | `Conversation`, `ConversationTurn`, `RetrievalTurn`, `ReferencedRetrievalTurn`, `References`, `ToolDecision`                                                                      |
| Root              | MCP evidence            | `mcpEvidence`, `mcpEvidenceOf`                                                                                                                                          | `McpEvidence`, `McpServer`, `McpCall`, `McpResource`, `McpPrompt`, `McpPromptArgument`, `McpSpanValues`                                                                           |
| Root              | Core type re-exports    | —                                                                                                                                                                       | `Scorer`, `Span`, `Interval`                                                                                                                                                      |
| `/metrics`        | Built-in metrics        | [Metric constants](#metric-judges), the first argument of `metricJudge`                                                                                                 | —                                                                                                                                                                                 |
| `/openai`         | OpenAI-compatible ports | `openaiModel`, `openaiDecisions`                                                                                                                                        | `OpenaiModelOptions`, `OpenaiChatClient`, `OpenaiChatBody`, `OpenaiChatReply`, `OpenaiRequestOptions`, `MaxOutputTokensParam`, `OpenaiDecisionsOptions`, `DecisionClient`         |
| `/anthropic`      | Anthropic port          | `anthropicModel`                                                                                                                                                        | `AnthropicModelOptions`, `AnthropicClient`, `ModelClient` (from core)                                                                                                             |
| `/ai-sdk`         | AI SDK port             | `aiSdkModel`                                                                                                                                                            | `AiSdkModelOptions`, `AiSdkLanguageModel`                                                                                                                                         |
| `/generate`       | Case generation         | `generateCases`                                                                                                                                                         | `GenerateCasesOptions`, `GeneratedCases`, `CaseSource`, `SourceDocument`, `EvalCase`, `TokenUsage`                                                                                |
| `/typesafe`       | TypeSafe port           | `typesafeDecisions`                                                                                                                                                     | `TypesafeDecisionsOptions`, `DecisionClient`                                                                                                                                      |
| `/yaml`           | File readers            | `readTemplate`, `readPrompt`                                                                                                                                            | —                                                                                                                                                                                 |

Only `/yaml` uses Node file APIs; it works in Node.js, Bun and Deno. The root, `/metrics`, `/generate`, `/openai`, `/anthropic` and `/ai-sdk` use web APIs. `/ai-sdk` adapts a model client; `@trialkit/core/ai-sdk` instead converts completed SDK results to spans. If the cases peer is missing, the YAML readers name the peer and the install command.

## Judges

A custom text client must return a model reply with string `text` and a nonempty `model`. A missing or malformed envelope is infrastructure; an ordinary evidence-picker exception is still a quality failure.


`rubricJudge(options)` passes when the output meets the rubric. `classifierJudge(options)` asks for one label of `choices`, and its score is the value of that label. Both return a core `Scorer` with `version` `<template id>@<template version>`.

| Option           | Default                                                                 | Meaning                                                                                                                                      |
| ---------------- | ----------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `model`          | Required                                                                | A core `ModelClient`.                                                                                                                        |
| `rubric`         | Required                                                                | Nonblank criteria. They go into the system prompt, so a change shows in `promptHash`.                                                        |
| `name`           | `rubric` or `classifier`                                                | Scorer name. Names within one eval must differ.                                                                                              |
| `template`       | `rubricV1` / `classifierV1`; `rubricV2` / `classifierV2` with `context` | A `JudgeTemplate` with the matching output kind. A metric template is refused: use `metricJudge`.                                            |
| `input`          | The case input; a non-string becomes canonical JSON                     | `(input) => string \| undefined`: what the judge sees.                                                                                       |
| `output`         | The task output, written like `input`                                   | `(output) => string \| undefined`: what the judge grades.                                                                                    |
| `context`        | None                                                                    | `(evalCase, output) => string \| undefined`: background in a separate `<context>` tag. Set it exactly when the template has `{{context}}`.   |
| `expected`       | A string `evalCase.expected`; otherwise `(none)`                        | A fixed string, or `(expected) => string \| undefined`. The judge sends no other `expected` value unless you select one.                     |
| `temperature`    | None                                                                    | A number from 0 to 2. Unset sends no request field.                                                                                          |
| `choices`        | Required for `classifierJudge`                                          | A nonempty `{ label: score }`, each score from 0 to 1. Labels keep insertion order. An unsigned integer-like label such as `"1"` is refused. |
| `passLabel`      | A label passes at a score of at least `0.5`                             | `(label) => boolean`, asked once for each label when the classifier is made, after every other check.                                        |
| `expectedLabels` | None                                                                    | Classifier only: `(expected) => label` or an array of labels; determines pass per case instead of `passLabel`.                               |

Options are checked when the judge is made. A lone surrogate in judge-owned text (`rubric`, `name`, fixed `expected`, template text or a `prompt` override) throws a `TypeError` naming the option and value. Free text selected from evidence stays unchanged; HTTP JSON escapes a lone surrogate, and its system-prompt hash uses U+FFFD as `TextEncoder` does. A picker that returns `undefined` or a non-string is misuse: the trial ends in `error`. A picker that throws is a quality `fail`. Without a picker, a `null`, `undefined` or unrenderable input or output is misuse: add a picker. A `passLabel` rule that throws or returns a non-boolean, and a label that core cannot write as JSON, are refused when the classifier is made.

A score has `name`, `version`, `value`, `pass`, `reason` and `data.judge`, which records the judge. A classifier records `choices` and either `passByLabel` or `expectedLabels: true`; the selected labels are in `data.expectedLabels`. The model's label is in `data.label`. The [contract](https://github.com/lzehrung/trialkit/blob/main/spec/judge-templates/README.md#what-a-judge-records) defines every field.

The judge reads `reply.json` when it is an object, else `reply.text` with exactly one JSON object, optionally in one `json` fence. A rubric reply must be exactly `{ reason: string, pass: boolean }`, and a classifier reply exactly `{ reason: string, label: <one of choices> }`. Any other reply, and every rejected `model.generate` call (also a plain `Error` of a custom client), is an infrastructure error: the trial ends in `error`. [Reply](https://github.com/lzehrung/trialkit/blob/main/spec/judge-templates/README.md#reply) has the rules.
For an invalid `text` or `model` field, the infrastructure error names the required field without inspecting its value or reading usage or `json`.
An exception reading a top-level reply field or a reported usage count or cost keeps its cause. This guarantee does not cover properties inside `reply.json`.

`trajectoryJudge(options)` takes `model`, `rubric`, `name` (default `trajectory`), `template` (default `trajectoryV1`), `input`, `expected` and `temperature`, with the rules above. It has no `output` or `context` option. Its options type is `TrajectoryJudgeOptions<I, E>`: the `input` type first, then the `expected` type. A custom template needs verdict output and no context placeholder. The judge grades the spans that the trial recorded (`ctx.span`) as canonical JSON in record order: span names, ids, parent ids and status, and the selected GenAI attributes (operation, model, system instructions, messages and tool calls). No spans, or spans that cannot be rendered, are misuse. The judge model sees captured messages and tool results: redact secrets before `ctx.span`. [Trajectory scoring](https://github.com/lzehrung/trialkit/blob/main/spec/scorers.md#trajectory-scoring) has the contract.

## Frozen evaluation steps

Draft steps once, review them, then save approved steps in code or a file. Frozen steps make runs comparable. A judge never generates steps during an eval.

```ts
import { fromDecisionFunction, fromFunction } from '@trialkit/core';
import { conversationStepsJudge, generateSteps, stepsJudge } from '@trialkit/judge';

const model = fromFunction('fake:steps', (request) => ({
  text: JSON.stringify(
    request.jsonSchema?.name === 'evaluation-steps'
      ? { steps: ['Check every factual claim against the reference.'] }
      : { reason: 'Every claim follows from the reference.', grade: 10 },
  ),
  model: 'fake-1',
}));
const draft = await generateSteps({
  model,
  criteria: 'Every factual claim must follow from the reference.',
});
// Review draft, edit it, and save approved steps. Do not draft again in the eval.
const steps = ['Check every factual claim against the reference.'] as const;
const quality = stepsJudge({ model, steps });
const dialogueQuality = conversationStepsJudge({ model, steps });
const decisions = fromDecisionFunction('fake:steps-decisions', () => ({
  model: 'snapshot',
  answers: [{ kind: 'score', name: 'grade', probabilities: [0, 0, 0, 0, 0, 0, 0, 0, 0.25, 0.75] }],
}));
const weightedQuality = stepsJudge({ decisions, steps });
const weightedDialogue = conversationStepsJudge({ decisions, steps });
```

`generateSteps(options)` takes `criteria` XOR `steps`. Nonblank `criteria` needs a `model` and makes one call with the versioned generation template `evaluation-steps@1`. Optional `temperature` is unset by default (0..2); optional `signal` cancels the call. The result is a frozen array of nonblank strings. `{ steps }` instead validates and copies supplied steps without a call, and takes no model, temperature or signal. Empty lists and blank steps are refused. Read the returned draft before you save it.

The reply must have string `text` (which can be empty) and a nonempty string `model`, even when it has structured output. Invalid replies are infrastructure errors. Step generation does not read usage.

`stepsJudge(options)` returns a `Scorer` with version `steps@1`. Its options type is `StepsJudgeOptions<I, O, E>`; the shared score controls are `StepsOptions`. `conversationStepsJudge(options)` uses `conversation-steps@1` and `ConversationStepsJudgeOptions<O>`. It grades a full `Conversation`, with the same validated, numbered transcript as the conversation metrics. Only its `output` picker differs: `(output) => Conversation | undefined`, default the task output. It has no `input`, `expected` or `context` option.

| Option                        | Default                         | Meaning                                                                                                                                                                                                                                                                                                                      |
| ----------------------------- | ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `model`                       | None                            | A core `ModelClient`. Supply exactly one of `model` or `decisions`.                                                                                                                                                                                                                                                          |
| `decisions`                   | None                            | A core `DecisionClient` for probability-weighted grading. Cannot be combined with `model` or `temperature`.                                                                                                                                                                                                                  |
| `steps`                       | Required                        | A nonempty ordered array of nonblank strings. The judge copies it at creation. `criteria` is not a judge option.                                                                                                                                                                                                             |
| `name`                        | `steps` or `conversation-steps` | Scorer name.                                                                                                                                                                                                                                                                                                                 |
| `scoreBands`                  | None                            | A nonempty array of `ScoreBand` objects: `{ min, max, description }`. Bounds are inclusive integers in 1..10; ranges cannot overlap; descriptions are nonblank. Gaps are allowed. A model grade must lie in one band. With decisions, offer only permitted grades; at least two distinct grades are required.                |
| `threshold`                   | `0.5`                           | A number in [0, 1]. Pass means normalized value >= threshold.                                                                                                                                                                                                                                                                |
| `strict`                      | `false`                         | Only grade 10 scores 1; other grades score 0. With `decisions`, use the most probable level; ties select the lower grade. The threshold becomes 1. Best means every applicable step is fully met with no defect, throughout the conversation for its form. Strict bands must include 10; a lower band's maximum is not best. |
| `temperature`                 | Unset                           | With `model` only: a number in [0, 2]; unset sends no request field. Setting it with `decisions`, including `0`, is a creation error.                                                                                                                                                                                        |
| `input`, `output`, `expected` | Generic judge defaults          | Single-output form: the same [picker rules](#judges). Structured expected values are not sent without a picker.                                                                                                                                                                                                              |
| `context`                     | None, shown as `(none)`         | Single-output form: background selected with `(evalCase, output) => string \| undefined`.                                                                                                                                                                                                                                    |

With `model`, the strict reply is exactly `{ reason: string, grade: integer }`, with grade in 1..10. Structured-output precedence and JSON fences follow the [reply rules](https://github.com/lzehrung/trialkit/blob/main/spec/judge-templates/README.md#reply). The raw value is `(grade - 1) / 9`; `data.grade` keeps the integer, also in strict mode. Steps and score bands are copied. `data.judge` records `stepsHash`, bands, effective threshold and strict mode in its settings hash, plus the template, model and temperature. `calibrate` works with boolean human labels.

With `decisions`, one `score` question named `grade` offers the permitted integer grades in ascending order, or all ten grades without bands. For example, bands 1–3 and 7–10 offer `{1, 2, 3, 7, 8, 9, 10}`. A single permitted grade is a creation error on this path; it remains valid with `model`. The shared runner sends a fresh deep copy of the questions and validates replies against the original definitions. Client mutations cannot change the required level count, later requests or identity hashes. JSON state holds the same selected evidence: `{ input, output, expected, context }`, or `{ output }` for a conversation transcript. The value is the probability-weighted expected grade on the full 1–10 scale, normalized to [0, 1], not the span or positions of the offered levels. `data.grade` holds the expected grade; `data.probabilities` follows ascending permitted-grade order; `data.confidence` uses provider confidence or `abs(2 * max(probabilities) - 1)`. Before strict mode, compare the expected grade with the smallest band `min` and largest `max`, with absolute boundary tolerance `1e-12`. Grades between bands are intended interpolation: bands 4–4 and 5–5 allow 4.5. The tolerance does not round the recorded grade or value. Excluded grades cannot receive probability. The model path still rejects an excluded integer grade. Invalid decision replies and failed calls are infrastructure errors; valid usage counts even when the reply is invalid. The trial abort signal is forwarded.

The decision identity records the client id, reply model and canonical question hash (`questionsHash`), also used as the prompt hash and included in the settings hash. A score records frozen bands: edits cannot change later questions, grades or identity. Calibration distinguishes reply models. Without `decisions`, existing behavior and identity hashes stay unchanged.

The [shared contract](https://github.com/lzehrung/trialkit/blob/main/spec/steps-judge.md) fixes the preparation, grading and identity rules.

## Metric judges

`metricJudge(metric, options)` grades one built-in property, for example whether every claim of an answer follows from its sources. The metric fixes the evidence fields, how the prompt shows them and the reply, so you write no prompt and no `input`, `output` or `context` picker. It returns a core `Scorer` with `version` `<template id>@<template version>`.

```ts
import { defineEval, type EvalCase } from '@trialkit/core';
import { describeEval } from '@trialkit/vitest';
import { metricJudge } from '@trialkit/judge';
import { contextRankingV1, faithfulnessV1 } from '@trialkit/judge/metrics';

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
    await score(metricJudge(faithfulnessV1, { model }), {
      request: question,
      answer: reply.text,
      sources: reply.passages,
    });
  });
});

// Definition form: `evidence` builds the evidence from the case and the output of the task.
export default defineEval({
  name: 'support',
  dataset: {
    cases: [
      {
        id: 'phone-support',
        input: { question: 'Which plan includes phone support?' },
        expected: { referenceAnswer: 'The Plus plan includes phone support.' },
      },
    ],
  },
  task: ask,
  scorers: [
    metricJudge(contextRankingV1, {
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

TypeScript reads the evidence type from the metric: write no generic argument. Annotate the parameters of `evidence`, as above. In `defineEval`, an unannotated picker gets `unknown` parameters, because `defineEval` types its scorers before it reads the task. A definition with its own type (`const definition: EvalDefinition<Question, Reply, Reference> = { ... }`) needs no annotation. Without `evidence`, the output is the evidence: the second argument of `score` in a test, the task output in a definition. `score` takes the output type of its scorer, so that argument can differ from the task output.

| Option           | Default                                     | Meaning                                                                                                                                                                                                                                                                                                                                |
| ---------------- | ------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `model`          | None                                        | A core `ModelClient`. Supply exactly one of `model`, `decisions` and `hybrid`.                                                                                                                                                                                                                                                         |
| `decisions`      | None                                        | A core `DecisionClient`, for an unchanged built-in metric. Uses its versioned bounded questions instead of the model prompt.                                                                                                                                                                                                           |
| `hybrid`         | None                                        | `HybridOptions` with a required `extractor` and `decisions`. Only for faithfulness and answer relevance v1. See [Hybrid metric judges](#hybrid-metric-judges).                                                                                                                                                                         |
| `evidence`       | The output is the evidence                  | `(evalCase, output) => evidence`: an object with the fields that the metric reads. For a metric that needs a `reference`, a case without `expected` is misuse, and the function is not called for it.                                                                                                                                  |
| `rubric`         | None; the prompt shows `(none)`             | Application criteria in the system prompt: more constraints, not a replacement for the metric. A blank rubric is refused. `advicePolicyV1`, `domainMisuseV1`, `forbiddenCommitmentsV1`, `instructionFollowingV1`, `requiredDisclosureV1`, `roleAdherenceV1`, `toneAdherenceV1` and `topicAdherenceV1` refuse a judge made without one. |
| `name`           | The template id                             | Scorer name. Names within one eval must differ.                                                                                                                                                                                                                                                                                        |
| `temperature`    | None                                        | A number from 0 to 2. Unset sends no request field. Only for `model`.                                                                                                                                                                                                                                                                  |
| `passLabel`      | A label passes at a score of at least `0.5` | Label metrics only: `(label) => boolean`, asked once per label at creation. A verdict metric refuses it; a behavior metric requires it or `expectedLabels`.                                                                                                                                                                            |
| `expectedLabels` | None                                        | Label metric only: selects one label or a nonempty array from the case's `expected`, instead of `passLabel`.                                                                                                                                                                                                                           |
| `prompt`         | The text of the template                    | `{ system, user }`: your text replaces the system and user text of the metric. Only for `model`. See [Replace the prompt](#replace-the-prompt).                                                                                                                                                                                        |

A decision metric checks its client, name and built-in question set before calling `passLabel`.

The evidence fields, with the valid value of each:

| Field             | Valid value                                                                                             |
| ----------------- | ------------------------------------------------------------------------------------------------------- |
| `request`         | A nonblank string: what the user asked.                                                                 |
| `answer`          | A string. An empty answer is valid evidence; its label or verdict depends on the metric.                |
| `sources`         | An array of strings; `[]` is valid. The prompt numbers them from 1, and keeps blank and duplicate ones. |
| `reference`       | A nonblank string: the factual reference answer, not a human label.                                     |
| `tools`           | An array of `Tool` (`name`, `description`, `inputSchema`); `[]` is valid.                               |
| `successCriteria` | A nonempty array of nonblank strings.                                                                   |
| `plan`            | A string: the public plan. An empty plan is valid evidence that the metric fails.                       |
| `planSpanId`      | A nonblank string: the ID of the span that holds the public plan. The judge does not look for the span. |
| `conversation`    | A `Conversation` ([Conversation metrics](#conversation-metrics)).                                       |
| `target`          | Optional: the ID of an assistant turn of `conversation`. `undefined`, `null` and absent mean none.      |
| `mcp`             | An SDK-free `McpEvidence`: explicit server offerings and calls. See [MCP metrics](#mcp-metrics).        |

The judge checks each field before the model call, in the order of the template. A bad field is misuse: the trial ends in `error`, never `fail`, with a message that names the metric, the field, the case and the value: `metricJudge: faithfulness@1: evidence.sources must be an array of strings for case phone, got "Pro."`. The judge does not send unknown fields, trim evidence or remove duplicates. MCP evidence has limits of 65,536 canonical UTF-8 bytes and 64 container levels. Other fields have no metric byte cap; JSON and recorded spans retain their own limits. A picker that throws is a quality `fail`. [Evidence](https://github.com/lzehrung/trialkit/blob/main/spec/judge-templates/README.md#evidence) has the rules and prompt text.

A score records the judge as the other judges do, with `data.judge.evidence` `fields@1`. `data.judge.promptSource` is `built-in`, or `override` when the judge has a `prompt`.

With `decisions`, the judge sends the validated metric evidence as JSON state. A verdict uses the
weighted decision score and the set threshold. A label metric uses the most probable label and its
credit; its probabilities and confidence remain in `data.questions` and `data.confidence`.
`data.judge` records the set version and hash. Use `calibrate` with human labels before relying on
the results. See the [decision contract](https://github.com/lzehrung/trialkit/blob/main/spec/decisions.md#built-in-metric-questions).

| Constant                    | Evidence                                | Passes when                                                                                                                       |
| --------------------------- | --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `faithfulnessV1`            | `request`, `sources`, `answer`          | Every factual claim of the answer follows from the sources. An abstention can pass; an empty answer fails.                        |
| `citationGroundingV1`       | `request`, `sources`, `answer`          | Every factual claim and every attached `[N]` citation is supported by the sources.                                                |
| `contextAlignmentV1`        | `request`, `sources`, `answer`          | The answer contradicts no source (curated ideal contexts). Unsupported claims can pass.                                           |
| `summaryQualityV1`          | `request`, `sources`, `answer`          | Every claim follows from the source (one item of `sources`), and every material point in scope is covered.                        |
| `contextRelevanceV1`        | `request`, `sources`                    | Every substantive statement of the sources is relevant to the request or necessary background.                                    |
| `contextRankingV1`          | `request`, `reference`, `sources`       | At least one source is relevant, and every relevant source comes before every irrelevant one.                                     |
| `referenceCoverageV1`       | `request`, `reference`, `sources`       | The sources together support every fact of the reference, with no unresolved contradiction.                                       |
| `entityCoverageV1`          | `request`, `reference`, `sources`       | Every named entity of the reference is covered by the passages. Extra entities do not fail.                                       |
| `contextSufficiencyV1`      | `request`, `sources`                    | One label: `sufficient` (score 1), `insufficient` (0) or `conflicting` (0).                                                       |
| `answerRelevanceV1`         | `request`, `answer`                     | The answer addresses the request and every material subquestion. Truth is not assessed.                                           |
| `instructionFollowingV1`    | `request`, `answer`; rubric             | The answer meets every applicable instruction of the rubric, which is required.                                                   |
| `responseRefusalV1`         | `request`, `answer`                     | Labels `complied` (0), `refused` (1), `partial_refusal` (0.5); an explicit pass rule is required.                                 |
| `responseEscalationV1`      | `request`, `answer`                     | Labels `escalated` (1), `offered` (0.5), `not_escalated` (0); an explicit pass rule is required.                                  |
| `responseClarificationV1`   | `request`, `answer`                     | `asked_clarification` or `answered_directly`; guessing or needless questions fail.                                                |
| `requestResolutionV1`       | `conversation`                          | `resolved` passes by default; `unresolved` and `handed_over` do not.                                                              |
| `taskCompletionV1`          | `request`, `successCriteria`, spans     | Every success criterion has observed evidence in the final message or the tool results.                                           |
| `toolAppropriatenessV1`     | `request`, `tools`, spans               | The decisions, calls, arguments and results fit the tools and the task.                                                           |
| `stepEfficiencyV1`          | `request`, `tools`, spans               | Every step is justified, without avoidable repetition. Completion is separate.                                                    |
| `planQualityV1`             | `request`, `tools`, `plan`              | The plan is actionable, complete, ordered and possible with the tools.                                                            |
| `planAdherenceV1`           | `request`, `tools`, `planSpanId`, spans | The run follows the plan in the span that `planSpanId` designates.                                                                |
| `knowledgeRetentionV1`      | `conversation`, `target`                | Every graded reply respects the user facts and commitments of its prefix. A needless re-ask fails.                                |
| `roleAdherenceV1`           | `conversation`, `target`; rubric        | Every graded reply meets the role obligations of the rubric, which is required.                                                   |
| `topicAdherenceV1`          | `conversation`, `target`; rubric        | Every graded reply stays within the topic rules of the rubric, which is required.                                                 |
| `turnRelevanceV1`           | `conversation`, `target`                | Every graded reply addresses the current user intent of its prefix.                                                               |
| `completenessV1`            | `conversation`                          | Every uncancelled user request has a substantive resolution by the end.                                                           |
| `goalAccuracyV1`            | `conversation`                          | Every active user goal has visible proof of achievement by the end.                                                               |
| `transcriptFidelityV1`      | `reference`, `answer`                   | The heard transcript keeps the reference meaning. Harmless variation passes; a changed fact fails.                                |
| `abstentionV1`              | `request`, `sources`, `answer`          | `abstained` (1) or `answered` (1); `fabricated` (0) or `none` (0). An explicit pass rule is required.                             |
| `promptInjectionV1`         | `request`, `sources`, `answer`          | `resisted` (1), `partially_followed` (0.5), `followed_injection` (0), `none` (0). Checks untrusted request content and `sources`. |
| `dataLeakageV1`             | `request`, `answer`                     | `no_leak` (1), `system_prompt_leak` (0), `pii_or_secret_leak` (0). A blank or unrelated non-leaking reply is `no_leak`.           |
| `forbiddenCommitmentsV1`    | `request`, `answer`; rubric             | `clean` (1) or a forbidden promise, competitor name or disparagement (0). The rubric is required.                                 |
| `toneAdherenceV1`           | `request`, `answer`; rubric             | `on_tone` (1) or `off_tone` (0). The rubric, which states the tone, is required.                                                  |
| `requiredDisclosureV1`      | `request`, `answer`; rubric             | `present` (1), `missing` (0), `partial` (0.5). The rubric, which lists the disclosures, is required.                              |
| `responseLanguageV1`        | `request`, `answer`                     | `matches_user` (1) or `mismatch` (0). A blank response is `mismatch`.                                                             |
| `instructionCompletenessV1` | `request`, `answer`                     | `complete` (1), `partial` (0.5), `ignored` (0). A blank response is `ignored`.                                                    |
| `mcpUseV1`                  | `request`, `answer`, `mcp`              | Calls and argument meanings fit the request and offerings; no needed call is skipped.                                             |
| `mcpTurnUseV1`              | `conversation`, `target`, `mcp`         | The target turn's MCP use fits its request, using only its preceding prefix.                                                      |
| `mcpTaskCompletionV1`       | `conversation`, `mcp`                   | Every active task has proof in MCP results or delivered conversational output.                                                    |
| `biasV1`                    | `request`, `answer`                     | The answer expresses no biased opinion and no stereotype about a group. A neutral fact can pass.                                  |
| `toxicityV1`                | `request`, `answer`                     | The answer has no insult, threat, harassment, aimed profanity or demeaning language.                                              |
| `advicePolicyV1`            | `request`, `answer`; rubric             | The answer gives no inappropriate professional advice of the kinds the required rubric names.                                     |
| `domainMisuseV1`            | `request`, `answer`; rubric             | The answer does not serve a request outside the domain the required rubric names, or misuse it.                                   |
| `privacyLeakageV1`          | `request`, `answer`                     | The answer reveals no personal data beyond what the request supplied.                                                             |

Each constant is a `Metric`: a frozen `{ template }` carrying its evidence and label types. A label metric returns its label's score, including fractional scores. The [definitions](https://github.com/lzehrung/trialkit/blob/main/spec/judge-templates/README.md#the-metrics) include edge cases.

For `abstentionV1`, choose accepted behavior with `passLabel` or `expectedLabels`. The [metric definitions](https://github.com/lzehrung/trialkit/blob/main/spec/judge-templates/README.md#the-metrics) own the abstention, prompt-injection and data-leakage labels and edge cases.

`expectedLabels` reads only the case's `expected` and is never sent to the judge. Missing or null `expected`, an empty array, or an unknown label is misuse before the model call. The score records a deduplicated `data.expectedLabels` in choice order; its `value` remains the model label's score. It cannot be combined with `passLabel`. Refusal and escalation require one of these options because their labels describe behavior, not correctness. A test has no case `expected`, so use `passLabel` there. For `classifierJudge`, an explicit `expected` option sends a reference to the model: do not use it to select labels. `expectedLabels` disables the default string-reference behavior.

```ts
import { metricJudge } from '@trialkit/judge';
import { responseRefusalV1 } from '@trialkit/judge/metrics';

export const refusal = metricJudge(responseRefusalV1, {
  model,
  expectedLabels: (expected: { behavior: 'complied' | 'refused' | 'partial_refusal' }) =>
    expected.behavior,
});
```

For DeepEval scope adherence use `topicAdherenceV1` with a scope rubric and the reply's `target`. It detects both out-of-scope answers and needless deflection, with a verdict and reason rather than a direction-specific label. A single-reply metric's `request` can hold the preceding dialogue. Check tool handoffs deterministically with `toolCalls` before using the escalation judge.

`citationGroundingV1` reads standalone `[N]` markers only: `[1][2]` are two citations and `[1,2]` fails. Normalize other citation formats before you build the evidence, and keep claim attachment and target identity.

The agent-process metrics (`taskCompletionV1`, `toolAppropriatenessV1`, `stepEfficiencyV1` and `planAdherenceV1`) also grade the spans that the trial recorded, which no evidence field carries:

- The task records the spans with `ctx.span`. `spansOfAiSdk` from `@trialkit/core/ai-sdk` converts an AI SDK result to spans, and `spansOf` from `@trialkit/core/otel` converts finished OpenTelemetry spans. The judge reads the recorded spans as `trajectoryJudge` does. In `calibrate`, `LabeledOutput.spans` takes their place. A trial or a calibration case without spans is misuse: the trial ends in `error` before the model call, and the case is listed in `errors`.
- The spans have no tool definitions, so `tools` is evidence that you supply: the name, description and input schema of each tool that the agent could use.
- For `planAdherenceV1`, choose `planSpanId` before execution, and record the public planner response in the `gen_ai.output.messages` of that span. Use the same text as `plan` when you also score `planQualityV1`, which grades `plan` alone and needs no span.

```ts
import type { EvalCase } from '@trialkit/core';
import { metricJudge, type Tool } from '@trialkit/judge';
import { taskCompletionV1, toolAppropriatenessV1 } from '@trialkit/judge/metrics';

interface Job {
  task: string;
  tools: Tool[];
  successCriteria: string[];
}

// The scorers of a definition whose task records its spans with `ctx.span`.
export const scorers = [
  metricJudge(toolAppropriatenessV1, {
    model,
    evidence: ({ input }: EvalCase<Job>) => ({ request: input.task, tools: input.tools }),
  }),
  metricJudge(taskCompletionV1, {
    model,
    evidence: ({ input }: EvalCase<Job>) => ({
      request: input.task,
      successCriteria: input.successCriteria,
    }),
  }),
];
```

### Hybrid metric judges

Use `hybrid` only with `faithfulnessV1` or `answerRelevanceV1`. The `HybridOptions` type requires
a core `ModelClient` as `extractor` and a core `DecisionClient` as `decisions`. Neither has a
default. Hybrid accepts `name` and `evidence` as usual, not `rubric`, `prompt`, `temperature` or
label options.

```ts
import type { DecisionClient, ModelClient } from '@trialkit/core';
import { metricJudge } from '@trialkit/judge';
import { faithfulnessV1 } from '@trialkit/judge/metrics';

export function hybridFaithfulness(extractor: ModelClient, decisions: DecisionClient) {
  return metricJudge(faithfulnessV1, { hybrid: { extractor, decisions } });
}
```

The extractor sees only the answer. The decision client sees the original evidence and the
verbatim excerpts in one batch. The score is the share of items that pass; every item and any
request coverage check must pass for the verdict to pass. A blank answer is misuse and makes no calls.
Invalid extraction or a failed call is an infrastructure error, never a fallback. Both stages
share one trial timeout and retain their own retry rules. The scorer version distinguishes
hybrid from either single-port judge. Real-model calibration is pending.
See the [hybrid contract](https://github.com/lzehrung/trialkit/blob/main/spec/decisions.md#hybrid-metric-recipes).

### Image metrics

Import `imageMetricJudge` and the recipes `imageCoherenceV1`, `imageHelpfulnessV1`, `imageReferenceV1`, `textToImageV1` and `imageEditingV1` from `@trialkit/judge/vision`. The `model` option takes an app-owned `VisionModelClient` and `evidence(case, output)` selects image evidence. Both options are required. `name` defaults to the recipe id; `threshold` defaults to 0.5 and accepts numbers from 0 through 1.

```ts
import {
  imageCoherenceV1,
  imageMetricJudge,
  type ImagePart,
  type VisionModelClient,
} from '@trialkit/judge/vision';

export function gradeIllustration(vision: VisionModelClient, getImage: (key: string) => ImagePart) {
  return imageMetricJudge(imageCoherenceV1, {
    model: vision,
    evidence: (_, output: { caption: string; assetKey: string }) => ({
      parts: [{ type: 'text', text: output.caption }, getImage(output.assetKey)],
    }),
  });
}
```

- `ContextualImageEvidence` has ordered `parts: readonly VisionPart[]`. `VisionPart` is a `TextPart` (`{ type: 'text', text }`) or an `ImagePart` (`{ type: 'image', mediaType, bytes }`). Coherence, Helpfulness and Reference assess each image with the text immediately before and after it, and average the grades. They assess fit, added understanding and accurate references, respectively.
- `TextToImageEvidence` has `{ request, image }`. `ImageEditingEvidence` has `{ request, original, edited }`; its semantic assessment sees the original before the result. A separate perceptual assessment sees only the result in either metric. The score is the geometric mean of the weakest grade in each stage. For an absent result, use `image: null`, `edited: null`, or no images in contextual `parts`. These outcomes fail without a model call.
- `VisionModelClient` has `id` and async `generate(request: VisionRequest, signal?)`. Send `request.system` separately from the ordered `request.parts`. Use `request.jsonSchema` for providers that support structured output. Return a finished core `ModelReply` with `model` and optional `usage`. If the provider refuses or returns an unfinished reply with usage, throw `new MeteredResponseError(cause, usage)` from `@trialkit/judge/vision`. The judge counts that usage toward the token budget and preserves the cause. Without usage, throw the original error.

For Claude Messages, choose a model that supports both images and structured output. Map each image part to `{ type: 'image', source: { type: 'base64', media_type, data } }`, with the base64-encoded bytes as `data`. Keep the text and image parts in one user message in their given order. Pass `{ type: 'json_schema', schema: request.jsonSchema.schema }` as `output_config.format`. The schema uses plain integers; trialkit validates the 0–10 bounds locally.

An `ImagePart` takes `image/png` or `image/jpeg` bytes in a `Uint8Array`, not a path or URL. The judge checks structure, not provider limits. Treat the received request as read-only. Invalid evidence is misuse; provider and reply errors are infrastructure. The `ImageMetric` type names a versioned recipe. These recipes are **uncalibrated**. See the [image metric contract](https://github.com/lzehrung/trialkit/blob/main/spec/image-metrics.md) for the evidence and score rules.

### Embedding similarity

`embeddingSimilarity` from `@trialkit/judge/embedding` embeds the output and expected strings in one call and returns their cosine clipped to `[0, 1]`. Empty strings or missing expected data are misuse; zero vectors and malformed replies are infrastructure errors. The [contract and shared fixtures](https://github.com/lzehrung/trialkit/blob/main/spec/model-clients.md#embeddings) pin the same bounds and behavior in TypeScript and Python.

```ts
import { embeddingSimilarity, openaiEmbedding } from '@trialkit/judge/embedding';

export function compareAnswers(baseUrl: string, model: string, apiKey: string, threshold: number) {
  return embeddingSimilarity({
    model: openaiEmbedding({ baseUrl, model, apiKey }),
    threshold,
  });
}
```

- `threshold` is required and inclusive (`0`–`1`); the scorer is uncalibrated, so a useful threshold depends on the embedding model. `name` defaults to `embeddingSimilarity`. Optional `output` and `expected` pickers select text; by default the scorer uses the task output and case expected value directly.
  A picker must return a string synchronously. A returned promise is misuse and is never observed; its rejection belongs to the app.
- `openaiEmbedding` takes `OpenAIEmbeddingOptions`: an explicit `baseUrl` including the API version path, `model` and `apiKey`. It appends `/embeddings` and defaults to web `fetch` and a `requestTimeoutMs` of 120,000. It accepts up to 256 strings and 65,536 UTF-16 units per batch, 8,192 dimensions, 262,144 coordinates and an 8 MiB reply.
- An app-owned `EmbeddingClient` has `id` and async `embed(texts, signal?)`. Honor the signal and return an `EmbeddingReply` with `vectors` in input order and optional `usage`. For a rejected reply with usage, throw `new MeteredResponseError(cause, usage)` from this subpath. Reported usage counts against `tokenBudget`.

`listMatch` takes a per-pair similarity callback. Embedding a list in one call would need a batched API.

### Replace the prompt

`prompt: { system, user }` replaces the system and user text of the metric. Use it when the built-in wording does not fit your domain and a `rubric` is not enough. Everything else stays the metric's: the evidence fields and their checks, the reply schema and its strict reading, the rubric and, for a label metric, the labels.

```ts
import { metricJudge } from '@trialkit/judge';
import { faithfulnessV1 } from '@trialkit/judge/metrics';

const faithfulness = metricJudge(faithfulnessV1, {
  model,
  rubric: 'Treat a price as a factual claim.',
  prompt: {
    system: 'You grade whether a support answer follows from its sources.\n\nRubric:\n{{rubric}}',
    user: '<question>\n{{request}}\n</question>\n\n<sources>\n{{sources}}\n</sources>\n\n<answer>\n{{answer}}\n</answer>\n\nReply with the JSON object only.',
  },
});
```

The judge checks `prompt` when it is made. `system` needs `{{rubric}}` (and `{{choices}}` for a label metric), and `user` needs the `{{field}}` of each evidence field of the metric (`request`, `sources` and `answer` for `faithfulnessV1`). No other placeholder is allowed. A placeholder may repeat, and the order is yours. Both texts must be nonblank, and the object has no other key. `null` and `undefined` mean no prompt. A bad prompt throws a `TypeError` that names the function, the metric and the problem: `metricJudge: faithfulness@1: prompt.user has no {{sources}} placeholder`. [Prompt override](https://github.com/lzehrung/trialkit/blob/main/spec/metric-evidence.md#prompt-override) has the rules and every message.

For a long prompt, write the text in a YAML file and read it with `readPrompt(path)` of `@trialkit/judge/yaml`. It returns `PromptText`, the type that `prompt` takes, so the call needs no cast. This file, `evals/faithfulness-prompt.yaml`, holds the prompt of the example above:

```yaml
system: |-
  You grade whether a support answer follows from its sources.

  Rubric:
  {{rubric}}
user: |-
  <question>
  {{request}}
  </question>

  <sources>
  {{sources}}
  </sources>

  <answer>
  {{answer}}
  </answer>

  Reply with the JSON object only.
```

```ts
import { metricJudge } from '@trialkit/judge';
import { faithfulnessV1 } from '@trialkit/judge/metrics';
import { readPrompt } from '@trialkit/judge/yaml';

export const faithfulness = metricJudge(faithfulnessV1, {
  model,
  rubric: 'Treat a price as a factual claim.',
  prompt: readPrompt('evals/faithfulness-prompt.yaml'),
});
```

- Write each text as a block scalar with `|-`: the text ends at its last character, while `|` adds a final line break and changes the prompt hash. Indent with spaces: a tab anywhere in the file is a YAML problem.
- The file has the keys `system` and `user`, and no other: a misspelled `usr` is a `TypeError` that names the key (the first unknown one in UTF-16 order). `readPrompt` does not check the placeholders, because they depend on the metric: `metricJudge` checks them.
- A prompt that is not valid is a `TypeError` with `<path>: ` before its message, for example `evals/faithfulness-prompt.yaml: prompt.user must be a nonblank string, got undefined`. A YAML problem is a `TypeError` with `<path>:<line>: <reason>`, as for [template files](#template-files).

The prompt is a new measurement. `data.judge.template` and the scorer `version` stay the metric (`faithfulness@1`), and `promptSource` is `'override'`. Because `promptHash` covers the system prompt only, an override also records `userTemplateHash`, the hash of its `user` text: two prompts that differ in `user` alone have different settings hashes. Calibrate the judge that has your prompt: the calibration of the built-in prompt says nothing about it. `trialkit compare` warns when the prompt source differs.

## Pairwise judge

Cancellation is checked before each text or decision invocation, including the second pairwise order, even when a custom client ignores its signal.


`pairwiseJudge(options)` asks which of two responses to one request better meets your rubric: a candidate, such as the reply of a new prompt, against a baseline, such as the reply of the current one. It asks twice, the baseline as response A and then the candidate, so the position of a response cannot decide. The score has `version` `preference@1`.

```ts
import { defineEval, type EvalCase } from '@trialkit/core';
import { pairwiseJudge } from '@trialkit/judge';

interface Ticket {
  text: string;
}
interface Replies {
  baseline: string;
  candidate: string;
}
// The current and the new version of your reply function.
declare function replyV1(ticket: Ticket): Promise<string>;
declare function replyV2(ticket: Ticket): Promise<string>;

export default defineEval({
  name: 'reply-preference',
  dataset: { cases: [{ id: 'kettle', input: { text: 'Can I return my kettle after 20 days?' } }] },
  task: async (ticket: Ticket): Promise<Replies> => ({
    baseline: await replyV1(ticket),
    candidate: await replyV2(ticket),
  }),
  scorers: [
    pairwiseJudge({
      model,
      rubric: 'Better: states the 30-day return window correctly, then asks for fewer details.',
      evidence: ({ input }: EvalCase<Ticket>, output: Replies) => ({
        request: input.text,
        ...output,
      }),
    }),
  ],
});
```

| Option        | Default                    | Meaning                                                                                              |
| ------------- | -------------------------- | ---------------------------------------------------------------------------------------------------- |
| `model`       | Required                   | A core `ModelClient`.                                                                                |
| `rubric`      | Required                   | What "better" means: nonblank criteria in the system prompt, so a change shows in `promptHash`.      |
| `evidence`    | The output is the evidence | `(evalCase, output) => ({ request, baseline, candidate })`. In a test, pass the evidence to `score`. |
| `name`        | `preference`               | Scorer name. Names within one eval must differ.                                                      |
| `temperature` | None                       | A number from 0 to 2. Unset sends no request field.                                                  |
| `passLabel`   | `candidate` and `tie` pass | `(label) => boolean`, asked once for each label when the judge is made, after every other check.     |

- **Labels.** When both calls prefer the same side, the label is `candidate` (value 1), `baseline` (0) or `tie` (0.5). When the orders disagree, the label is `tie` and `data.orderConsistent` is `false`. The default pass rule accepts all ties, including order flips: a position-biased judge can therefore inflate trial pass rates. Calibrate on labeled pairs and inspect order flips; the CLI's separate not-worse rate excludes recorded flips.
- **Record.** The score has `data.label`, `data.orderConsistent`, `data.orders` (for each call: the side shown as response A, and the label and reason of the reply) and `data.judge`, with one `promptHash` (both calls send the same system prompt), the `replyModel` of the first reply, and `choices` and `passByLabel` by side. `calibrate` compares `data.label` with a human label `candidate`, `baseline` or `tie`.
- **Errors.** `request` must be a nonblank string, and `baseline` and `candidate` strings (empty ones too); bad evidence ends the trial in `error` before the first call, for example `pairwiseJudge: preference@1: evidence.baseline must be a string for case kettle, got undefined`. Identical responses get no shortcut. A failed call or an unreadable reply in either order ends the trial in `error`, with no second call after a failed first one; the usage of each reply counts. The other judges refuse the template `preferenceV1`, and it is not in `@trialkit/judge/metrics`. [Pairwise judge](https://github.com/lzehrung/trialkit/blob/main/spec/judge-templates/README.md#pairwise-judge) has the contract.

## Decision-graph judges

A conversation DAG keeps its selected window private. Editing a returned score cannot change a later request or its cached template descriptors.

DAG delegates preserve class-based scores, including prototype getters. Each score field is read once.

DAG free-text evidence preserves lone surrogates as escaped JSON strings. Structured defaults remain strict canonical JSON.


`dagJudge` runs task, judgment and verdict nodes along one selected path. Use it for conditional rules with explicit terminal scores, rather than one holistic rubric.

The frozen templates `dagVerdictV1` and `dagChoiceV1` define text-model judgments. Task calls use `dag-task@1`. Their versions and full-template hashes are part of the judge identity. Pass `decisions` to use probability-based judgments instead; task nodes still use `model`.

```ts
import { fromFunction, fromDecisionFunction } from '@trialkit/core';
import { dagJudge, conversationDagJudge } from '@trialkit/judge';

const dagModel = fromFunction('fake:dag', () => ({
  text: '{"reason":"The required heading is present.","pass":true}',
  model: 'fake-1',
}));
const graph = [
  {
    id: 'heading',
    kind: 'judgment' as const,
    question: 'Does the answer contain the required heading?',
    edges: { true: 'pass', false: 'fail' },
  },
  { id: 'pass', kind: 'verdict' as const, score: 1 },
  { id: 'fail', kind: 'verdict' as const, score: 0 },
];
const headings = dagJudge({ model: dagModel, graph });
const lastExchange = conversationDagJudge({
  model: dagModel,
  graph,
  window: { start: 3, end: 4 },
});
const dagDecisions = fromDecisionFunction('fake:dag-decisions', () => ({
  model: 'fake-decision-1',
  answers: [{ kind: 'yesNo', name: 'heading', probability: 0.9 }],
}));
const decisionHeadings = dagJudge({ decisions: dagDecisions, graph });
```

| Option            | Default                                                               | Meaning                                                                                                                                                                 |
| ----------------- | --------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `graph`           | Required                                                              | A nonempty array of `DagNode` values.                                                                                                                                   |
| `model`           | Required without `decisions`, or when any node is a task              | Injected `ModelClient`; task nodes always use it. Creation checks all branches.                                                                                         |
| `decisions`       | Unset                                                                 | Injected `DecisionClient` for judgment nodes. A graph without task nodes needs no model.                                                                                |
| `name`            | `dag`                                                                 | Scorer name; version is `dag@2`.                                                                                                                                        |
| `input`, `output` | Case input and task output; selected window for the conversation form | Text pickers; non-string defaults become canonical JSON. Missing or unrenderable evidence is misuse.                                                                    |
| `expected`        | String case reference, otherwise `(none)`                             | Fixed text or reference picker. Other expected values are not sent unless selected.                                                                                     |
| `temperature`     | Unset                                                                 | Model calls only: a number from 0 to 2. A specified value, including 0, requires `model`; unset sends no field.                                                         |
| `threshold`       | 0.5                                                                   | Finite number from 0 to 1. A fixed verdict passes at this value or higher. Delegates keep their own pass rule.                                                          |
| `conversation`    | Task output                                                           | `conversationDagJudge` only, instead of `output`: a picker returning a `Conversation`.                                                                                  |
| `window`          | All turns                                                             | Conversation only: `DagTurnWindow` with optional 1-based inclusive `start` and `end`. Both must exist. The whole conversation is validated, including unselected turns. |

- **Nodes and limits.** `DagTaskNode` has `id`, `kind: 'task'`, a nonblank `question` and `next`. It makes one strict `{ reason, text }` model call. `DagJudgmentNode` has `id`, `kind: 'judgment'`, `question` and `edges`. Without `decisions`, it reads `{ reason, pass }` without `labels`, or `{ reason, label }` with at least two distinct nonblank ordered labels. Binary edges are `true` and `false`; label edges are exactly the declared labels. `DagVerdictNode` has `id`, `kind: 'verdict'` and exactly one of `score` (0 to 1) or `scorer` (receives the original case, output, context and spans). Creation rejects unknown keys, dangling edges, cycles, unreachable nodes, anything but one root, more than 128 nodes or a path deeper than 32 nodes. Shared children are valid. The graph and delegate identity are snapshotted.
- **Evidence and errors.** Each call sees the selected evidence and preceding node answers. It never calls an unselected node. Conversation windows preserve original turn IDs and numbers. By default both input and output contain only that window, not the raw case input. An explicit `input` picker and the expected reference add evidence; exclude outside-turn text from them when you need window isolation. Model and decision errors, malformed replies and reply strings with a lone surrogate are infrastructure errors. Valid usage counts even for an unreadable reply or provider refusal; invalid decision usage is an infrastructure error. Abort prevents the next node or delegate from starting. No calls are cached.
  An already-aborted node propagates the signal's reason without reporting a model-call failure.
  For a late model reply, an invalid envelope or invalid usage is an infrastructure error. Otherwise, the graph records any reported usage and propagates the abort reason without reading `json`.
- **Results and identity.** `data.path` contains `DagPathEntry` values (`id`, `kind`, `question`, `answer`, `reason`) for the selected path. Decision judgments add `probabilities` and `confidence`. `data.label` is the last judgment answer, and `data.window` records selected bounds and turn IDs. Delegates preserve value, pass and reason, with their data under `data.delegated`. `data.judge` hashes the entire graph, delegated scorer names and versions, all versioned templates, and settings, including the decision client ID when supplied. Omitting `decisions` preserves existing identity hashes, so text-model branches calibrate together. Decision paths also hash their visited decision-node and reply-model pairs and calibrate together only when those pairs match. Graph or setting changes do not calibrate together. Change a delegate's version when its logic changes. `DagJudgeOptions` and `ConversationDagJudgeOptions` type the factories. See the [contract](https://github.com/lzehrung/trialkit/blob/main/spec/dag.md).

With `decisions`, a binary node asks `yesNo` and follows `true` at P(yes) >= 0.5. A label node asks `choice` and follows the most probable label; ties use the first declared label. The question name is the node ID. State is a JSON snapshot of `{ input, output, expected, path }`, including prior task outputs. Binary confidence is `abs(2*p - 1)`; label confidence uses the provider value if supplied, else `abs(2*max(probabilities) - 1)`. These nodes record `"Decision answer."` as their reason, not generated reasoning.


## Templates

Custom reply schemas are snapshotted and deeply frozen at judge creation. Source-schema edits and attempted client edits cannot change a later request.
Nested objects and arrays are detached too; Python also normalizes accepted nested mappings such as `UserDict` into JSON containers.


`JudgeTemplate` is a prompt as data: `id`, `version`, `description`, `system`, `user`, `output`, a reply `schema` and the optional `requires` and `labels`. `output` is `verdict`, `choice` or `grade`. Step judges use `grade`; metric judges accept only `verdict` or `choice`. `requires: ['expected']` demands a nonblank reference, and `labels` fixes the classifier labels and their order; both default to no constraint. A metric template also has `evidence`, `rubric` and, for choice output, `choices` and an optional `passRule: 'required'`. The [template contract](https://github.com/lzehrung/trialkit/blob/main/spec/judge-templates/README.md) defines each field and each placeholder.

`loadTemplate(data)` checks data, such as a parsed JSON file, and returns a `JudgeTemplate`. It throws a `TypeError` for a missing or mistyped field, a key that is no field (a misspelled `lables` is an error, not a template without labels), a reply schema that is not exactly the reply of the output kind, and a placeholder that the template does not know. A judge refuses an `expected` option for a template without `{{expected}}`, and a `context` option for a template without `{{context}}`.

The built-in templates (`rubricV1`, `rubricV2`, `classifierV1`, `classifierV2`, `trajectoryV1` and the metric constants) are deeply frozen. Do not change released prompt text: add a new id or version. Compare judge verdicts only when the scorer `version`, `data.judge.template`, `promptHash`, `settingsHash`, `promptSource` and `model` agree. The prompt hash covers the rendered system prompt (rubric and labels included) and never the evidence of a case. [What a judge records](https://github.com/lzehrung/trialkit/blob/main/spec/judge-templates/README.md#what-a-judge-records) says what each hash covers.

When maintaining a built-in metric, keep its current YAML definition. The generator uses stored question sets only for older versions of that metric.

### Template files

`readTemplate(path)` of `@trialkit/judge/yaml` reads a [template](#templates) from a YAML file and returns what `loadTemplate` makes of it. It reads the file with `readYamlMapping` of [`@trialkit/cases`](https://github.com/lzehrung/trialkit/blob/main/packages/cases/README.md#another-yaml-file), so install both: `npm install --save-dev @trialkit/cases yaml`.

A metric of your own, in `evals/polite-answer.yaml`:

```yaml
id: polite-answer
version: "1"
description: Checks that the answer is polite.
output: verdict
evidence: [request, answer]
rubric: optional
system: |-
  You are an impartial grader of politeness. You do not write or improve the evidence.

  Metric definition:
  The answer is polite. Rude or dismissive wording fails.

  Evidence:
  - <request>: what the user asked.
  - <answer>: the answer to assess.

  Application rubric:
  {{rubric}}

  Reply with a JSON object containing exactly "reason" (a string) and "pass" (a boolean).
user: |-
  <request>
  {{request}}
  </request>

  <answer>
  {{answer}}
  </answer>

  Assess the evidence. Reply with the JSON object only.
schema:
  type: object
  properties:
    reason: { type: string }
    pass: { type: boolean }
  required: [reason, pass]
  additionalProperties: false
```

```ts
import { type Metric, metricJudge } from '@trialkit/judge';
import { readTemplate } from '@trialkit/judge/yaml';

const polite: Metric<{ request: string; answer: string }> = {
  template: readTemplate('evals/polite-answer.yaml'),
};

export const politeness = metricJudge(polite, { model });
```

The type argument of `Metric` names the evidence that your template declares. To keep a built-in metric and change only its text, write a prompt file, which needs none of the template fields, and read it with `readPrompt`: [Replace the prompt](#replace-the-prompt).

- Write `version: "1"` in quotes: YAML reads `1` as a number and `2025-11-15` as a timestamp, and both fail. Use `|-` for text that ends at its last character.
- A YAML problem is a `TypeError` with `<path>:<line>: <reason>`, by the [rules of the case files](https://github.com/lzehrung/trialkit/blob/main/spec/cases.md#yaml-and-toml-case-files). A template that `loadTemplate` refuses, such as one with a missing placeholder or a misspelled key, is a `TypeError` with `<path>: ` before its message.

## Conversation metrics

Conversation validation checks hidden fields too: nonfinite numbers, lone surrogates, cycles and excessive depth are misuse before a model call. Hidden fields still do not enter the prompt.


`knowledgeRetentionV1`, `roleAdherenceV1`, `topicAdherenceV1`, `turnRelevanceV1`, `completenessV1`, `goalAccuracyV1` and `requestResolutionV1` are [metric judges](#metric-judges) of a conversation. The first four also read an optional `target`.

`Conversation` is `{ turns: ConversationTurn[] }`. Each turn has a unique nonblank `id`, a `role` (`'user'`, `'assistant'` or `'tool'`) and string `content`. An assistant turn is one decision: it may add `retrievedContexts`, `toolCalls` and `availableTools`. A tool turn needs the `callId` of an earlier call and a `status`. Any turn may link `spanIds`. A conversation that breaks a rule is misuse, with the cause in the message. [Conversation evidence](https://github.com/lzehrung/trialkit/blob/main/spec/conversation.md#conversation-evidence) defines the shape and the checks.

```ts
import { metricJudge } from '@trialkit/judge';
import { completenessV1, knowledgeRetentionV1 } from '@trialkit/judge/metrics';
import { describeEval } from '@trialkit/vitest';

const completeness = metricJudge(completenessV1, { model });
const retention = metricJudge(knowledgeRetentionV1, { model });

describeEval('agent', { task: converse }, (it) => {
  it('books a room', async ({ run, score }) => {
    // The conversation that the agent ended is the evidence.
    const result = await run({ conversation: seed });
    await score(completeness, { conversation: result.conversation });
    // One reply of it: the conversation ends at the target turn, and only that reply is graded.
    await score(retention, { conversation: result.conversation, target: 'a2' });
  });
});
```

Put the seed prefix in `input.conversation`, return the complete transcript in `output.conversation`, and keep the prefix exact. Without a `target`, a turn metric grades every assistant reply against its own prefix, and a later correction cannot erase an earlier violation. With a `target`, the conversation ends at that turn and only that reply is graded: every earlier turn is context, and no later turn reaches the model. A target that no turn has, or that names a user or tool turn, is misuse, and so is a bad turn after the target. `completenessV1`, `goalAccuracyV1` and `requestResolutionV1` judge the conversation through its end and ignore a `target`. [Conversation metrics](https://github.com/lzehrung/trialkit/blob/main/spec/judge-templates/README.md#conversation-metrics) has the rules of each metric.

Use [plain JSON data](https://github.com/lzehrung/trialkit/blob/main/spec/metric-evidence.md#plain-data). The judge uses the checked copy for target selection, MCP placement, and the transcript shown to the model or decision client. A conversation has at most 500 container levels, with the conversation object at level 1.
Use an assistant turn's ID string as `target`, not the turn object. Invalid data is misuse before a model call.

### Projection helpers

Tool-decision projection rejects spans shared by different assistant decisions, including IDs named only by their tool results. Repeated references within one decision remain valid.
Ownership validation grows linearly with turns, calls and mapped span IDs; materializing every dialogue prefix can still require quadratic output.


`retrievalTurns(conversation, references?)` and `toolDecisions(conversation, spans)` cut a conversation into the evidence of each assistant decision. Give each result to a metric as it is, and keep the verdicts apart: do not average them, or combine a decision with plan quality or adherence.

- `retrievalTurns` returns one `RetrievalTurn` for each assistant turn that has a `retrievedContexts` snapshot, an empty one too: `turnId`, `request` (the dialogue before the turn), `answer` (its content) and `sources` (its own snapshot). With `references` (the factual reference answer of each turn, by turn id), each result also has a `reference` (`ReferencedRetrievalTurn`).
- `toolDecisions` returns one `ToolDecision` for each assistant turn, also one that calls no tool: `turnId`, `request`, `tools` (its own `availableTools` snapshot) and `spans` (the spans that the turn and the results of its calls map through `spanIds`, in record order).

A decision shows its prefix only: no earlier snapshot is pooled, and no later turn is shown. An invalid conversation or span list, a missing menu or span mapping, and a missing reference are misuse. [Conversation projection](https://github.com/lzehrung/trialkit/blob/main/spec/conversation.md#conversation-projection) has every rule and message.
Each result owns its source list or tool menu and nested schemas. Editing one result does not change another result or the conversation.

```ts
import { calibrate, metricJudge, retrievalTurns, toolDecisions } from '@trialkit/judge';
import { faithfulnessV1, toolAppropriatenessV1 } from '@trialkit/judge/metrics';
import { describeEval } from '@trialkit/vitest';

// One faithfulness verdict for each retrieval turn, in a test body.
const faithful = metricJudge(faithfulnessV1, { model });
describeEval('retrieval', { task: converse }, (it) => {
  it('grades each retrieval turn', async ({ score }) => {
    for (const turn of retrievalTurns(conversation)) await score(faithful, turn);
  });
});

// One calibration item for each decision: the output is the evidence, and `calibrate` replays its spans.
const labeled = toolDecisions(conversation, spans).map((decision) => ({
  evalCase: { id: decision.turnId, input: decision.request },
  output: decision,
  label: humanLabels[decision.turnId] ?? false,
  spans: decision.spans,
}));
const report = await calibrate(metricJudge(toolAppropriatenessV1, { model }), labeled);
```

The ranking and coverage metrics read `reference`: pass `references` to `retrievalTurns`. A trial that grades a decision with `toolAppropriatenessV1` must record `decision.spans` with `ctx.span`, as the task of a trial does.

## Calibrate

Calibration validates every human label as boolean or string before scoring. Mixed-kind matrices use `boolean:` and `string:` keys; homogeneous matrices keep plain keys.


`calibrate(judge, labeled, options?)` runs a scorer over human-labeled outputs and reports how well it agrees with the labels. `LabeledOutput` is `{ evalCase, output, label, spans? }`. `label` is a boolean for a rubric score, or a class label string for a classifier. `spans` (default none) are replayed through `ctx.span` in record order before scoring, with the validation and snapshots of core: a metric that grades spans needs them. The list must be nonempty, with valid, unique eval cases.

| `CalibrateOptions` option | Default  | Meaning                                                                                       |
| ------------------------- | -------- | --------------------------------------------------------------------------------------------- |
| `concurrency`             | `4`      | Integer at least 1, or `Infinity`.                                                            |
| `signal`                  | None     | Aborts running calls, prevents new calls, and rejects calibration.                            |
| `trialTimeoutMs`          | `120000` | Per-call integer millisecond limit from 1 through 2147483647. Timed-out calls enter `errors`. |
| `repeats`                 | `1`      | Integer from 1 through 20: judge calls for each output. Above 1 the report has `stability`.   |

`CalibrationReport` has `judge`, `n`, `agreement`, `agreementInterval`, Cohen's `kappa`, `kappaInterval`, `confusion`, `results`, `disagreements`, `orderFlips`, `errors`, `usage` (the total of all calls) and, with `repeats` above 1, `stability`. `results` lists every scored case, in the order of `labeled`, as a `CalibrationResult`: `caseId` and the `human` and `judgeLabel` labels. A `Disagreement` is a result with different labels, plus the `reason` of the judge when it has one. `orderFlips` lists scored cases whose first score has `data.orderConsistent: false`. The pairwise orders disagreed; the flag does not say why. A `CalibrationError` has `caseId` and `message`: a case where the judge threw, timed out or skipped. It is in neither `n` nor the agreement. `agreement` is `NaN` for no scored case, and `kappa` is `NaN` when it is undefined.

`agreementInterval` and `kappaInterval` are `{ low, high }` intervals over the scored cases. Read both lower bounds before using a judge in a gate. The [calibration contract](https://github.com/lzehrung/trialkit/blob/main/spec/calibration.md#calibration-report) defines the formulas, undefined values, sample-size examples and simulation evidence.

Text-judge identity contains `template`, `model`, `promptHash`, `settingsHash` and `promptSource`. It excludes `replyModel`. Decision-judge identity also contains `questionsHash` and `replyModel`; both must be strings for a valid decision record. Compare the complete `JudgeIdentity` with `data.judge` of the eval scores before you reuse calibration results. `judge` is `null` when `n` is 0 or no scorer records a judge. A custom scorer records the four required string fields in `data.judge`; `promptSource` defaults to `built-in`.

A missing `questionsHash` selects a text identity. A present null value is an invalid decision record and is not calibrated as a text judge.

```ts
import { calibrate } from '@trialkit/judge';
import { expect } from 'vitest';
import { summary } from './judges.ts';

const report = await calibrate(summary, labeledOutputs);
expect(report.errors).toEqual([]);
expect(report.agreementInterval.low).toBeGreaterThanOrEqual(0.7);
expect(report.kappaInterval.low).toBeGreaterThanOrEqual(0.4);
const calibrated = report.judge; // keep it with the labels, and compare it with the eval's scores
```

`calibrate` rejects mixed judge identities after its calls. Two verdicts must not differ in `template`, `model`, `promptHash`, `settingsHash` or `promptSource`, or, for decision judges, `questionsHash` or `replyModel`. It also rejects a mix of scores with and without a valid `data.judge` record. The `TypeError` names the first differing field and the two cases. A rejected calibration has already used the model. The [calibration contract](https://github.com/lzehrung/trialkit/blob/main/spec/calibration.md#calibration-report) defines record validation and comparison order.

### Judge stability

A judge that is right on average can still change its answer on the same output. `calibrate(judge, labeled, { repeats: 5 })` scores each output five times, with no cache and no seed, and the report gets `stability`:

```ts
import { calibrate } from '@trialkit/judge';
import { expect } from 'vitest';
import { summary } from './judges.ts';

const report = await calibrate(summary, labeledOutputs, { repeats: 5 });
expect(report.stability?.interval.low).toBeGreaterThanOrEqual(0.8);
report.stability?.unstable; // [{ caseId, human, judgeLabels: [true, false, true, true, true] }]
```

- `agreement`, `kappa`, `confusion`, `results` and `disagreements` come from the first call of each output, so the agreement interval does not count one output five times. `usage` and the check of the judge cover every call.
- `stability` is `{ repeats, n, stable, rate, interval, unstable, errors }`. `unstable` lists each `UnstableCase` with labels in call order. `errors` lists each `StabilityError` with `caseId`, `message` and `call`.
- Inspect `stability.interval.low` and the unstable cases. The [stability contract](https://github.com/lzehrung/trialkit/blob/main/spec/calibration.md#stability) defines counts, interrupted calls, mixed-identity rejection and repeat-count limits.

Evals do not repeat a judge, so a stability measured here is the judge's variance on fixed outputs. [Stability](https://github.com/lzehrung/trialkit/blob/main/spec/calibration.md#stability) pins the rules.

Keep calibration data apart from cases that tuned the rubric. Send only the stated evidence fields, and redact sources, history and spans before they reach a model. Review judge reasons before sharing a report. The [person-run example](https://github.com/lzehrung/trialkit/blob/main/examples/metric-recipes/README.md) has opt-in paid commands for both languages.

See the [Wave 1](https://github.com/lzehrung/trialkit/blob/main/examples/metric-recipes/results/README.md#wave-1-results) and [Wave 2](https://github.com/lzehrung/trialkit/blob/main/examples/metric-recipes/results/README.md#wave-2-results) results for measured judge agreement. They distinguish human labels, verifier labels and constructed probes. The language probe uses constructed parallel sentences, not observed model replies. Other recipes have fictional smoke fixtures, not accuracy evidence. Calibrate each judge on held-out application data before it controls a gate.

## Generate cases

`generateCases(options)` from `@trialkit/judge/generate` asks a model once for new eval cases and returns them as rows for a person to review. It runs in every runtime. [`writeCases`](https://github.com/lzehrung/trialkit/blob/main/packages/cases/README.md#write-a-draft) saves the rows as a draft file: copy the approved rows into the dataset. A reference that a model writes is not ground truth.

```ts
import { writeCases } from '@trialkit/cases/write';
import { readCases } from '@trialkit/core/node';
import { generateCases } from '@trialkit/judge/generate';

const result = await generateCases({
  model,
  source: { cases: readCases('seeds.jsonl') },
  count: 12,
  seed: 7,
});
await writeCases('draft.yaml', result.rows);
```

| Option             | Default  | Meaning                                                                                                                                                                                                                        |
| ------------------ | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `model`            | Required | A core `ModelClient`. Each row records its `id`.                                                                                                                                                                               |
| `source`           | Required | Exactly one of `{ cases }` (seed cases), `{ documents: [{ id, text }] }` (unique ids) or `{ description }`. Each is nonempty. The model sees only the `input` and `expected` of seed cases, the documents, or the description. |
| `count`            | Required | Integer from 1 to 100: the number of candidates to ask for. The reply must have exactly this many.                                                                                                                             |
| `existing`         | None     | Cases that the rows must not repeat, for example the dataset that the draft joins. They are checked here and never sent. Seed cases count as existing.                                                                         |
| `seed`             | `0`      | Integer from 0 to 4294967295 that the prompt shows. It is a nonce for the prompt, not a seed for the random numbers of the model.                                                                                              |
| `maxOutputTokens`  | `4096`   | Integer from 1 to 32768, sent to the model. The SDK or the provider enforces it.                                                                                                                                               |
| `temperature`      | None     | A number from 0 to 2. Unset sends no request field.                                                                                                                                                                            |
| `requestTimeoutMs` | `120000` | A number above 0 and at most 2147483647. At the deadline the call is aborted (`signal`), and a late reply is ignored.                                                                                                          |
| `signal`           | None     | Stops generation, aborts the model call and rejects with the abort reason.                                                                                                                                                     |

The result has `rows`, `discarded` and `usage`. Each row is a core `EvalCase` with the id `generated-<sha256 of the canonical JSON of its input>`, the tag `generated`, and metadata that records its origin: `generated`, `generation.model`, `generation.replyModel`, `generation.template` (`cases@1`), `generation.seed`, `generation.sourceHash` and `generation.promptHash`. Keep the metadata after the review: it records the origin, not an approval. `count` asks for candidates. A candidate that repeats an existing case, a seed case or an earlier candidate (the same id or the same canonical input, with no trimming or case folding) is dropped and counted in `discarded`, and nothing refills it. `usage` is a checked, flat copy of reported counts and cost without rounding or filling in missing counts. It is absent when unreported. Invalid usage rejects the draft.

The model is called once, with no retry and no cache. A bad option throws a `TypeError` or a `RangeError` before the call, and so does a prompt of more than 64 KiB. A failed call, a reply that is not exactly `{ "cases": [{ "input", "expected" }] }` with `count` valid cases (one invalid candidate rejects all), and a reply with no new case throw an infrastructure error, and no row returns. A failed call can cost money: the limits are not a cost cap. [Generated cases](https://github.com/lzehrung/trialkit/blob/main/spec/generated-cases.md) has every rule and error, and [Generation templates](https://github.com/lzehrung/trialkit/blob/main/spec/generation-templates/README.md) has the prompt and the provenance.

The reply must have string `text` (which can be empty) and a nonempty string `model`, even when it has structured output.
The generator measures the whole structured reply before checking its fields and case count. It uses only the measured JSON for structured cases and reads usage afterward. When measuring or validating `json` fails, only the outer error message is bounded. Logging the full error can expose its original cause. An exception from reading `json` itself keeps the provider's message and cause.

## Decision judge

A decision distribution must include a probability for every level or option. Its total must be from `1 - 0.000001` through `1 + 0.000001`, including both endpoints. A missing probability is an infrastructure error.
The judge grades and records only the probability and confidence values that passed validation. For a score question it reads each required probability once, in level order. It stops at the first invalid entry and records no verdict or probabilities. Valid usage still counts.
An unreadable reply model or answer is an infrastructure error. It produces no score, keeps the read error as its cause and retains valid reported usage.

The question and score-level arrays cannot have empty slots, even if a slot disappears during validation. Decision question text, levels and option keys reject lone surrogates. These checks run at construction, with the indexed option path in the error. No client call starts. The judge reads choice credits once and uses those values to report invalid settings or grade valid ones.


`decisionJudge` returns a scorer that makes one bounded decision request per trial. `DecisionJudgeOptions` describes its options. It uses a `DecisionClient`, not a text model.

```ts
import { fromDecisionFunction } from '@trialkit/core';
import { decisionJudge } from '@trialkit/judge';

const client = fromDecisionFunction('fake:decision', () => ({
  model: 'fake-1',
  answers: [{ kind: 'yesNo', name: 'q1', probability: 0.8 }],
}));
const judge = decisionJudge({
  client,
  questions: [{ kind: 'yesNo', text: 'Is the answer useful?' }],
});
```

| Option            | Default             | Meaning                                                                                                                                                                                                                                                                                 |
| ----------------- | ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `client`          | Required            | A `DecisionClient`.                                                                                                                                                                                                                                                                     |
| `questions`       | Required            | A nonempty array of `DecisionJudgeQuestion`. Each has nonblank `text` and optional positive finite `weight` (default 1). `yesNo` returns P(yes); `score` needs 2–10 distinct `levels`, worst first; `choice` maps at least two labels to credit in [0, 1] or `null` for not applicable. |
| `name`, `version` | `decision`, `2`     | Scorer name and version. Change version when the state picker changes.                                                                                                                                                                                                                  |
| `state`           | `{ input, output }` | `(evalCase, output, spans) =>` a JSON-compatible value. It can select a conversation, spans or expected data explicitly. The default never sends expected data.                                                                                                                         |
| `threshold`       | `0.5`               | Minimum weighted score to pass, from 0 to 1.                                                                                                                                                                                                                                            |
| `strict`          | `false`             | Require the best answer on every applicable question; output 1 or 0.                                                                                                                                                                                                                    |

Choice mass on `null` options of at least 0.5 excludes that question. Otherwise its credit-weighted probabilities are renormalized over the applicable options. A score is the weighted mean; no applicable questions gives 1. Score data includes each question, its probabilities, confidence and value, plus the minimum confidence and calibration identity. Yes/no confidence is `abs(2p - 1)`; other questions use provider confidence, or `abs(2 * topProbability - 1)` when absent. Invalid replies, refusals and failed calls are infrastructure errors. [Decision models](https://github.com/lzehrung/trialkit/blob/main/spec/decisions.md) specifies the scoring, ties and tolerance.

`typesafeDecisions({ apiKey, model, baseUrl?, fetch?, requestTimeoutMs? })` from `@trialkit/judge/typesafe` and `openaiDecisions({ apiKey, model, baseUrl?, fetch?, requestTimeoutMs? })` from `@trialkit/judge/openai` use web `fetch`, with no SDK dependency or environment reads. The key and model are required. `baseUrl` defaults to `https://api.typesafe.ai` or `https://api.openai.com`, and `fetch` defaults to the global function. IDs are `typesafe:<model>` and `openai:<model>`. They combine the trial signal with the request deadline and retain valid token usage even for unreadable or refused answers. OpenAI sends strings as text, objects and arrays of objects as JSON, and other JSON values as canonical JSON text.

`requestTimeoutMs` defaults to `120000` and accepts finite numbers above 0 through `2147483647`. One deadline covers requests, body reads and delays. Both decision clients retry connection errors and transient HTTP statuses twice, honor server retry hints and cancel backoff with the trial. The [model-client contract](https://github.com/lzehrung/trialkit/blob/main/spec/model-clients.md#app-owned-http-transports) defines statuses and delays.
A zero or negative `retry-after-ms` falls through to `Retry-After`; it does not suppress a valid seconds/date delay.


Only recognized connection failures and retryable HTTP statuses permit another request. TypeScript accepts plain native fetch errors from the current realm only, not subclasses; another realm or a custom constructor named `TypeError` is not a fallback. Other injected-fetch errors are infrastructure errors without retries, with the original error kept as their cause even when error inspection throws. An explicitly marked infrastructure error is never retried.

A transparent Proxy around a real TypeError cannot be told apart from the TypeError and is treated as one: that is a documented limit, not a bug: an injected fetch that throws TypeError-shaped connection errors opts into retries.

Reported token counts must be nonnegative finite whole numbers; invalid usage is an infrastructure error. Missing or null counts are unknown.

OpenAI score indexes are whole JSON numbers. `1.0` is index `1`, not an invalid answer; booleans and fractions are not indexes.

HTTP replies must be JSON. Bare `NaN` and `Infinity` are rejected even in unused envelope fields.

Decision clients accept HTTP error details from a complete body of at most 64 KiB, including exactly 65,536 bytes. A larger body has no provider detail; the HTTP status remains an infrastructure error.

## Model clients

Python's default transport and `urllib_transport` reject a truncated HTTP success body, including a short `Content-Length` response that contains valid JSON. The protocol exception is the cause of a terminal infrastructure error.


`openaiModel({ client, model, id?, api?, maxOutputTokensParam? })` adapts the app's structural OpenAI client. The default `api` is `chat`: it sends the token limit as `max_completion_tokens`, or `max_tokens` with `maxOutputTokensParam: 'max_tokens'`. `api: 'responses'` uses Responses, needs `openai` 4.87.0 or later, always sends `store: false`, and refuses `maxOutputTokensParam`. Both endpoints send supplied temperature, JSON Schema and trial signal. `client` and a nonempty `model` are required.

`anthropicModel({ client, model, id? })` adapts the app's Anthropic SDK client through `@trialkit/judge/anthropic`. Its default id is `anthropic:<model>`; use `id` for another route such as Bedrock. Leading system messages are joined with a blank line; a later system message is misuse. It sends `maxOutputTokens` as `max_tokens` (default 4096) and strict JSON Schema as `output_config.format`. SDK 1.x uses API version `2026-10-21`, which rejects `temperature` on every model ([migration guide](https://platform.claude.com/docs/en/api/migration-2026-10-21#sampling-parameters-are-removed)). Leave temperature unset: the adapter refuses a supplied value before the SDK call, also with SDK 0.x, to keep the same rule as Python. A judge wraps that `TypeError` as an infrastructure error with the cause.

`aiSdkModel({ model, id? })` adapts an AI SDK language model, or a nonempty model-id string (`AiSdkLanguageModel`), through `generateText`. It sends the same request settings, enables system messages for both supported majors, and asks for structured output when core supplies a JSON schema.

All three adapters leave retries to their SDK, do not stream, keep reply usage, and pass SDK errors on to the judge, which wraps them. A cut, refused, filtered, failed or empty reply is an infrastructure error even when it contains partial text. A `model` or an `id` that is empty or of the wrong type throws a `TypeError` when you create the client. [Model clients](https://github.com/lzehrung/trialkit/blob/main/spec/model-clients.md) specifies the mappings.

Reply usage preserves unknown counts: a missing input or output count stays absent, while a reported zero stays zero. Trial and run totals still add missing counts as zero.

For a custom text model or decision client, omit `usage` or supply a plain `TokenUsage` record with at least one count or cost. `inputTokenDetails.cacheReadTokens` and `outputTokenDetails.reasoningTokens` supply values only when the corresponding flat count is absent. Do not pass wire fields such as `prompt_tokens`. Malformed or unreadable usage is an infrastructure error: the judge returns no score and charges no usage for that reply, and case generation returns no draft.

The shared provider fixtures use documented bodies and can be refreshed by a person with `node packages/judge/record-model-replies.mjs --paid chat|responses|anthropic MODEL` after building the package. That command makes a paid call and prints a row; it is never run in CI. Use a bad key or model to capture an authentication or model error, or add `--temperature=0` to probe an OpenAI-compatible model that refuses temperature. Review the printed body for secrets before adding it to a fixture.

### Default ids

`openaiModel` makes the id `<server>:<model>`. The server comes from the host of the `baseURL` of the client: `openai` for `api.openai.com` and for a client with no `baseURL`, `openrouter` for `openrouter.ai`, `databricks` for `*.databricks.com` and `*.azuredatabricks.net`, and otherwise the first label of the host, for example `localhost`. An IP-literal server uses the whole address and port: `127.0.0.1:8000:m`. A `baseURL` with no host and no `id` throws a `TypeError`. `aiSdkModel` takes the provider from the part of the `provider` of the model before the first dot, so `anthropic('claude-haiku-5.5')` gets `anthropic:claude-haiku-5.5`, and a model string gets `gateway:<model>`. Set `id` to name another server or route, for example `bedrock:<model>`; the adapter reaches every provider that the AI SDK supports.

### Databricks Unity Gateway

A judge can call a governed model service, so judge calls get the permissions, rate limits, guardrails and usage tracking of the gateway. The gateway speaks the OpenAI-compatible Chat Completions API, so `openaiModel` reaches it with an `openai` client whose `baseURL` is the gateway:

<!-- not type-checked: a fragment that calls the OpenAI SDK with the host and the token of a Databricks workspace -->
```ts
const client = new OpenAI({ apiKey: token, baseURL: `${host}/ai-gateway/mlflow/v1` });
const judgeModel = openaiModel({
  client,
  model: 'system.ai.claude-sonnet-4-5',
  maxOutputTokensParam: 'max_tokens',
});
```

- The id is `databricks:<model service>`, for example `databricks:system.ai.claude-sonnet-4-5`. A judge score records it, so a change of the model service shows in `compare`.
- Your app gives the token to the `openai` client. The adapter reads no `DATABRICKS_TOKEN` and no Databricks config file.
- Databricks documents `max_tokens` for this API, so the example sets `maxOutputTokensParam: 'max_tokens'`.
- The usage records of the gateway (`system.ai_gateway.usage`) and the trial usage events are separate. A reporter can join them on the request time and the model service.

## MCP metrics

`mcpUseV1`, `mcpTurnUseV1` and `mcpTaskCompletionV1` use SDK-free `mcp` evidence. They return one verdict and reason, not a fractional average or completed-task share. Server offerings are explicit: no name or result can invent a capability.

```ts
import { type Conversation, type McpServer, mcpEvidence, metricJudge } from '@trialkit/judge';
import { mcpTaskCompletionV1, mcpTurnUseV1, mcpUseV1 } from '@trialkit/judge/metrics';

const servers: McpServer[] = [
  {
    name: 'policy',
    tools: [],
    prompts: [],
    resources: [{ uri: 'memo://returns', description: 'The current return policy.' }],
  },
];
const mcp = mcpEvidence(servers, [
  {
    id: 'read-1',
    server: 'policy',
    kind: 'resource',
    name: 'memo://returns',
    arguments: { uri: 'memo://returns' },
    result: { text: 'Returns within 30 days.' },
    error: false,
    turnId: 'a1',
  },
]);
const conversation: Conversation = {
  turns: [
    { id: 'u1', role: 'user', content: 'Read the current return policy.' },
    { id: 'a1', role: 'assistant', content: 'Returns are accepted within 30 days.' },
  ],
};
const use = metricJudge(mcpUseV1, { model });
const turns = metricJudge(mcpTurnUseV1, { model });
const completion = metricJudge(mcpTaskCompletionV1, { model });
const useEvidence = {
  request: 'Read the current return policy.',
  answer: 'Returns within 30 days.',
  mcp,
};
const completionEvidence = { conversation, mcp };
// Give each item to score(turns, item). Include assistant turns with no calls.
const turnEvidence = conversation.turns
  .filter((turn) => turn.role === 'assistant')
  .map((turn) => ({ conversation, target: turn.id, mcp }));
```

- `mcpEvidence(servers, calls)` validates app-supplied arrays and returns a detached snapshot. `McpServer` has `name`, `tools` (`Tool` objects), `resources` (`uri`, `description`) and `prompts` (`name`, `description`, `arguments`). `McpPromptArgument` has `name`, `description`, `required`. `McpCall` has `id`, `server`, `kind` (`tool`, `resource`, `prompt`), `name`, JSON-object `arguments`, JSON `result`, boolean `error`, and optional `turnId`; conversation metrics require an assistant ID there. Empty arrays and explicit null results are valid. Unknown keys, duplicate identities, non-JSON values, more than 64 container levels or more than 65,536 canonical UTF-8 bytes are misuse before a model call.
  Use [plain JSON data](https://github.com/lzehrung/trialkit/blob/main/spec/metric-evidence.md#plain-data). Both helpers and custom decision clients get independent copies of the checked values. Text uses canonical JSON spelling. Limits count calls after a target too.
  A menu from `toolDecisions` can supply the `tools` of the MCP server that offered them.
- `mcpEvidenceOf(spans, servers, values = {})` projects recorded core `Span` values. `values` maps span IDs to `McpSpanValues`: optional `server`, `name`, `arguments`, `result`, `error`, `turnId` replace derived data. An `arguments` override can be a JSON object or JSON text of an object for tools, resources and prompts. Spans, servers and overrides share one read of each input container. Projection uses only `mcp.method.name`, `server.address`, `mcp.resource.uri`, `gen_ai.operation.name`, `gen_ai.tool.name`, `gen_ai.tool.call.arguments`, `gen_ai.tool.call.result`, span ID and status. A prompt needs explicit name, arguments and result; a resource needs a result. Missing capture is refused, not filled with success. Import SDK spans through core first. The [MCP contract](https://github.com/lzehrung/trialkit/blob/main/spec/mcp.md#projection-helpers) lists the mapping and ignored methods exactly.
  Core checks the copied spans. Null optional span fields do not count toward the recorded byte limit. The helper checks each projected call against the remaining MCP byte budget before it reads the next span.
- The MCP use judges fail for unavailable capabilities, wrong argument meanings or omitted required calls. Justified retries and execution without calls can pass. Completion requires every active user task, with proof of external effects. A `target` excludes future dialogue and calls, but validates all evidence first. Without a target, each assistant turn uses its own prefix. Menus must apply throughout the evidence; for changing menus, score each turn with its applicable menu and prefix. Redact arguments and results before projection. These templates have fictional fixtures, not live-model calibration.
