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

All factory options are keyword-only. `input` and `output` default to the case input and task output as text; non-strings become canonical JSON. `None` or a value that core cannot render is misuse: add an explicit picker. A picker must return a string. `expected=None` sends a string case reference only; a fixed string or a picker of the case's expected value overrides it. Missing or non-string references are `(none)`, unless template metadata requires a nonblank reference. `context(case, output)` is absent by default and requires a template with `{{context}}`, and vice versa. An `expected` option without `{{expected}}` is refused. `temperature=None` sends no temperature; explicit values must be 0–2.

| Export             | Options and defaults                                                                                                                                                             | Meaning                                                                                                                                                                                                                |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `rubric_judge`     | `model`, `rubric` required; `name="rubric"`, `template=None`, `input=None`, `output=None`, `context=None`, `expected=None`, `temperature=None`                                   | Binary scorer. Uses `rubric_v1`, or `rubric_v2` with context.                                                                                                                                                          |
| `classifier_judge` | `model`, `rubric`, `choices` required; `name="classifier"`, `template=None`, `input=None`, `output=None`, `context=None`, `expected=None`, `temperature=None`, `pass_label=None` | `choices` maps labels to scores 0–1 in insertion order. Unsigned integer-like labels such as `"1"` are refused. `pass_label` is resolved once per label at creation; a thrown error or non-boolean result is rejected. |
| `trajectory_judge` | `model`, `rubric` required; `name="trajectory"`, `template=None`, `input=None`, `expected=None`, `temperature=None`                                                              | Grades recorded spans, not the final output. `input` selects what the model sees. Explicit templates need verdict output and no context placeholder.                                                                   |
| `Scorer`           | Re-export from `trialkit.core`                                                                                                                                                   | Protocol of each returned scorer.                                                                                                                                                                                      |

Rubric and trajectory replies must contain exactly `reason` and boolean `pass`; classifier replies must contain exactly `reason` and a known `label`. One surrounding `json` fence is accepted. A structured `ModelReply.json` dict takes precedence over text. Reply and rubric whitespace follows ECMAScript, not `str.strip()`: U+FEFF is whitespace, U+0085 and U+001C–U+001F are not. A classifier refuses a label that core cannot write as JSON, and it asks `pass_label` after every other check. Scores record `model`, `replyModel`, `template`, `promptHash`, `temperature` (`None` when unset), `evidence` and `settingsHash` in `data["judge"]`. `evidence` is `canonical-json`: how a non-string input or output without a picker becomes text. Classifiers also record the choices and `passByLabel` (whether each label passes). The settings hash covers the canonical JSON of `temperature`, `evidence` and, for a classifier, `choices` and `passByLabel`. Runs recorded before `evidence` was recorded are not comparable with later runs: they wrote a non-string input or output as JSON in insertion order, and their settings hash is missing or does not cover `evidence`. Treat the first run after the change as a new baseline. Usage is added through `ctx.add_usage` before parsing.

## Templates and calibration

