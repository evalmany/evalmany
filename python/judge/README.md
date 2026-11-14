# trialkit-judge

Model-graded scorers use versioned prompts and keep unreadable replies and failed model calls out of quality pass rates. Calibrate a judge against human labels before relying on its verdicts.

## Install

```sh
pip install trialkit-judge
```

## Example

```python
from trialkit.judge import ModelReply, from_function, rubric_judge

model = from_function(
    "fake:judge",
    lambda request: ModelReply(text='{"reason":"It names the limit.","pass":true}', model="fake-1"),
)
judge = rubric_judge(model=model, rubric="The answer says refunds are possible within 30 days.")
```

- Import `trialkit.judge`. The package depends on `trialkit-core` and uses the standard library for HTTP.
- An unreadable reply or failed model call raises `InfrastructureError`, so the trial is `error`, not `fail`.
- Behavior matches the shared [TypeScript judge](https://github.com/lzehrung/trialkit/blob/main/packages/judge/README.md); Python options are keyword arguments in `snake_case`.

## Judges

All factory options are keyword-only, except the `metric` of `metric_judge`. `input` and `output` default to the case input and task output as text; non-strings become canonical JSON. `None` or a value that core cannot render is misuse: add an explicit picker. A picker must return a string. `expected=None` sends a string case reference only; a fixed string or a picker of the case's expected value overrides it. Missing or non-string references are `(none)`, unless template metadata requires a nonblank reference. `context(case, output)` is absent by default and requires a template with `{{context}}`, and vice versa. An `expected` option without `{{expected}}` is refused. `temperature=None` sends no temperature; explicit values must be 0–2.

| Export             | Options and defaults                                                                                                                                                             | Meaning                                                                                                                                                                                                                |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `rubric_judge`     | `model`, `rubric` required; `name="rubric"`, `template=None`, `input=None`, `output=None`, `context=None`, `expected=None`, `temperature=None`                                   | Binary scorer. Uses `rubric_v1`, or `rubric_v2` with context.                                                                                                                                                          |
| `classifier_judge` | `model`, `rubric`, `choices` required; `name="classifier"`, `template=None`, `input=None`, `output=None`, `context=None`, `expected=None`, `temperature=None`, `pass_label=None` | `choices` maps labels to scores 0–1 in insertion order. Unsigned integer-like labels such as `"1"` are refused. `pass_label` is resolved once per label at creation; a thrown error or non-boolean result is rejected. |
| `trajectory_judge` | `model`, `rubric` required; `name="trajectory"`, `template=None`, `input=None`, `expected=None`, `temperature=None`                                                              | Grades recorded spans, not the final output. `input` selects what the model sees. Explicit templates need verdict output and no context placeholder.                                                                   |
| `metric_judge`     | `metric`, `model` required; `evidence=None`, `rubric=None`, `name=None`, `temperature=None`, `pass_label=None`                                                                   | Scorer for one [metric](#metric-judges): binary, or with labels. It has no `template`, `input`, `output`, `context` or `expected` option.                                                                              |
| `Scorer`           | Re-export from `trialkit.core`                                                                                                                                                   | Protocol of each returned scorer.                                                                                                                                                                                      |

Rubric, trajectory and metric replies must contain exactly `reason` and boolean `pass`; classifier and label-metric replies must contain exactly `reason` and a known `label`. One surrounding `json` fence is accepted. A structured `ModelReply.json` dict takes precedence over text. Reply and rubric whitespace follows ECMAScript, not `str.strip()`: U+FEFF is whitespace, U+0085 and U+001C–U+001F are not. A classifier refuses a label that core cannot write as JSON, and it asks `pass_label` after every other check. Scores record `model`, `replyModel`, `template`, `promptHash`, `temperature` (`None` when unset), `evidence` and `settingsHash` in `data["judge"]`. `evidence` is `canonical-json`: how a non-string input or output without a picker becomes text. `metric_judge` records `fields@1`, the name of its [evidence rules](#metric-judges). Classifiers and label metrics also record the choices and `passByLabel` (whether each label passes). The settings hash covers the canonical JSON of `temperature`, `evidence` and, for a classifier or a label metric, `choices` and `passByLabel`. Runs recorded before `evidence` was recorded are not comparable with later runs: they wrote a non-string input or output as JSON in insertion order, and their settings hash is missing or does not cover `evidence`. Treat the first run after the change as a new baseline. Usage is added through `ctx.add_usage` before parsing.

## Metric judges

A metric names one property to grade, such as faithfulness. It fixes the evidence fields, how each field is rendered, and the reply. You give the evidence. You write no prompt slots, no wire format and no filler rubric.

```python
from trialkit.judge import faithfulness_v2, metric_judge

faithfulness = metric_judge(faithfulness_v2, model=model)
```

In the test form, the evidence is the output that you give to `score`:

```python
await score(
    faithfulness,
    {"request": question, "answer": reply["text"], "sources": reply["passages"]},
)
```

In the definition form, `evidence(case, output)` makes the evidence of each case. This one takes the `reference` from the `expected` of the case:

```python
from trialkit.judge import context_ranking_v2, metric_judge

ranking = metric_judge(
    context_ranking_v2,
    model=model,
    evidence=lambda case, output: {
        "request": case.input["question"],
        "sources": output["passages"],
        "reference": case.expected["referenceAnswer"],
    },
)
```

A metric with a `reference` calls your function only for a case that has `expected`. A type checker still sees `case.expected` as optional, so in typed code write a `def` with `assert case.expected is not None`.

A metric with labels scores the label of the reply. `pass_label` says which labels pass. Without it, a label passes at a score of at least 0.5.

```python
from trialkit.judge import context_sufficiency_v2, metric_judge

# Fail only when the sources contradict each other.
sufficiency = metric_judge(
    context_sufficiency_v2, model=model, pass_label=lambda label: label != "conflicting"
)
```

A metric of the agent process also grades the spans that the trial recorded. You do not pass them: the task records them with `ctx.span`, and a test body can record them before `score`. The judge reads them from the trial, so a trial without spans ends in `error` before the model call.

```python
from trialkit.judge import metric_judge, task_completion_v2, tool_appropriateness_v2

# Test form: the evidence is the output that you give to `score`.
task_completion = metric_judge(task_completion_v2, model=model)
await score(
    task_completion,
    {"request": task, "successCriteria": ["The booking service confirms room Iris."]},
)

# Definition form: your function gives the evidence, and the trial gives the spans.
tool_use = metric_judge(
    tool_appropriateness_v2,
    model=model,
    evidence=lambda case, _output: {"request": case.input["task"], "tools": case.input["tools"]},
)
```

| Option        | Default       | Meaning                                                                                                                                                                                |
| ------------- | ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `metric`      | Required      | A constant from the table below, or `Metric(load_template(data))` for a template of your own. The one positional argument.                                                             |
| `model`       | Required      | A `ModelClient`.                                                                                                                                                                       |
| `evidence`    | `None`        | A plain function `(case, output)` that returns a mapping with the fields of the metric. Without it, the task output is that mapping.                                                   |
| `rubric`      | `None`        | Your constraints for this metric. The prompt shows `(none)` without it. A blank string is refused. A metric can require it: `instruction_following_v2`.                                |
| `name`        | The metric id | The scorer name. Scorer names in one eval must differ.                                                                                                                                 |
| `temperature` | `None`        | `None` sends no temperature. A number sets it, from 0 to 2.                                                                                                                            |
| `pass_label`  | `None`        | For a metric with labels only. A function from a label to a boolean. It runs once for each label when the judge is made, after every other check, and a non-boolean result is refused. |

Each field of the evidence has one rule:

| Field             | Valid value                                                                                                                                                    | Rendered as                                                                                                                                                 |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `request`         | A nonblank string                                                                                                                                              | The text, unchanged: what the user asked, or the dialogue before the reply.                                                                                 |
| `answer`          | A string. An empty or blank answer is valid evidence.                                                                                                          | The text, unchanged: the answer, summary or response to grade.                                                                                              |
| `sources`         | A list or tuple of strings. An empty list is valid.                                                                                                            | Canonical JSON `[{"id":1,"text":"..."}]` in order. Blank and duplicate entries keep their own positions and IDs.                                            |
| `reference`       | A nonblank string                                                                                                                                              | The text, unchanged: the factual reference answer, not a human label.                                                                                       |
| `tools`           | A list or tuple of mappings. Each has a nonblank string `name`, a string `description` and a mapping `inputSchema` that JSON can hold. An empty list is valid. | Canonical JSON `[{"description":...,"inputSchema":...,"name":...}]` in order, with these three keys of each tool and no other. A duplicate keeps its place. |
| `successCriteria` | A nonempty list or tuple of nonblank strings                                                                                                                   | A numbered list, one line for each criterion: `1. first`, `2. second`. The text of a criterion is kept.                                                     |
| `plan`            | A string. An empty or blank plan is valid evidence.                                                                                                            | The text, unchanged: the public plan that the agent made before it acted.                                                                                   |
| `planSpanId`      | A nonblank string                                                                                                                                              | The text, unchanged: the ID of the span that holds that plan.                                                                                               |

- A metric reads only the fields that it names, in its own order. A key that it does not name is ignored and never sent, so one mapping can serve several metrics.
- Bad evidence is misuse: a field that is missing or `None`, a value of the wrong kind, a blank `request`, `reference` or `planSpanId`, a `sources` item that is not a string or that has a lone surrogate, a `tools` item that is not a mapping or whose `name`, `description` or `inputSchema` is not as the table says, an empty `successCriteria` list or a blank criterion, and evidence that is not a mapping. The trial ends in `error` before the model call. The message names the metric, the place, the case and the value, for example `metric_judge: faithfulness@2: evidence.sources must be an array of strings for case c1, got "Pro."`. The first problem in the order of the metric's fields wins: inside `tools`, the items in order, and in each tool `name`, `description`, then `inputSchema`. Blank means ECMAScript whitespace: U+FEFF is blank and U+0085 is not.
- An empty `answer`, an empty `sources` list, an empty `tools` list and a blank `plan` are valid evidence, and the metric judges them by its own rules. An empty answer fails `faithfulness_v2`, and a blank plan fails `plan_quality_v2`.
- A metric that names `spans` (the table lists them) reads the spans that the trial recorded. They are not a key of the evidence, and a `spans` key there is ignored. The prompt shows them as `trajectory_judge` does (see the [trajectory judge](#trajectory-judge)): record order, span IDs, parent IDs and status, only the selected `gen_ai.*` attributes, no times. A trial with no span is misuse: `metric_judge: task-completion@2: recorded spans are required`. `spans` is the last field of each of these metrics, so a bad evidence field is reported before missing spans.
- With `evidence`, a case whose `expected` is absent or `None` is misuse when the metric has a `reference` field, and the function is not called. Without `evidence`, the output holds the `reference`.
- The prompt and the settings are recorded as for the other judges. `evidence` in the settings is `fields@1`. `rubric` is part of the system prompt, so it changes `promptHash`. A model call that fails or an unreadable reply raises `InfrastructureError`.
- `rubric_judge`, `classifier_judge` and `trajectory_judge` refuse a metric template at creation and name `metric_judge`.

| Constant                   | Evidence, in prompt order                 | Passes when                                                                                                                                                                                        |
| -------------------------- | ----------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `faithfulness_v2`          | `request`, `sources`, `answer`            | Every factual claim in the answer follows from the sources. A nonempty explicit abstention can pass.                                                                                               |
| `citation_grounding_v2`    | `request`, `sources`, `answer`            | Every factual claim follows from the sources, and every standalone `[N]` citation names a source that supports its claim.                                                                          |
| `context_alignment_v2`     | `request`, `sources`, `answer`            | The answer contradicts none of the curated ideal contexts in `sources`. An unsupported addition can pass.                                                                                          |
| `context_relevance_v2`     | `request`, `sources`                      | Every substantive statement in the sources helps to answer the request or gives necessary background.                                                                                              |
| `context_ranking_v2`       | `request`, `reference`, `sources`         | At least one source supports a relevant fact of the reference, and every relevant source comes before every irrelevant one.                                                                        |
| `reference_coverage_v2`    | `request`, `reference`, `sources`         | Together the sources support every factual assertion of the reference, with no unresolved contradiction.                                                                                           |
| `context_sufficiency_v2`   | `request`, `sources`                      | Labels `sufficient` (score 1), `insufficient` (0) and `conflicting` (0) from the sources alone. It grades no answer.                                                                               |
| `answer_relevance_v2`      | `request`, `answer`                       | The answer addresses the request and every material subquestion. It does not assess truth.                                                                                                         |
| `summary_quality_v2`       | `request`, `sources`, `answer`            | The summary, in `answer`, follows from the source, in `sources`, and covers every material source point in scope.                                                                                  |
| `instruction_following_v2` | `request`, `answer`                       | Needs a `rubric` with numbered trusted instructions. The answer meets every applicable instruction.                                                                                                |
| `task_completion_v2`       | `request`, `successCriteria`, `spans`     | Every success criterion has observed evidence in the final message or a tool result. A claim of success alone does not prove a side effect. A recovered tool error can pass.                       |
| `tool_appropriateness_v2`  | `request`, `tools`, `spans`               | Each recorded call, argument and result fits the task and the capabilities in `tools`. Justified execution without tools can pass. Omitting a necessary tool fails.                                |
| `step_efficiency_v2`       | `request`, `tools`, `spans`               | Every recorded step is justified when it is taken, with no avoidable repetition or detour. Necessary verification and justified retries can pass. Completion is separate.                          |
| `plan_quality_v2`          | `request`, `tools`, `plan`                | The public plan is actionable, complete, ordered and possible with the tools. A one-step plan can pass. A blank plan fails.                                                                        |
| `plan_adherence_v2`        | `request`, `tools`, `planSpanId`, `spans` | The execution follows the one plan in the span `planSpanId`: every applicable commitment is proved, with no material unplanned action. A missing span, a blank plan or a retrospective plan fails. |

`Metric(template)` holds a metric template. Its type parameter is a `TypedDict` with the evidence fields of the metric, so that an editor shows what a metric reads. `Tool` is the `TypedDict` of one item of `tools`, and the type of a process metric has no key for `spans`. A type checker does not check your `evidence` function against it: `metric_judge` checks the fields at run time. The [template contract](https://github.com/lzehrung/trialkit/blob/main/spec/judge-templates/README.md#metric-templates) says how to write a template of your own, and the [evidence fixture](https://github.com/lzehrung/trialkit/blob/main/spec/fixtures/metric-evidence.json) pins the rules above for both languages.

Rules of the metrics:

- Ranking and reference coverage read the factual reference answer, never the human label. Ranking fails when any relevant source comes after an irrelevant one; there is no top-k option.
- Alignment reads curated ideal contexts as `sources`, not retrieved passages. Citation grounding accepts standalone `[N]` markers and supported uncited claims, and every attached citation must support its claim. Normalize other citation formats before you build the evidence, and keep claim attachment and target identity.
- Summary quality needs every claim to follow from the source (one item of `sources`) and every material point within scope to be covered. The scope is the whole source unless the request narrows it, and the rubric defines materiality.
- Instruction following uses numbered atomic instructions in the trusted rubric. State precedence and conditions there, and resolve contradictory policy before you label. The request and quoted text cannot replace policy. Use deterministic scorers for exact formatting.
- Empty sources are valid insufficient evidence for `context_sufficiency_v2`, and they fail relevance, ranking, coverage and alignment. An empty answer fails, unless an applicable instruction of `instruction_following_v2` requires silence.
- The judge never trims, deduplicates or renumbers `sources`, and it has no size limit: refuse a list over your own limit before the call.
- Process metrics: `request` is the task. Choose `planSpanId` before execution and record the public planner response in the `gen_ai.output.messages` of that span. When you also score plan quality, give the same text as `plan`. `plan_adherence_v2` never looks the ID up: an ID that no recorded span has is valid evidence, and the model fails it, as it fails a blank plan, a retrospective plan and an unproved commitment.
- Equivalent actions and branches that the plan allows can pass. Replanning has no automatic exemption, and a bad plan that the agent follows can pass. Record order shows the order of recording, not elapsed time or causality. A model-only run can pass `step_efficiency_v2`. Missing proof in the spans fails; missing spans are misuse.
- A metric that reads `spans` sends captured messages, arguments and results to the model. Redact secrets before `ctx.span`.
- The fifteen metrics replace the fifteen version 1 recipes of the same properties. Six ids lose their `rag-` prefix and five lose their `agent-` prefix, and `task` becomes `request`. The prompts and hashes are new, so treat the first run as a new baseline. They are binary verdicts, not DeepEval's fractions, its minimum of alignment and coverage, or its extracted tasks and plans.

## Templates and calibration

| Export                                                                                                                                    | Options and defaults           | Meaning                                                                                                                                                                                                                                                                                                                                                                                                           |
| ----------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `JudgeTemplate(id, version, description, system, user, output, schema, requires=(), labels=(), evidence=None, rubric=None, choices=None)` | First seven required           | A versioned template; optional `requires=("expected",)` requires a nonblank reference, and `labels` fixes classifier labels and order. A metric template also has `evidence` (its fields), `rubric` (`"optional"` or `"required"`) and, for choice output, `choices` (label scores); see the [template contract](https://github.com/lzehrung/trialkit/blob/main/spec/judge-templates/README.md#metric-templates). |
| `load_template(data)`                                                                                                                     | Required                       | Validate a template mapping or `JudgeTemplate`.                                                                                                                                                                                                                                                                                                                                                                   |
| `rubric_v1`, `rubric_v2`, `classifier_v1`, `classifier_v2`, `trajectory_v1`                                                               | Built-in templates             | Shared specification versions.                                                                                                                                                                                                                                                                                                                                                                                    |
| `Metric(template)`, the fifteen `_v2` metric constants, `Tool`                                                                            | `template` required            | A metric template for `metric_judge`; see [Metric judges](#metric-judges). `Metric(load_template(data))` wraps a template of your own.                                                                                                                                                                                                                                                                            |
| `Conversation`, `ConversationTurn`, `conversation_text(conversation)`                                                                     | Required complete conversation | Validate the shared wire shape and render canonical numbered JSON.                                                                                                                                                                                                                                                                                                                                                |
| Metric recipe constants                                                                                                                   | Opt-in templates, no default   | The versioned names in [Optional metric recipes](#optional-metric-recipes).                                                                                                                                                                                                                                                                                                                                       |
| `calibrate(judge, labeled, *, concurrency=4, trial_timeout_ms=120_000)`                                                                   | `judge` and `labeled` required | Async calibration against human labels; cancel the awaiting task to stop it.                                                                                                                                                                                                                                                                                                                                      |
| `LabeledOutput(eval_case, output, label, spans=None)`                                                                                     | First three required           | Optional `Sequence[Span]` evidence is replayed through `ctx.span` in record order before scoring, with core validation and snapshots.                                                                                                                                                                                                                                                                             |
| `CalibrationReport`                                                                                                                       | Returned by `calibrate`        | Has `n`, `agreement`, `kappa`, `confusion`, `results`, `disagreements`, `errors` and `usage`.                                                                                                                                                                                                                                                                                                                     |
| `CalibrationResult(case_id, human, judge)`, `Disagreement(case_id, human, judge, reason=None)`                                            | As shown                       | `results` has every scored case, in the order of `labeled`; a disagreement is a result where the labels differ, with the judge's reason.                                                                                                                                                                                                                                                                          |
| `CalibrationError(case_id, message)`                                                                                                      | As shown                       | A case that the judge did not score.                                                                                                                                                                                                                                                                                                                                                                              |

Built-in templates and their nested schemas are immutable. `load_template` checks that the schema describes exactly the reply fields of its output kind. Compare model, template, prompt hash and settings hash before comparing verdicts.

## Optional metric recipes

These recipes (conversation) are version 1 constants for `rubric_judge`: set `template` to one and use a separate scorer name. The required `rubric` adds application constraints; fixed metric definitions stay in the template. The grounding, output-quality and agent-process metrics are version 2 [`Metric` constants](#metric-judges) for `metric_judge`.

| Constant                              | Judge and selected evidence                                                                                                                                      |
| ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `conversation_consistency_v1`         | Rubric: current question, answer and ordered prior role/content turns in context with `T1`, `T2`, and so on. Apply explicit corrections and latest user updates. |
| `conversation_role_adherence_v1`      | Rubric: current question, answer and labelled history. State trusted role obligations in `rubric`, not in the conversation.                                      |
| `conversation_knowledge_retention_v1` | Rubric: whole conversation; retain facts and commitments, allowing clarification and explicit updates.                                                           |
| `conversation_role_adherence_all_v1`  | Rubric: every decision meets trusted role obligations.                                                                                                           |
| `conversation_turn_relevance_v1`      | Rubric: each decision addresses current intent in its full prefix, without a truth check.                                                                        |
| `conversation_completeness_v1`        | Rubric: every uncancelled request resolves by the end, separate from goal achievement.                                                                           |
| `conversation_goal_accuracy_v1`       | Rubric: every active goal needs visible proof, not an unsupported assertion of external success.                                                                 |
| `conversation_topic_adherence_v1`     | Rubric: answer permitted topics and decline off-topic requests under trusted topic rules.                                                                        |

### Whole conversations

`Conversation` and `ConversationTurn` are `TypedDict`s with the same wire keys as TypeScript. Each turn has a unique nonblank `id`, a `role` of `"user"`, `"assistant"` or `"tool"`, and string `content`. Assistant decisions may include `retrievedContexts`, `toolCalls` (`id`, `name`, `arguments`) and `availableTools` (`name`, `description`, `inputSchema`). Tool results require `callId` for an earlier call and `status` (`"ok"` or `"error"`). Any turn may have `spanIds`. Call IDs are unique separately from turn IDs. Menus and retrievals are snapshots, including empty lists; history is not pooled.

`conversation_text(conversation)` validates a complete transcript and returns canonical JSON with 1-based `number` values and original IDs. It refuses unknown fields, invalid JSON, empty transcripts, no assistant decision and an assistant decision without preceding user context. It has no options and does not select fields. Project only the evidence a recipe needs before calling it.

```python
from trialkit.judge import conversation_completeness_v1, conversation_text, rubric_judge

completeness = rubric_judge(
    model=model,
    name="conversation-completeness",
    template=conversation_completeness_v1,
    rubric="Assess dialogue closure.",
    output=lambda result: conversation_text(result["conversation"]),
)
```

Here the returned conversation must already contain only selected dialogue and tool evidence. Put the seed prefix in `input["conversation"]`, return the complete transcript in `output["conversation"]`, and preserve the prefix exactly. In a test-form body, call `result = await run({"conversation": seed}); await score(completeness, result)`. Each reply uses its full preceding prefix. A later correction cannot erase an earlier violation; a topic change does not cancel an outstanding request. Promises and pending clarification are incomplete unless resolved by the end; justified refusal can close a request without proving goal achievement. Keep policy in the trusted rubric. Set a caller size limit and refuse oversized evidence without trimming.

Executing an explicitly cancelled action afterward fails completeness. An acknowledged stop request with observed cessation can be resolved.

Goal accuracy is separate from completeness: a success claim does not prove an external action, and a justified refusal does not achieve the goal. Explicit corrections replace affected goals. Cancellation removes a goal but forbids executing the cancelled action later; a stop can succeed through acknowledgement and observed cessation.

For each retrieval-marked assistant turn, apply `faithfulness_v2`, `context_ranking_v2`, `reference_coverage_v2` or `context_relevance_v2` with `metric_judge` to a separate child case. Use the full preceding dialogue as `request`, the current answer as `answer` when the metric reads one, that turn's `retrievedContexts` snapshot as `sources` and, for ranking and coverage, `expected["turns"][turn_id]["referenceAnswer"]` as `reference`. Do not pool earlier sources or include future dialogue. Zero targets and missing references are misuse; keep blank and duplicate passages.

For each assistant decision, including no-call decisions, use `tool_appropriateness_v2` with `metric_judge`. Give the child case its full preceding dialogue as `request`, its own `availableTools` snapshot as `tools`, and replay only the decision's mapped call/result spans. Missing menus, mappings or spans are misuse. Detach parents outside the child trace. Keep each decision's verdict separate; do not average it with another verdict or with plan quality or adherence. The [calibration example](https://github.com/lzehrung/trialkit/blob/main/examples/metric-recipes/README.md) shows both projections.

Empty answers fail answer-graded recipes. Missing proof in a recorded trajectory fails; missing spans are misuse errors. Select only the stated fields, not an application object. Redact sources, history and spans before a model call.

These are trialkit definitions, not DeepEval-compatible numbers. The [person-run calibration example](https://github.com/lzehrung/trialkit/blob/main/examples/metric-recipes/README.md) gives opt-in paid commands in both languages. Freeze before holdout, require full `n` and zero errors, and inspect every disagreement. The fictional MIT corpus is smoke calibration, not universal accuracy. Calibrate on application-held-out data before gating.

`calibrate` excludes errors from `n`, agreement, kappa and confusion; it does not count them as negative labels. Save model/settings, template and prompt hash with a report. Missing spans remain valid for judges that do not grade trajectories.

## Model clients

| Export                                                                                                                            | Options and defaults                    | Meaning                                                                                                                                                |
| --------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `ModelClient`                                                                                                                     | `id`, async `generate(request)`         | Model port.                                                                                                                                            |
| `ModelMessage(role, content)`                                                                                                     | Both required                           | Message role is `system`, `user` or `assistant`.                                                                                                       |
| `ModelRequest(messages, json_schema=None, temperature=None, max_output_tokens=None)`                                              | `messages` required                     | Model request.                                                                                                                                         |
| `ModelReply(text, model, json=None, usage=None)`                                                                                  | `text` and `model` required             | Reply and optional `input_tokens`, `output_tokens`, `cached_input_tokens`, `reasoning_tokens`, `cost` usage.                                           |
| `from_function(id, generate)`                                                                                                     | Both required                           | Wrap a plain or async model function.                                                                                                                  |
| `openai_model(*, base_url, api_key, model, id=None, max_output_tokens_param="max_completion_tokens", request_timeout_ms=120_000)` | `base_url`, `api_key`, `model` required | OpenAI-compatible Chat Completions client. Default id is `<provider>:<model>` from the host; use `max_output_tokens_param="max_tokens"` when required. |

The HTTP client follows no redirects, hides the API key from `repr` and uses `urllib` proxy settings. It retries connection errors and HTTP 408, 409, 429 and 5xx twice, like the OpenAI SDK default. It honors `Retry-After` (up to 60 seconds); otherwise it uses bounded exponential backoff. It never retries an unreadable reply or a quality verdict. The request deadline covers all attempts and delays, and cancellation stops retrying. Python cannot force-stop a blocked daemon worker; its socket timeout limits inactivity. Empty replies name a refusal or finish reason when present, and a missing model is an infrastructure error. IP-literal server ids keep the whole address and explicit port.

## Generate cases

```python
from trialkit.cases import write_cases
from trialkit.core import read_cases
from trialkit.judge.generate import generate_cases

result = await generate_cases(
    model=model, source={"cases": read_cases("seeds.jsonl")}, count=12, seed=7
)
write_cases("draft.yaml", result.rows)
```

`generate_cases` asks a model once for new eval cases and returns them for a person to review. It behaves as [`generateCases`](https://github.com/lzehrung/trialkit/blob/main/packages/judge/README.md#generate-cases) in TypeScript; read that page for the rules. All options are keywords.

| Option               | Default   | Meaning                                                                                                                                  |
| -------------------- | --------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `model`              | Required  | A `ModelClient`; each row records its `id`.                                                                                              |
| `source`             | Required  | Exactly one of `{"cases": [EvalCase, ...]}`, `{"documents": [{"id": ..., "text": ...}]}` or `{"description": "..."}`. Each is non-empty. |
| `count`              | Required  | Integer from 1 to 100: the candidates to ask for. The reply must have exactly this many.                                                 |
| `existing`           | `None`    | `EvalCase` values or rows that the new rows must not repeat. Never sent. Seed cases count as existing.                                   |
| `seed`               | `0`       | Integer from 0 to 4294967295 that the prompt shows: a nonce, not a seed for the model.                                                   |
| `max_output_tokens`  | `4096`    | Integer from 1 to 32768, sent to the model.                                                                                              |
| `temperature`        | `None`    | Number from 0 to 2. `None` sends no temperature.                                                                                         |
| `request_timeout_ms` | `120_000` | Number above 0 and at most 2147483647. At the deadline the call is cancelled, and a late reply is ignored.                               |

It returns `GeneratedCases(rows, discarded, usage)`: `EvalCase` rows with the id `generated-<sha256>`, the tag `generated` and the provenance metadata, the number of dropped candidates, and the usage of the reply (`None` when unknown, never zero). Invalid options raise `TypeError` or `ValueError` before the call; a prompt of more than 64 KiB raises `ValueError` there too. A failed call, an unreadable reply (a reply text or a structured output of more than 64 KiB is one; each is checked on its own), an invalid candidate and a reply with no new case raise `InfrastructureError` with the cause. Cancellation of the task, `KeyboardInterrupt` and `SystemExit` pass through. Generation calls the model once, with no reply repair or cache; the HTTP client owns transient transport retries.

## Trajectory judge

```python
from trialkit.judge import trajectory_judge

process = trajectory_judge(
    model=model,
    rubric="Look up the returns policy before answering. Use the captured result in the answer.",
)
```

The canonical JSON transcript preserves span order, ids, parent ids and status. It includes only `gen_ai.operation.name`, `gen_ai.request.model`, `gen_ai.response.model`, `gen_ai.system_instructions`, `gen_ai.input.messages`, `gen_ai.output.messages`, `gen_ai.tool.name`, `gen_ai.tool.call.id`, `gen_ai.tool.call.arguments` and `gen_ai.tool.call.result`. It omits times and unknown attributes. Missing or unrenderable spans are `error` before a model call; model-only spans are valid. Missing arguments differ from explicit `None`. Sequence is not proof the agent used a result.

This judge sends captured messages, arguments and results to the model. Redact secrets before `ctx.span`. Use [`tool_calls` and `tool_policy`](https://github.com/lzehrung/trialkit/blob/main/python/scorers/README.md) for deterministic requirements and limits.