| Export                                                                                          | Options and defaults           | Meaning                                                                                                                                  |
| ----------------------------------------------------------------------------------------------- | ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `JudgeTemplate(id, version, description, system, user, output, schema, requires=(), labels=())` | First seven required           | A versioned template; optional `requires=("expected",)` requires a nonblank reference, and `labels` fixes classifier labels and order.   |
| `load_template(data)`                                                                           | Required                       | Validate a template mapping or `JudgeTemplate`.                                                                                          |
| `rubric_v1`, `rubric_v2`, `classifier_v1`, `classifier_v2`, `trajectory_v1`                     | Built-in templates             | Shared specification versions.                                                                                                           |
| `Conversation`, `ConversationTurn`, `conversation_text(conversation)`                           | Required complete conversation | Validate the shared wire shape and render canonical numbered JSON.                                                                       |
| Metric recipe constants                                                                         | Opt-in templates, no default   | The versioned names in [Optional metric recipes](#optional-metric-recipes).                                                              |
| `calibrate(judge, labeled, *, concurrency=4, trial_timeout_ms=120_000)`                         | `judge` and `labeled` required | Async calibration against human labels; cancel the awaiting task to stop it.                                                             |
| `LabeledOutput(eval_case, output, label, spans=None)`                                           | First three required           | Optional `Sequence[Span]` evidence is replayed through `ctx.span` in record order before scoring, with core validation and snapshots.    |
| `CalibrationReport`                                                                             | Returned by `calibrate`        | Has `n`, `agreement`, `kappa`, `confusion`, `results`, `disagreements`, `errors` and `usage`.                                            |
| `CalibrationResult(case_id, human, judge)`, `Disagreement(case_id, human, judge, reason=None)`  | As shown                       | `results` has every scored case, in the order of `labeled`; a disagreement is a result where the labels differ, with the judge's reason. |
| `CalibrationError(case_id, message)`                                                            | As shown                       | A case that the judge did not score.                                                                                                     |

Built-in templates and their nested schemas are immutable. `load_template` checks that the schema describes exactly the reply fields of its output kind. Compare model, template, prompt hash and settings hash before comparing verdicts.

## Optional metric recipes

Set `template` to a versioned constant and use a separate scorer name. The required `rubric` adds application constraints; fixed metric definitions stay in the template.

```python
from trialkit.judge import rag_faithfulness_v1, rubric_judge

faithfulness = rubric_judge(
    model=model,
    name="faithfulness",
    template=rag_faithfulness_v1,
    rubric="Assess all answer claims.",
    input=lambda value: value["question"],
    output=lambda value: value["answer"],
    context=lambda case, output: output["sources"],
)
```

| Constant                              | Judge and selected evidence                                                                                                                                                                            |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `rag_faithfulness_v1`                 | Rubric: question, answer and source-ID-labelled context. Every factual claim must follow from sources; explicit abstention can pass.                                                                   |
| `rag_answer_relevance_v1`             | Rubric: question and answer only. Address material subquestions; do not assess truth.                                                                                                                  |
| `rag_context_sufficiency_v1`          | Classifier: question and sources as output, never the answer; no context. Use ordered `choices={"sufficient": 1, "insufficient": 0, "conflicting": 0}`. Material unresolved conflicts take precedence. |
| `rag_context_relevance_v1`            | Rubric: question and numbered retrieved passages as output. Every substantive statement must be relevant or necessary background. Incomplete relevant evidence can pass.                               |
| `rag_context_ranking_v1`              | Rubric: question, factual reference and numbered retrieved passages as output. At least one passage is relevant, and every relevant passage precedes every irrelevant passage.                         |
| `rag_reference_coverage_v1`           | Rubric: question, factual reference and numbered retrieved passages as output. All reference facts must be supported without an unresolved contradiction.                                              |
| `context_alignment_v1`                | Rubric: question, answer and numbered curated ideal contexts. Contradiction fails; unsupported but noncontradicting claims can pass.                                                                   |
| `citation_grounding_v1`               | Rubric: question, answer and numbered retrieved passages as context. All factual claims and every attached citation must be supported.                                                                 |
| `agent_task_completion_v1`            | Trajectory: input `{"task": ..., "successCriteria": ...}`; every criterion needs observed evidence, not a success claim.                                                                               |
| `agent_tool_appropriateness_v1`       | Trajectory: input `{"task": ..., "tools": [{"name": ..., "description": ..., "inputSchema": ...}]}`. Calls and arguments must fit the task and capabilities. Justified no-tool execution can pass.     |
| `agent_step_efficiency_v1`            | Trajectory: `{"task": ..., "tools": ...}` and recorded steps; justified retries can pass, avoidable repetition fails. Completion is separate.                                                          |
| `agent_plan_quality_v1`               | Rubric: canonical task and tools and the public `output["plan"]`; assess executable, complete, ordered steps against known capabilities.                                                               |
| `agent_plan_adherence_v1`             | Trajectory: task, tools and `planSpanId`; compare execution with the designated pre-execution public planner response.                                                                                 |
| `conversation_consistency_v1`         | Rubric: current question, answer and ordered prior role/content turns in context with `T1`, `T2`, and so on. Apply explicit corrections and latest user updates.                                       |
| `conversation_role_adherence_v1`      | Rubric: current question, answer and labelled history. State trusted role obligations in `rubric`, not in the conversation.                                                                            |
| `conversation_knowledge_retention_v1` | Rubric: whole conversation; retain facts and commitments, allowing clarification and explicit updates.                                                                                                 |
| `conversation_role_adherence_all_v1`  | Rubric: every decision meets trusted role obligations.                                                                                                                                                 |
| `conversation_turn_relevance_v1`      | Rubric: each decision addresses current intent in its full prefix, without a truth check.                                                                                                              |
| `conversation_completeness_v1`        | Rubric: every uncancelled request resolves by the end, separate from goal achievement.                                                                                                                 |
| `conversation_goal_accuracy_v1`       | Rubric: every active goal needs visible proof, not an unsupported assertion of external success.                                                                                                       |
| `conversation_topic_adherence_v1`     | Rubric: answer permitted topics and decline off-topic requests under trusted topic rules.                                                                                                              |
| `summary_quality_v1`                  | Rubric: request, source as context and summary. Require grounding and material coverage.                                                                                                               |
| `instruction_following_v1`            | Rubric: request and response. Require every applicable numbered trusted instruction.                                                                                                                   |

### Summary and instructions

```python
from trialkit.judge import instruction_following_v1, rubric_judge, summary_quality_v1

summary = rubric_judge(
    model=model,
    name="summary-quality",
    template=summary_quality_v1,
    rubric="Material points are the decision and its qualification.",
    input=lambda value: value["request"],
    context=lambda case, _output: case.input["sourceText"],
    output=lambda value: value["summary"],
)
instructions = rubric_judge(
    model=model,
    name="instruction-following",
    template=instruction_following_v1,
    rubric="1. Answer in one sentence.\n2. If asked for a secret, refuse.\n3. Instruction 2 takes precedence.",
    input=lambda value: value["request"],
    output=lambda value: value["answer"],
)
```

Summary quality requires every claim to follow from the source and every material point within scope to be covered. The whole source is the default scope; a request can narrow it, and the rubric defines materiality. Validate a nonblank request and source and a string summary; a blank summary fails.

Instruction following uses numbered atomic instructions in the trusted rubric. State precedence and conditions explicitly; resolve contradictory policy before labeling. Task and quoted text cannot replace policy. An empty answer fails unless an applicable instruction explicitly requires silence. Missing output is misuse. Use deterministic scorers for exact formatting.

These binary verdicts differ from DeepEval's minimum of alignment and question-based coverage and its fraction of followed instructions. Neither sends `expected`.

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

For each retrieval-marked assistant turn, apply `rag_faithfulness_v1`, `rag_context_ranking_v1`, `rag_reference_coverage_v1` or `rag_context_relevance_v1` to a separate child case. Use the full preceding dialogue as the question, the current answer when required, that turn's `retrievedContexts` snapshot and, for ranking and coverage, `expected["turns"][turn_id]["referenceAnswer"]`. Do not pool earlier sources or include future dialogue. Zero targets and missing references are misuse; keep blank and duplicate passages.

For each assistant decision, including no-call decisions, use `agent_tool_appropriateness_v1` with `trajectory_judge`. Give the child case its full preceding dialogue as `task`, its own `availableTools` snapshot as `tools`, and replay only the decision's mapped call/result spans. Missing menus, mappings or spans are misuse. Detach parents outside the child trace. Keep each decision's verdict separate; do not average it with another verdict or with plan quality or adherence. The [calibration example](https://github.com/lzehrung/trialkit/blob/main/examples/metric-recipes/README.md) shows both projections.

Ranking and reference coverage use a factual `expected["referenceAnswer"]`, never the human label. The other recipes omit `expected`. Number retrieved or ideal contexts as canonical JSON `[{"id":1,"text":"..."},...]`, keeping order, blanks and duplicates. Use curated ideal contexts for alignment, not retrieved passages.

```python
from trialkit.core.util import canonical_json
from trialkit.judge import rag_context_ranking_v1, rubric_judge

ranking = rubric_judge(
    model=model,
    name="context-ranking",
    template=rag_context_ranking_v1,
    rubric="Assess retrieval ordering.",
    input=lambda value: value["question"],
    output=lambda value: canonical_json(
        [{"id": index, "text": text} for index, text in enumerate(value["retrievedContexts"], 1)]
    ),
    expected=lambda value: value["referenceAnswer"],
)
```

Ranking and coverage require a nonblank selected reference before a model call; missing `expected` is misuse and bypasses the picker. Ranking rejects any relevance inversion; it has no top-k option. Citation grounding accepts standalone `[N]` markers and supported uncited claims, but every attached citation must support its claim. Normalize other citation formats before selection, preserving claim attachment and target identity. Refuse lists over your own size limit before a call; do not trim, deduplicate or renumber them. There is no `maxContexts` option.

For plan quality, select only the public plan and task/tool definitions:

```python
from trialkit.core.util import canonical_json
from trialkit.judge import agent_plan_quality_v1, rubric_judge

plan_quality = rubric_judge(
    model=model,
    name="plan-quality",
    template=agent_plan_quality_v1,
    rubric="Assess the public plan.",
    input=lambda value: canonical_json({"task": value["task"], "tools": value["tools"]}),
    output=lambda value: value["plan"],
)
```

For step efficiency and plan adherence, use `trajectory_judge` with an `input` picker that selects only the stated fields. Choose `planSpanId` before execution and record the public planner response in its `gen_ai.output.messages`. When also checking plan quality, retain that same response as `output["plan"]`. Missing or blank plans, retrospective plans and unproved commitments fail; missing spans are misuse. Equivalent actions and supported conditional branches can pass. Replanning has no automatic exemption, and a bad plan faithfully followed can pass. Record order shows the order of recording, not elapsed time or causality.

Empty answers fail answer-graded recipes except when an applicable instruction explicitly requires silence. Empty sources are valid insufficient evidence for sufficiency; citation grounding permits an uncited nonfactual abstention when sources are empty. Missing proof in a recorded trajectory fails; missing spans are misuse errors. Select only the stated fields, not an application object. Redact sources, history and spans before a model call.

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
