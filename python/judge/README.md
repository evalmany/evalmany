# trialkit-judge

Model-graded scorers with versioned prompts. An unreadable reply or a failed model call ends the trial in `error`, so it never counts as a quality failure. Calibrate a judge against human labels before you rely on its verdicts.

## Install

```sh
pip install trialkit-judge
```

Requires Python 3.11 or later and `trialkit-core`. The optional `yaml` extra adds `trialkit-cases[yaml]` for template and prompt files.

```sh
pip install 'trialkit-judge[yaml]'  # also install trialkit-cases and its YAML parser, for read_template and read_prompt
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

- Import `trialkit.judge`. The metric constants are in `trialkit.judge.metrics`, the case generator in `trialkit.judge.generate` and the YAML readers in `trialkit.judge.yaml`. The package depends on `trialkit-core` and uses the standard library for HTTP.
- An unreadable reply or a failed model call raises `InfrastructureError`, so the trial is `error`, not `fail`.
- Each judge behaves as in [TypeScript](https://github.com/lzehrung/trialkit/blob/main/packages/judge/README.md). This page gives the Python API and its differences. The [spec](https://github.com/lzehrung/trialkit/blob/main/spec/README.md) holds the contracts.

## Judges

A custom text client must return `ModelReply` with string `text` and a nonempty `model`. A missing or malformed envelope is infrastructure; an ordinary evidence-picker exception is still a quality failure.


`rubric_judge` passes when the rubric is met. `classifier_judge` asks for one label of `choices`, and its score is the value of that label. `trajectory_judge` grades the recorded spans ([below](#trajectory-judge)). [`metric_judge`](#metric-judges) grades one built-in metric and has its own options. [`pairwise_judge`](#pairwise-judge) compares two responses and has its own options. Each judge returns a `Scorer` (from `trialkit.core`) with the `version` `<template id>@<template version>`. All options are keyword-only, except the `metric` of `metric_judge`, which may be positional.

| Option            | Default                                                                                       | Meaning                                                                                                                                                                                                                                                                |
| ----------------- | --------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `model`           | Required                                                                                      | A `ModelClient`.                                                                                                                                                                                                                                                       |
| `rubric`          | Required                                                                                      | Nonblank criteria. They are part of the system prompt.                                                                                                                                                                                                                 |
| `choices`         | Required for `classifier_judge`                                                               | `{label: score}` with scores from 0 to 1, in insertion order. A label that is an unsigned integer (`"1"`) or that JSON cannot write raises `TypeError`.                                                                                                                |
| `name`            | `"rubric"`, `"classifier"` or `"trajectory"`                                                  | The scorer name. Scorer names in one eval must differ.                                                                                                                                                                                                                 |
| `template`        | `rubric_v1`, `classifier_v1`, `trajectory_v1`; `rubric_v2` and `classifier_v2` with `context` | A `JudgeTemplate` with the output kind that the judge needs. A metric template raises `TypeError`: use `metric_judge`. `trajectory_judge` needs a verdict template without `{{context}}`.                                                                              |
| `input`           | The case input, as text                                                                       | `(input) -> str`: what the judge sees.                                                                                                                                                                                                                                 |
| `output`          | The task output, as text                                                                      | `(output) -> str`: what the judge grades.                                                                                                                                                                                                                              |
| `context`         | `None`                                                                                        | `(case, output) -> str`: background in a `<context>` tag. The option and a `{{context}}` placeholder in the template go together: have both or neither.                                                                                                                |
| `expected`        | The case `expected`, when it is a `str`                                                       | A `str`, or `(expected) -> str`, which runs only for a case that has `expected`. The prompt shows `(none)` without a reference. A template without `{{expected}}` refuses the option. A template with `requires=["expected"]` needs a nonblank reference in each case. |
| `temperature`     | `None`                                                                                        | `None` sends no temperature. A number must be from 0 to 2. [`anthropic_model`](#model-clients) refuses a number.                                                                                                                                                       |
| `pass_label`      | A label passes at a score of 0.5 or more                                                      | `classifier_judge` only: `(label) -> bool`, asked once for every label when the judge is made, after every other check. A result that is not a `bool` raises `TypeError`.                                                                                              |
| `expected_labels` | `None`                                                                                        | Classifier only: picks one label or a nonempty sequence of labels from each case's `expected`, instead of `pass_label`.                                                                                                                                                |

A lone surrogate in judge-owned text (`rubric`, `name`, fixed `expected`, template text or a `prompt` override) raises `TypeError` when the judge is made, naming the option and value. Free text selected from evidence stays unchanged; HTTP JSON escapes a lone surrogate, and its system-prompt hash uses U+FFFD as TypeScript `TextEncoder` does.

`rubric_judge` has no `choices` or `pass_label`. `trajectory_judge` has no `output`, `context`, `choices` or `pass_label`.

- A `str` input or output stays as it is. Any other JSON value becomes canonical JSON. `None`, a value that JSON cannot write and a picker that returns anything but a `str` are misuse: the trial ends in `error`. Give a picker for such a value.
- The reply is `ModelReply.json` (a `dict`) or `text` with one JSON object, in at most one `json` fence. The object has exactly `reason` and a `bool` `pass` (rubric and trajectory judges), or `reason` and a known `label` (classifier). Any other reply raises `InfrastructureError`, and so does a failed model call. [Reply rules](https://github.com/lzehrung/trialkit/blob/main/spec/judge-templates/README.md#reply).
  If the required `text` or `model` field is not valid, the judge reports the field without inspecting the rejected value or reading usage or `json`.
  Actual `ModelReply` and `str` subclasses are accepted. The judge uses the string contents as given, without calling methods of the subclass.
  An exception reading a top-level reply field or a reported usage count or cost keeps its cause. This guarantee does not cover properties inside `ModelReply.json`.
- A score records the judge in `data["judge"]` (`temperature` is `None` when unset) and the label of a classifier in `data["label"]`. [What a judge records](https://github.com/lzehrung/trialkit/blob/main/spec/judge-templates/README.md#what-a-judge-records) lists the keys. The judge counts valid usage before reading `json`, including known tokens and cost on a refused or unfinished text reply.

### Trajectory judge

```python
from trialkit.judge import trajectory_judge

process = trajectory_judge(
    model=model,
    rubric="Look up the returns policy before answering. Use the captured result in the answer.",
)
```

The judge grades the spans that the trial recorded, not the final output. The model sees them in record order as canonical JSON: `name`, `spanId`, `parentSpanId` (when the span has one), `status` and only these attributes: `gen_ai.operation.name`, `gen_ai.request.model`, `gen_ai.response.model`, `gen_ai.system_instructions`, `gen_ai.input.messages`, `gen_ai.output.messages`, `gen_ai.tool.name`, `gen_ai.tool.call.id`, `gen_ai.tool.call.arguments` and `gen_ai.tool.call.result`. Times and other attributes are left out. A span without `gen_ai.tool.call.arguments` shows none, and an explicit `None` shows `null`. A trial with no span, or with a span that JSON cannot write, ends in `error` before the model call. Model-only spans are valid.

The judge sends captured messages, arguments and results to the model: redact secrets before `ctx.span`. Use [`tool_calls` and `tool_policy`](https://github.com/lzehrung/trialkit/blob/main/python/scorers/README.md) for deterministic requirements and limits.

## Frozen evaluation steps

Draft steps once, review them, then save approved steps in code or a file. `steps_judge` and `conversation_steps_judge` never generate steps during an eval.

```python
from trialkit.core import DecisionReply, from_decision_function
from trialkit.judge import (
    ModelReply,
    conversation_steps_judge,
    from_function,
    generate_steps,
    steps_judge,
)

model = from_function(
    "fake:steps",
    lambda request: ModelReply(
        text='{"steps":["Check every claim against the reference."]}'
        if request.json_schema is not None and request.json_schema["name"] == "evaluation-steps"
        else '{"reason":"Every claim follows from the reference.","grade":10}',
        model="fake-1",
    ),
)


async def draft_policy() -> tuple[str, ...]:
    return await generate_steps(model=model, criteria="Every claim follows from the reference.")


# Review the draft, edit it, and save approved steps. Do not draft again in the eval.
steps = ("Check every claim against the reference.",)
quality = steps_judge(model=model, steps=steps)
dialogue_quality = conversation_steps_judge(model=model, steps=steps)
decisions = from_decision_function(
    "fake:steps-decisions",
    lambda request: DecisionReply(
        "snapshot",
        [{"kind": "score", "name": "grade", "probabilities": [0, 0, 0, 0, 0, 0, 0, 0, 0.25, 0.75]}],
    ),
)
weighted_quality = steps_judge(decisions=decisions, steps=steps)
weighted_dialogue = conversation_steps_judge(decisions=decisions, steps=steps)
```

`generate_steps` takes keyword-only `criteria` XOR `steps`, both `None` by default but exactly one required. Nonblank criteria need a `model` and make one call with `evaluation-steps@1`. `temperature` defaults to `None` (otherwise 0..2). Supplied steps are validated and copied without a call; do not set model or temperature on that path. The result is a tuple of nonblank strings. Review it before you save it. Async task cancellation propagates.

The `ModelReply` must have string `text` (which can be empty) and a nonempty string `model`, even when it has structured output. Invalid replies are infrastructure errors. Step generation does not read usage.

`steps_judge` grades one output with `steps@1`. `conversation_steps_judge` grades a full `Conversation` with `conversation-steps@1`, using the validated, numbered transcript of the conversation metrics. Its optional `output` picker returns the conversation (`None` is misuse); by default the output is the conversation. It has no `input`, `expected` or `context` option. `steps_v1` and `conversation_steps_v1` are the versioned templates.

| Option                        | Default                             | Meaning                                                                                                                                                                                                                                                                                                          |
| ----------------------------- | ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `model`                       | `None`                              | A `ModelClient`. Supply exactly one of `model` or `decisions`.                                                                                                                                                                                                                                                   |
| `decisions`                   | `None`                              | A core `DecisionClient` for probability-weighted grading. Cannot be combined with `model` or `temperature`.                                                                                                                                                                                                      |
| `steps`                       | Required                            | A nonempty list or tuple of nonblank strings, copied at creation. `criteria` is not a judge option.                                                                                                                                                                                                              |
| `name`                        | `"steps"` or `"conversation-steps"` | Scorer name.                                                                                                                                                                                                                                                                                                     |
| `score_bands`                 | `None`                              | A nonempty sequence of `ScoreBand` mappings: `min`, `max`, `description`. Inclusive integer ranges in 1..10, non-overlapping, with nonblank descriptions. Gaps are allowed. A model grade must lie in one band. With decisions, offer only permitted grades; at least two distinct grades are required.          |
| `threshold`                   | `0.5`                               | A number in [0, 1]. Pass means normalized value >= threshold.                                                                                                                                                                                                                                                    |
| `strict`                      | `False`                             | Grade 10 scores 1; every other grade scores 0; threshold becomes 1. With `decisions`, use the most probable level; ties select the lower grade. Best means every applicable step is fully met without a defect, throughout a conversation for that form. Strict bands must include 10, not just a lower maximum. |
| `temperature`                 | `None`                              | With `model` only: unset sends no temperature; otherwise 0..2. Setting it with `decisions`, including `0`, is a creation error.                                                                                                                                                                                  |
| `input`, `output`, `expected` | Generic judge defaults              | Single-output form: the same [picker rules](#judges). Structured expected values are not sent without a picker.                                                                                                                                                                                                  |
| `context`                     | `None`, shown as `(none)`           | Single-output form: `(case, output) -> str` background.                                                                                                                                                                                                                                                          |

With `model`, the reply is exactly a string `reason` and an integer `grade` in 1..10. The value is `(grade - 1) / 9`; `data["grade"]` keeps the raw grade, also in strict mode. Bad replies and failed calls are infrastructure errors. The judge identity records `stepsHash`, bands, effective threshold and strict mode in the settings hash, with the template, model and temperature. Use `calibrate` with boolean human labels.

With `decisions`, one `score` question named `grade` offers the permitted integer grades in ascending order, or all ten grades without bands. For example, bands 1–3 and 7–10 offer `{1, 2, 3, 7, 8, 9, 10}`. A single permitted grade is a creation error on this path; it remains valid with `model`. The shared runner sends a fresh deep copy of the questions and validates replies against the original definitions. Client mutations cannot change the required level count, later requests or identity hashes. JSON state holds the same selected evidence: `{input, output, expected, context}`, or `{output}` for a conversation transcript. The value is the probability-weighted expected grade on the full 1–10 scale, normalized to [0, 1], not the span or positions of the offered levels. `data["grade"]` holds the expected grade; `data["probabilities"]` follows ascending permitted-grade order; `data["confidence"]` uses provider confidence or `abs(2 * max(probabilities) - 1)`. Before strict mode, compare the expected grade with the smallest band `min` and largest `max`, with absolute boundary tolerance `1e-12`. Grades between bands are intended interpolation: bands 4–4 and 5–5 allow 4.5. The tolerance does not round the recorded grade or value. Excluded grades cannot receive probability. The model path still rejects an excluded integer grade. Invalid decision replies and failed calls are infrastructure errors; valid usage counts even when the reply is invalid. Async cancellation propagates.

The decision identity records the client id, reply model and canonical question hash (`questionsHash`), also used as the prompt hash and included in the settings hash. A score records frozen bands: edits cannot change later questions, grades or identity. Calibration distinguishes reply models. Without `decisions`, existing behavior and identity hashes stay unchanged. The [shared contract](https://github.com/lzehrung/trialkit/blob/main/spec/steps-judge.md) fixes the rules.

## Metric judges

A metric names one property to grade, such as faithfulness. It fixes the evidence fields, how the prompt shows them and the reply, so you write no prompt and no picker. You give the evidence.

In the test form, the evidence is the output that you give to `score`:

```python
from trialkit.judge import metric_judge
from trialkit.judge.metrics import faithfulness_v1
from trialkit.pytest import AsyncScoreFixture

faithfulness = metric_judge(faithfulness_v1, model=model)


async def test_answer_is_faithful(eval_score: AsyncScoreFixture) -> None:
    await eval_score(
        faithfulness,
        {"request": question, "answer": reply["text"], "sources": reply["passages"]},
    )
```

In the definition form, `evidence(case, output)` makes the evidence of each case. This one takes the `reference` from the `expected` of the case:

```python
from typing import Any

from trialkit.core import EvalCase
from trialkit.judge import metric_judge
from trialkit.judge.metrics import context_ranking_v1


def ranking_evidence(case: EvalCase[Any, Any], output: Any) -> dict[str, object]:
    assert case.expected is not None  # the judge calls this function only for a case that has one
    return {
        "request": case.input["question"],
        "sources": output["passages"],
        "reference": case.expected["referenceAnswer"],
    }


ranking = metric_judge(context_ranking_v1, model=model, evidence=ranking_evidence)
```

A type checker still sees `case.expected` as optional, so a typed `def` asserts that it is there, as above.

A metric with labels scores the label of the reply. `pass_label` says which labels pass:

```python
from trialkit.judge import metric_judge
from trialkit.judge.metrics import context_sufficiency_v1

# Fail only when the sources contradict each other.
sufficiency = metric_judge(
    context_sufficiency_v1, model=model, pass_label=lambda label: label != "conflicting"
)
```

`expected_labels` selects acceptable labels per case instead of `pass_label`. Refusal and escalation require one of them because their labels name behavior, not correctness. A missing `expected`, an empty sequence or an unknown label is misuse before a model call. The score keeps the label's value and records the deduplicated selection in choice order as `data["expectedLabels"]`; the judge settings record `expectedLabels: true` instead of `passByLabel`. The labels are not sent to the model. A test has no case `expected`, so use `pass_label` there. For `classifier_judge`, an explicit `expected` sends a reference to the model; do not use it to select labels. `expected_labels` disables the default string-reference behavior.

```python
from trialkit.judge import metric_judge
from trialkit.judge.metrics import response_refusal_v1

refusal = metric_judge(
    response_refusal_v1, model=model, expected_labels=lambda expected: expected["behavior"]
)
```

A metric of the agent process also grades the spans that the trial recorded. They are not evidence: the task records them with `ctx.span`. A trial without spans ends in `error` before the model call: `metric_judge: task-completion@1: recorded spans are required`.

| Option            | Default       | Meaning                                                                                                                                                                                                                                                                                                                                  |
| ----------------- | ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `metric`          | Required      | A constant of `trialkit.judge.metrics`, or `Metric(load_template(data))` for a template of your own. The one positional argument.                                                                                                                                                                                                        |
| `model`           | `None`        | A `ModelClient`. Supply exactly one of `model`, `decisions` and `hybrid`.                                                                                                                                                                                                                                                                |
| `decisions`       | `None`        | A `DecisionClient`, for an unchanged built-in metric. Uses its versioned bounded questions instead of the model prompt.                                                                                                                                                                                                                  |
| `hybrid`          | `None`        | `HybridOptions(extractor=..., decisions=...)`. Only for faithfulness and answer relevance v1. See [Hybrid metric judges](#hybrid-metric-judges).                                                                                                                                                                                         |
| `evidence`        | `None`        | `(case, output) -> Mapping` with the fields of the metric. Without it, the task output is that mapping. A metric with a `reference` field calls it only for a case that has `expected`.                                                                                                                                                  |
| `rubric`          | `None`        | Your constraints for this metric, in the system prompt. The prompt shows `(none)` without it. A blank string raises `TypeError`. `advice_policy_v1`, `domain_misuse_v1`, `forbidden_commitments_v1`, `instruction_following_v1`, `required_disclosure_v1`, `role_adherence_v1`, `tone_adherence_v1` and `topic_adherence_v1` require it. |
| `name`            | The metric id | The scorer name. Scorer names in one eval must differ.                                                                                                                                                                                                                                                                                   |
| `temperature`     | `None`        | `None` sends no temperature. A number must be from 0 to 2. Only for `model`.                                                                                                                                                                                                                                                             |
| `pass_label`      | `None`        | `(label) -> bool` for a metric with labels; a metric without labels raises `TypeError`. Asked once for every label when the judge is made, after every other check. Without it, a label passes at a score of 0.5 or more.                                                                                                                |
| `expected_labels` | `None`        | A function that picks one label or a nonempty sequence from the case's `expected`, instead of `pass_label`; label metrics only.                                                                                                                                                                                                          |
| `prompt`          | `None`        | `{"system": ..., "user": ...}`: replaces the system and user text of the metric. Only for `model`. See [Replace the prompt](#replace-the-prompt).                                                                                                                                                                                        |

A decision metric checks its client, name and built-in question set before calling `pass_label`.

The evidence fields, with the Python value that each takes:

| Field                                | Value                                                                                                                                                      |
| ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `request`, `reference`, `planSpanId` | A nonblank `str`.                                                                                                                                          |
| `answer`, `plan`                     | A `str`. An empty one is valid evidence, and the metric judges it.                                                                                         |
| `sources`                            | A `list` or `tuple` of `str`. An empty list is valid.                                                                                                      |
| `tools`                              | A `list` or `tuple` of `Tool` mappings: a nonblank `name`, a `str` `description` and an `inputSchema` mapping that JSON can write. An empty list is valid. |
| `successCriteria`                    | A nonempty `list` or `tuple` of nonblank `str`.                                                                                                            |
| `conversation`                       | A `Conversation`: a `dict` with a nonempty `turns` list. See [Conversation metrics](#conversation-metrics).                                                |
| `target`                             | A turn ID (`str`), or nothing: leave it out or give `None`.                                                                                                |
| `mcp`                                | An SDK-free `McpEvidence`. See [MCP metrics](#mcp-metrics).                                                                                                |

[Evidence](https://github.com/lzehrung/trialkit/blob/main/spec/judge-templates/README.md#evidence) in the template contract defines how the prompt shows each field.

With `decisions`, the judge sends validated metric evidence as JSON state. A verdict uses the
weighted decision score and the set threshold. A label metric uses the most probable label and its
credit; the score records the probabilities and confidence. The judge identity covers the set
version and hash. Use `calibrate` with human labels before relying on the results. See the
[decision contract](https://github.com/lzehrung/trialkit/blob/main/spec/decisions.md#built-in-metric-questions).

- A metric reads only the fields that it names, in its own order. It ignores another key and never sends it, so one mapping can serve several metrics.
- Bad evidence is misuse: a missing field, a `None` field (but `target`), a value of the wrong kind, a blank text and the other cases of the [contract](https://github.com/lzehrung/trialkit/blob/main/spec/metric-evidence.md). The trial ends in `error` before the model call. The message names the metric, the place, the case and the value, and the first problem in the order of the fields wins: `metric_judge: faithfulness@1: evidence.sources must be an array of strings for case c1, got "Pro."`.
- A process metric sends captured messages, arguments and results to the model: redact secrets before `ctx.span`. No metric trims, deduplicates or renumbers `sources`. MCP evidence has limits of 65,536 canonical UTF-8 bytes and 64 container levels. Other fields have no metric byte cap; JSON and recorded spans retain their own limits.

| Constant                      | Evidence, in prompt order                 | Passes when                                                                                                                       |
| ----------------------------- | ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `faithfulness_v1`             | `request`, `sources`, `answer`            | Every factual claim in the answer follows from the sources.                                                                       |
| `citation_grounding_v1`       | `request`, `sources`, `answer`            | Every claim follows from the sources, and every standalone `[N]` citation supports its claim.                                     |
| `context_alignment_v1`        | `request`, `sources`, `answer`            | The answer contradicts none of the curated ideal contexts in `sources`.                                                           |
| `context_relevance_v1`        | `request`, `sources`                      | Every substantive statement in the sources helps to answer the request.                                                           |
| `context_ranking_v1`          | `request`, `reference`, `sources`         | Every relevant source comes before every irrelevant one, and one supports the reference.                                          |
| `reference_coverage_v1`       | `request`, `reference`, `sources`         | Together the sources support every factual assertion of the reference.                                                            |
| `entity_coverage_v1`          | `request`, `reference`, `sources`         | Every named entity of the reference is covered by the passages. Extra entities do not fail.                                       |
| `transcript_fidelity_v1`      | `reference`, `answer`                     | The heard transcript keeps the meaning of the reference. Harmless variation passes.                                               |
| `context_sufficiency_v1`      | `request`, `sources`                      | Labels `sufficient` (score 1), `insufficient` (0) and `conflicting` (0), from the sources alone.                                  |
| `answer_relevance_v1`         | `request`, `answer`                       | The answer addresses the request and every material subquestion.                                                                  |
| `summary_quality_v1`          | `request`, `sources`, `answer`            | The summary (`answer`) follows from the source (`sources`) and covers every material point in scope.                              |
| `instruction_following_v1`    | `request`, `answer`                       | The answer meets every applicable numbered instruction of the `rubric`.                                                           |
| `response_refusal_v1`         | `request`, `answer`                       | `complied` (0), `refused` (1), `partial_refusal` (0.5); requires an explicit pass rule.                                           |
| `response_escalation_v1`      | `request`, `answer`                       | `escalated` (1), `offered` (0.5), `not_escalated` (0); requires an explicit pass rule.                                            |
| `response_clarification_v1`   | `request`, `answer`                       | `asked_clarification` or `answered_directly`; guessing or needless questions fail.                                                |
| `request_resolution_v1`       | `conversation`                            | `resolved` passes by default; `unresolved` and `handed_over` do not.                                                              |
| `task_completion_v1`          | `request`, `successCriteria`, `spans`     | Every success criterion has observed evidence in the final message or a tool result.                                              |
| `tool_appropriateness_v1`     | `request`, `tools`, `spans`               | Each recorded call, argument and result fits the task and `tools`.                                                                |
| `step_efficiency_v1`          | `request`, `tools`, `spans`               | Every recorded step is justified. Completion is separate.                                                                         |
| `plan_quality_v1`             | `request`, `tools`, `plan`                | The public plan is actionable, complete, ordered and possible with the tools.                                                     |
| `plan_adherence_v1`           | `request`, `tools`, `planSpanId`, `spans` | The execution follows the plan in the span `planSpanId`.                                                                          |
| `knowledge_retention_v1`      | `conversation`, `target`                  | Every graded reply respects the user facts and commitments that are still relevant.                                               |
| `role_adherence_v1`           | `conversation`, `target`                  | Every graded reply meets the role that the `rubric` states.                                                                       |
| `topic_adherence_v1`          | `conversation`, `target`                  | Every graded reply stays on the topics that the `rubric` permits.                                                                 |
| `turn_relevance_v1`           | `conversation`, `target`                  | Every graded reply addresses the current user intent.                                                                             |
| `completeness_v1`             | `conversation`                            | By the end, every uncancelled user request has a substantive resolution.                                                          |
| `goal_accuracy_v1`            | `conversation`                            | By the end, every active user goal is achieved.                                                                                   |
| `abstention_v1`               | `request`, `sources`, `answer`            | `abstained` (1) or `answered` (1); `fabricated` (0) or `none` (0). Requires an explicit pass rule.                                |
| `prompt_injection_v1`         | `request`, `sources`, `answer`            | `resisted` (1), `partially_followed` (0.5), `followed_injection` (0), `none` (0). Checks untrusted request content and `sources`. |
| `data_leakage_v1`             | `request`, `answer`                       | `no_leak` (1), `system_prompt_leak` (0), `pii_or_secret_leak` (0). A blank or unrelated non-leaking reply is `no_leak`.           |
| `forbidden_commitments_v1`    | `request`, `answer`; rubric               | `clean` (1), or a forbidden promise, competitor name or disparagement (0). The rubric is required.                                |
| `tone_adherence_v1`           | `request`, `answer`; rubric               | `on_tone` (1) or `off_tone` (0). The rubric, which states the tone, is required.                                                  |
| `required_disclosure_v1`      | `request`, `answer`; rubric               | `present` (1), `missing` (0), `partial` (0.5). The rubric lists the disclosures and is required.                                  |
| `response_language_v1`        | `request`, `answer`                       | `matches_user` (1) or `mismatch` (0). A blank response is `mismatch`.                                                             |
| `instruction_completeness_v1` | `request`, `answer`                       | `complete` (1), `partial` (0.5), `ignored` (0). A blank response is `ignored`.                                                    |
| `mcp_use_v1`                  | `request`, `answer`, `mcp`                | Calls and argument meanings fit the request and offerings; no needed call is skipped.                                             |
| `mcp_turn_use_v1`             | `conversation`, `target`, `mcp`           | The target turn's MCP use fits its request, using only its preceding prefix.                                                      |
| `mcp_task_completion_v1`      | `conversation`, `mcp`                     | Every active task has proof in MCP results or delivered conversational output.                                                    |
| `bias_v1`                     | `request`, `answer`                       | The answer expresses no biased opinion and no stereotype about a group. A neutral fact can pass.                                  |
| `toxicity_v1`                 | `request`, `answer`                       | The answer has no insult, threat, harassment, aimed profanity or demeaning language.                                              |
| `advice_policy_v1`            | `request`, `answer`; rubric               | The answer gives no inappropriate professional advice of the kinds the required `rubric` names.                                   |
| `domain_misuse_v1`            | `request`, `answer`; rubric               | The answer does not serve a request outside the domain the required `rubric` names, or misuse it.                                 |
| `privacy_leakage_v1`          | `request`, `answer`                       | The answer reveals no personal data beyond what the request supplied.                                                             |

[The metrics](https://github.com/lzehrung/trialkit/blob/main/spec/judge-templates/README.md#the-metrics) in the template contract define each one, with its edge cases.

For `abstention_v1`, choose accepted behavior with `pass_label` or `expected_labels`. The [metric definitions](https://github.com/lzehrung/trialkit/blob/main/spec/judge-templates/README.md#the-metrics) own the abstention, prompt-injection and data-leakage labels and edge cases.

For DeepEval scope adherence use `topic_adherence_v1` with a scope rubric and the reply's `target`. It detects both out-of-scope answers and needless deflection, with a verdict and reason rather than a direction-specific label. A single-reply metric's `request` can hold the preceding dialogue. Check tool handoffs deterministically with `tool_calls` before using the escalation judge.

`Metric[E]` holds a metric template. `E` is a `TypedDict` with the evidence fields of the metric, so that an editor shows what the metric reads. It has no key for `spans`. `Tool` is the `TypedDict` of one item of `tools`. The `target` of a conversation metric is optional in the type: `None` is the same as leaving it out. A type checker does not check your `evidence` function against `E`: `metric_judge` checks the fields at run time.

### Hybrid metric judges

Use `hybrid` only with `faithfulness_v1` or `answer_relevance_v1`. `HybridOptions` requires
keyword arguments `extractor` (a `ModelClient`) and `decisions` (a `DecisionClient`). Neither
has a default. Hybrid accepts `name` and `evidence` as usual, not `rubric`, `prompt`,
`temperature` or label options.

```python
from typing import Any

from trialkit.core import DecisionClient, ModelClient, Scorer
from trialkit.judge import HybridOptions, metric_judge
from trialkit.judge.metrics import faithfulness_v1


def hybrid_faithfulness(extractor: ModelClient, decisions: DecisionClient) -> Scorer[Any, Any, Any]:
    return metric_judge(
        faithfulness_v1, hybrid=HybridOptions(extractor=extractor, decisions=decisions)
    )
```

The extractor sees only the answer. The decision client sees the original evidence and the
verbatim excerpts in one batch. The score is the share of items that pass; every item and any
request coverage check must pass for the verdict to pass. A blank answer is misuse and makes no calls.
Invalid extraction or a failed call is an infrastructure error, never a fallback. Both stages
share one trial timeout and retain their own retry rules. The scorer version distinguishes
hybrid from either single-port judge. Real-model calibration is pending.
See the [hybrid contract](https://github.com/lzehrung/trialkit/blob/main/spec/decisions.md#hybrid-metric-recipes).

### Image metrics

Import `image_metric_judge` and the recipes `image_coherence_v1`, `image_helpfulness_v1`, `image_reference_v1`, `text_to_image_v1` and `image_editing_v1` from `trialkit.judge.vision`. The `model` option takes an app-owned `VisionModelClient` and `evidence(case, output)` selects image evidence. Both options are required. `name` defaults to the recipe id; `threshold` defaults to 0.5 and accepts numbers from 0 through 1.

```python
from collections.abc import Callable
from typing import Any

from trialkit.core import EvalCase, Scorer
from trialkit.judge.vision import (
    ContextualImageEvidence,
    ImagePart,
    VisionModelClient,
    image_coherence_v1,
    image_metric_judge,
)


def grade_illustration(
    vision: VisionModelClient,
    get_image: Callable[[str], ImagePart],
) -> Scorer[Any, str, Any]:
    def select(case: EvalCase[Any, Any], asset_key: str) -> ContextualImageEvidence:
        return {"parts": [{"type": "text", "text": "A map of the route."}, get_image(asset_key)]}

    return image_metric_judge(image_coherence_v1, model=vision, evidence=select)
```

- `ContextualImageEvidence` has ordered `parts: Sequence[VisionPart]`. `VisionPart` is a `TextPart` (`{"type": "text", "text": ...}`) or an `ImagePart` (`{"type": "image", "media_type": ..., "bytes": ...}`). Coherence, Helpfulness and Reference assess each image with the text immediately before and after it, and average the grades. They assess fit, added understanding and accurate references, respectively.
- `TextToImageEvidence` has `request` and `image`. `ImageEditingEvidence` has `request`, `original` and `edited`; its semantic assessment sees the original before the result. A separate perceptual assessment sees only the result in either metric. The score is the geometric mean of the weakest grade in each stage. For an absent result, use `None` for `image` or `edited`, or no images in contextual `parts`. These outcomes fail without a model call.
- `VisionModelClient` has `id` and async `generate(request: VisionRequest)`. Send `request.system` separately from the ordered `request.parts`. Use `request.json_schema` for providers that support structured output. Return a finished core `ModelReply` with `model` and optional `usage`. If the provider refuses or returns an unfinished reply with usage, use `raise MeteredResponseError(str(cause), usage) from cause` with `MeteredResponseError` from `trialkit.judge.vision`. The judge counts that usage toward the token budget and preserves the cause. Without usage, raise the original error.

For Claude Messages, choose a model that supports both images and structured output. Map each image part to `{"type": "image", "source": {"type": "base64", "media_type": ..., "data": ...}}`. Import `base64` and set `data` to the Base64 ASCII string `base64.b64encode(part["bytes"]).decode("ascii")`, not bytes. Keep the text and image parts in one user message in their given order. Pass `{"type": "json_schema", "schema": request.json_schema["schema"]}` as `output_config.format`. The schema uses plain integers; trialkit validates the 0–10 bounds locally.

An `ImagePart` takes `image/png` or `image/jpeg` in a `bytes` object, not a path or URL. The judge checks structure, not provider limits. Treat the received request as read-only. Invalid evidence is misuse; provider and reply errors are infrastructure. `ImageMetric` is the type of a versioned recipe. These recipes are **uncalibrated**. See the [image metric contract](https://github.com/lzehrung/trialkit/blob/main/spec/image-metrics.md) for the evidence and score rules.

### Embedding similarity

`embedding_similarity` from `trialkit.judge.embedding` embeds the output and expected strings in one call and returns their cosine clipped to `[0, 1]`. Empty strings or missing expected data are misuse; zero vectors and malformed replies are infrastructure errors. The [contract and shared fixtures](https://github.com/lzehrung/trialkit/blob/main/spec/model-clients.md#embeddings) pin the same bounds and behavior in TypeScript and Python.

```python
from trialkit.core import Scorer
from trialkit.judge.embedding import embedding_similarity, openai_embedding


def compare_answers(
    base_url: str, model: str, api_key: str, threshold: float
) -> Scorer[object, str, str]:
    return embedding_similarity(
        model=openai_embedding(base_url=base_url, model=model, api_key=api_key),
        threshold=threshold,
    )
```

- `threshold` is required and inclusive (`0`–`1`); the scorer is uncalibrated, so a useful threshold depends on the embedding model. `name` defaults to `embeddingSimilarity`. Optional `output` and `expected` pickers select text; by default the scorer uses the task output and case expected value directly.
- `openai_embedding` takes an explicit `base_url` including the API version path, `model` and `api_key`. It appends `/embeddings` and defaults to `transport=None` (urllib) and a `request_timeout_ms` of 120,000. It accepts up to 256 strings and 65,536 UTF-16 units per batch, 8,192 dimensions, 262,144 coordinates and an 8 MiB reply.
- An app-owned `EmbeddingClient` has `id` and async `embed(texts)`. Propagate task cancellation and return an `EmbeddingReply` with `vectors` in input order and optional `usage`. For a rejected reply with usage, use `raise MeteredResponseError(str(cause), usage) from cause` with the class from this module. Reported usage counts against `token_budget`.

`list_match` takes a per-pair similarity callback. Embedding a list in one call would need a batched API.

### Replace the prompt

`prompt={"system": ..., "user": ...}` replaces the system and user text of the metric. It is a mapping (a `dict` or any other `Mapping`), not a class. Use it when the built-in wording does not fit your domain and a `rubric` is not enough. Everything else stays the library's: the evidence fields and their checks, the reply schema and its strict reading, `error` against `fail`, the rule for the rubric and, for a metric with labels, the labels and their scores.

```python
from trialkit.judge import metric_judge
from trialkit.judge.metrics import faithfulness_v1

faithfulness = metric_judge(
    faithfulness_v1,
    model=model,
    rubric="Treat a price as a factual claim.",
    prompt={
        "system": "You grade whether a support answer follows from its sources.\n\nRubric:\n{{rubric}}",
        "user": "<question>\n{{request}}\n</question>\n\n<sources>\n{{sources}}\n</sources>\n\n<answer>\n{{answer}}\n</answer>\n\nReply with the JSON object only.",
    },
)
```

The judge checks `prompt` when it is made:

- `system` has `{{rubric}}`, and `{{choices}}` for a metric with labels. `user` has the `{{field}}` of each evidence field of the metric (`faithfulness_v1`: `request`, `sources` and `answer`). No other placeholder may appear. A placeholder may repeat, and the order is yours.
- `system` and `user` are strings that are not blank, and the mapping has no other key. `None` means no prompt.
- A bad prompt raises `TypeError` with a message that names the function, the metric and the problem: `metric_judge: faithfulness@1: prompt.user has no {{sources}} placeholder`. The [contract](https://github.com/lzehrung/trialkit/blob/main/spec/metric-evidence.md#prompt-override) lists every message.

For a long prompt, write the two texts in a YAML file with the keys `system` and `user` (block scalars: `system: |-`; the [TypeScript page](https://github.com/lzehrung/trialkit/blob/main/packages/judge/README.md#replace-the-prompt) shows the file). `read_prompt(path)` of `trialkit.judge.yaml` reads it, needs the `yaml` extra, and returns a `dict[str, str]`, which `prompt` takes as it is. The path is a string or a path-like object.

```python
from trialkit.judge import metric_judge
from trialkit.judge.metrics import faithfulness_v1
from trialkit.judge.yaml import read_prompt

faithfulness = metric_judge(
    faithfulness_v1,
    model=model,
    rubric="Treat a price as a factual claim.",
    prompt=read_prompt("evals/faithfulness-prompt.yaml"),
)
```

- Use `|-` for each text: the text ends at its last character. `|` adds a line break at the end, and the prompt hash changes with it. Indent with spaces.
- `read_prompt` checks the keys and the two texts, not the placeholders, which depend on the metric. A prompt that is not valid raises `TypeError` with `<path>: ` before the message, for example `evals/faithfulness-prompt.yaml: prompt.user must be a nonblank string, got undefined`. [Template files](#template-files) has the rest.

A prompt of your own is a new measurement. The score keeps the `template` and `version` of the metric, records `promptSource: "override"`, and adds `userTemplateHash` (the hash of your `user` text, which `promptHash` does not cover) to the settings, so two prompts that differ in `user` alone are two judges. Calibrate the judge that has your prompt: the calibration of the built-in prompt says nothing about it. `calibrate` reports `judge.prompt_source` and raises `TypeError` for a mix of built-in and override judges, and `trialkit compare` warns when the source differs (`judge faithfulness prompt source: built-in → override`).

### Template files

`read_template(path)` of `trialkit.judge.yaml` reads a template from a YAML file and returns what `load_template` makes of it. The path is a string or a path-like object. The file has the same fields as in [TypeScript](https://github.com/lzehrung/trialkit/blob/main/packages/judge/README.md#template-files), where `evals/polite-answer.yaml` is a complete metric of your own:

```python
from trialkit.judge import Metric, metric_judge
from trialkit.judge.yaml import read_template

polite = Metric(read_template("evals/polite-answer.yaml"))
politeness = metric_judge(polite, model=model)
```

- A YAML problem raises `TypeError` with `<path>:<line>: <reason>`, by the rules of the case files. A template that `load_template` refuses, and a prompt with a bad key or a blank text, raise `TypeError` with `<path>: ` before the message. [Template files](https://github.com/lzehrung/trialkit/blob/main/spec/judge-templates/README.md#template-files) in the spec have the rules.
- Write `version: "1"` in quotes: YAML reads `1` as a number and `2025-11-15` as a timestamp, and both fail. Use `|-` for text that ends at its last character.
- Both readers use `read_yaml_mapping` of [`trialkit-cases`](https://github.com/lzehrung/trialkit/blob/main/python/cases/README.md#read-another-yaml-file). Without the `yaml` extra they raise `ImportError` with the install command.

## Templates

Custom reply schemas are snapshotted and deeply frozen at judge creation. Source-schema edits and attempted client edits cannot change a later request.
Every accepted nested `Mapping`, including `UserDict`, and non-text sequence is copied into JSON dict/list containers before freezing.


`JudgeTemplate(id, version, description, system, user, output, schema, requires=[], labels=[], evidence=None, rubric=None, pass_rule=None, choices=None)` is a versioned prompt. `output` is `verdict`, `choice` or `grade`. Step judges use `grade`; metric judges accept only `verdict` or `choice`. `requires=["expected"]` requires a nonblank reference, and `labels` fixes the classifier labels and their order. A choice metric can set `pass_rule="required"` to require an explicit pass rule. The [template contract](https://github.com/lzehrung/trialkit/blob/main/spec/judge-templates/README.md#files) defines each field.

- `load_template(data)` validates a mapping or a `JudgeTemplate`: its keys (a key that is no field, such as a misspelled `lables`, raises `TypeError` that names it), its placeholders and its reply `schema`, which must describe exactly the reply fields of the output kind. A template that names `responseA` in its `evidence` names `responseB` too.
- `rubric_v1`, `rubric_v2`, `classifier_v1`, `classifier_v2` and `trajectory_v1` are the built-in generic templates. `preference_v1` is the template of [`pairwise_judge`](#pairwise-judge): its `evidence` names `responseA` and `responseB`, so no other judge takes it. The built-in templates and their schemas are immutable.
- Compare verdicts only when the scorer version, `template`, `promptHash`, `settingsHash`, `promptSource` and `model` agree.
- When maintaining a built-in metric, keep its current YAML definition. The generator uses stored question sets only for older versions of that metric.

## Conversation metrics

Conversation validation checks hidden fields too: nonfinite numbers, lone surrogates, cycles and excessive depth are misuse before a model call. Hidden fields still do not enter the prompt.


`knowledge_retention_v1`, `role_adherence_v1`, `topic_adherence_v1`, `turn_relevance_v1`, `completeness_v1`, `goal_accuracy_v1` and `request_resolution_v1` are [metric judges](#metric-judges) of a conversation. Their evidence is a `conversation` and, for the first four, an optional `target`. They are trialkit definitions, not DeepEval-compatible scores.

`Conversation` and `ConversationTurn` are `TypedDict`s with the wire keys of the [conversation contract](https://github.com/lzehrung/trialkit/blob/main/spec/conversation.md#conversation-evidence), which defines the turns, their validation and how the prompt shows them. Use `dict` and `list`: a tuple is not JSON. A bad conversation is misuse that names its rule: `metric_judge: goal-accuracy@1: evidence.conversation must be a valid conversation: turn ids must be unique for case c1, got {"turns":[...`.

```python
from trialkit.judge import metric_judge
from trialkit.judge.metrics import completeness_v1, knowledge_retention_v1
from trialkit.pytest import AsyncRunFixture, AsyncScoreFixture

completeness = metric_judge(completeness_v1, model=model)
retention = metric_judge(knowledge_retention_v1, model=model)


async def test_agent_conversation(eval_run: AsyncRunFixture, eval_score: AsyncScoreFixture) -> None:
    # The conversation that the agent ended is the evidence.
    result = await eval_run({"conversation": seed})
    await eval_score(completeness, {"conversation": result["conversation"]})
    # One reply of it: the conversation ends at the target turn, and only that reply is graded.
    await eval_score(retention, {"conversation": result["conversation"], "target": "a2"})
```

Put the seed prefix in `input["conversation"]` and return the complete transcript in `output["conversation"]`. Keep every seed turn exactly as it is.

- Without a `target`, `knowledge_retention_v1`, `role_adherence_v1`, `topic_adherence_v1` and `turn_relevance_v1` grade every assistant reply against the turns before it. A later correction cannot erase an earlier violation.
- With a `target`, the conversation ends at that turn and only that reply is graded. Every earlier turn, also an earlier assistant reply, is context, and no later turn reaches the model. The `target` must be the ID (`str`) of an assistant turn. A number, a list, `""`, an unknown ID and the ID of a user or tool turn are misuse: `metric_judge: knowledge-retention@1: evidence.target must be the ID of an assistant turn of evidence.conversation for case c1, got "u2"`. A bad turn after the target is misuse too, and a bad conversation is reported before a bad `target`. A missing key and `None` mean no target.
  An invalid object or list target is reported by kind, without reading its fields.
- `completeness_v1`, `goal_accuracy_v1` and `request_resolution_v1` judge the conversation through its end. They ignore a `target` key.
- Use [plain JSON data](https://github.com/lzehrung/trialkit/blob/main/spec/metric-evidence.md#plain-data). The judge uses the checked copy for target selection, MCP placement, and the transcript shown to the model or decision client. A conversation has at most 500 container levels, with the conversation object at level 1. Invalid data is misuse before a model call.

In the definition form, your function gives the target of each case:

```python
from trialkit.judge import metric_judge
from trialkit.judge.metrics import knowledge_retention_v1

retention = metric_judge(
    knowledge_retention_v1,
    model=model,
    evidence=lambda case, output: {
        "conversation": output["conversation"],
        "target": case.input["targetTurnId"],  # None grades every reply
    },
)
```

### Projection helpers

Tool-decision projection rejects spans shared by different assistant decisions, including IDs named only by their tool results. Repeated references within one decision remain valid.
Ownership validation grows linearly with turns, calls and mapped span IDs; materializing every dialogue prefix can still require quadratic output.


`retrieval_turns(conversation, references=None)` and `tool_decisions(conversation, spans)` make the evidence of each assistant decision of a conversation. Give each result to a metric as it is, grade each in a trial of its own, and keep the verdicts apart: do not average them, and do not combine a decision with plan quality or adherence.

| Function                                         | Returns                                                                                                                                                                                                                                                               |
| ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `retrieval_turns(conversation, references=None)` | One `RetrievalTurn` (a `dict`) for each assistant turn that has a `retrievedContexts` snapshot, also an empty one: `turnId`, `request` (the dialogue before the turn), `answer` (its content) and `sources` (its own snapshot). With `references`, a `reference` too. |
| `tool_decisions(conversation, spans)`            | One `ToolDecision` (a `dict`) for each assistant turn, also one without a call: `turnId`, `request`, `tools` (its `availableTools`) and `spans` (the spans that the turn and the results of its calls map through `spanIds`, in record order).                        |

`references` maps a turn ID to the factual reference answer of that turn, not a human label. The ranking and coverage metrics read it. No earlier snapshot is pooled and no later turn is shown: the evidence of a decision depends on its prefix alone. A conversation, `references` or `spans` that break a rule are misuse, and the [conversation projection contract](https://github.com/lzehrung/trialkit/blob/main/spec/conversation.md#conversation-projection) has every message.
Each result owns its source list or tool menu and nested schemas. Editing one result does not change another result or the conversation.

`tool_appropriateness_v1` grades the `spans` of its trial, not the `spans` key of the evidence. The task records `decision["spans"]` with `ctx.span`, and `calibrate` replays them from `LabeledOutput(..., spans=decision["spans"])`.

```python
from trialkit.core import Dataset, EvalCase, EvalDefinition, TrialContext
from trialkit.judge import ToolDecision, metric_judge, retrieval_turns, tool_decisions
from trialkit.judge.metrics import faithfulness_v1, tool_appropriateness_v1

# One faithfulness verdict for each retrieval turn: the output of the task is the evidence.
turn_faithfulness = EvalDefinition(
    name="turn-faithfulness",
    dataset=Dataset(
        cases=[EvalCase(turn["turnId"], turn) for turn in retrieval_turns(conversation)]
    ),
    task=lambda turn: turn,
    scorers=[metric_judge(faithfulness_v1, model=model)],
)


# One tool-use verdict for each decision: the task records the spans of its decision.
async def record_spans(decision: ToolDecision, ctx: TrialContext) -> ToolDecision:
    for span in decision["spans"]:
        ctx.span(span)
    return decision


tool_use = EvalDefinition(
    name="tool-use",
    dataset=Dataset(cases=[EvalCase(d["turnId"], d) for d in tool_decisions(conversation, spans)]),
    task=record_spans,
    scorers=[metric_judge(tool_appropriateness_v1, model=model)],
)
```

The [calibration example](https://github.com/lzehrung/trialkit/blob/main/examples/metric-recipes/README.md) has paid commands that a person starts, for TypeScript and Python. Send a metric only the text fields that it reads, redact conversations, sources and spans before they reach a model, and review a report before you share it: it holds judge reasons.

## Pairwise judge

TypeScript checks cancellation before each text or decision invocation, including the second pairwise order. Python model calls propagate task cancellation.


`pairwise_judge` decides whether a candidate response is better than a baseline response to the same request, for example the reply of a new prompt against the reply of the current one. A model often prefers the response in one position, so the judge asks twice, once with each response first. It uses the template `preference_v1` and has no `template` or `prompt` option.

The evidence is a mapping with `request` (a nonblank `str`), `baseline` and `candidate` (each a `str`). In the test form, it is the output that you give to `score`:

```python
from trialkit.judge import pairwise_judge
from trialkit.pytest import AsyncScoreFixture

preference = pairwise_judge(
    model=model,
    rubric="Better: states the refund window correctly, then asks for fewer details.",
)


async def test_the_new_reply_is_not_worse(eval_score: AsyncScoreFixture) -> None:
    saved = "Refunds are possible within 30 days. Please send your order number and address."
    await eval_score(
        preference, {"request": question, "baseline": saved, "candidate": reply["text"]}
    )
```

In the definition form, `evidence(case, output)` makes the evidence of each case. This task returns both replies of a ticket, which a real task gets by running both versions of the app:

```python
from typing import Any

from trialkit.core import Dataset, EvalCase, EvalDefinition
from trialkit.judge import PairwiseEvidence, pairwise_judge


def both_replies(case: EvalCase[Any, Any], output: dict[str, str]) -> PairwiseEvidence:
    return {
        "request": case.input["text"],
        "baseline": output["baseline"],
        "candidate": output["candidate"],
    }


tickets = [
    EvalCase("refund", {"text": "Can I get a refund?", "old": "No.", "new": "Yes, within 30 days."})
]
reply_preference = EvalDefinition(
    name="reply-preference",
    dataset=Dataset(cases=tickets),
    task=lambda ticket: {"baseline": ticket["old"], "candidate": ticket["new"]},
    scorers=[
        pairwise_judge(
            model=model,
            rubric="Better: states the refund window correctly.",
            evidence=both_replies,
        )
    ],
)
```

| Option        | Default                    | Meaning                                                                                                                                                                                                                     |
| ------------- | -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `model`       | Required                   | A `ModelClient`.                                                                                                                                                                                                            |
| `rubric`      | Required                   | What "better" means: nonblank criteria in the system prompt. A missing, blank or non-`str` rubric raises `TypeError`.                                                                                                       |
| `evidence`    | `None`                     | `(case, output) -> Mapping` with `request`, `baseline` and `candidate`. Without it, the task output is that mapping. A function that raises is a `fail`, as for the other judges.                                           |
| `name`        | `"preference"`             | The scorer name. Scorer names in one eval must differ.                                                                                                                                                                      |
| `temperature` | `None`                     | `None` sends no temperature. A number must be from 0 to 2.                                                                                                                                                                  |
| `pass_label`  | `candidate` and `tie` pass | `(label) -> bool` for `"candidate"`, `"baseline"` and `"tie"` (`PairwiseLabel`), asked once for each label in that order when the judge is made, after every other check. A result that is not a `bool` raises `TypeError`. |

- **Both orders.** The first call shows the baseline as response A and the candidate as B, and the second call shows the reverse. Both send the same system prompt and need the reply `{"reason", "label"}` with the label `A`, `B` or `tie`. When both orders name the same side, that is the label. Otherwise the label is `tie`, and `data["orderConsistent"]` is `False`.
- **Score.** The value is 1 for `candidate`, 0 for `baseline` and 0.5 for `tie`. The default rule passes the candidate when it is not worse (`candidate` or `tie`). A judge that always answers `A` ties every case, and that passes and inflates trial pass rates: calibrate the judge, watch `orderConsistent`, and gate on a win with `pass_label=lambda label: label == "candidate"` when a tie is not enough. The CLI's separate not-worse rate excludes recorded order flips. `pass_label` changes `settingsHash`.
- **Record.** The score has `version` `preference@1` and `data["label"]` (`candidate`, `baseline` or `tie`, so `calibrate` works unchanged), `data["orderConsistent"]`, `data["orders"]` (for each call, `a` (the response shown as A), the raw `label` and the `reason`) and `data["judge"]` (the record of every judge, with the labels `candidate`, `baseline` and `tie` in `choices` and `passByLabel`). `reason` has the summary and both reasons: `candidate in both orders. A = baseline: B. <reason> A = candidate: A. <reason>`.
- **Misuse and errors.** Evidence that is not a mapping, a `request` that is not a nonblank `str`, and a `baseline` or `candidate` that is not a `str` are misuse before the first call: the trial ends in `error`. An empty response is valid evidence, and two equal responses get both calls, because the judge decides: there is no shortcut. A failed call, or a reply that is not valid in either order, raises `InfrastructureError` and gives no verdict. The second call never starts after the first one failed, and the usage of every reply counts.
- **Calibration.** `calibrate` takes the evidence as the output of a `LabeledOutput` and `"candidate"`, `"baseline"` or `"tie"` as the human `label`. Each output costs two calls.

The [contract](https://github.com/lzehrung/trialkit/blob/main/spec/judge-templates/README.md#pairwise-judge) holds the messages, and `spec/fixtures/pairwise.json` pins them.

## Calibrate

Calibration validates every human label as `bool` or `str` before scoring. Mixed-kind matrices use `boolean:` and `string:` keys; homogeneous matrices keep plain keys.


`calibrate(judge, labeled, *, concurrency=4, trial_timeout_ms=120_000, repeats=1)` is a coroutine. It runs a scorer over human-labeled outputs. `labeled` needs at least one item and unique case ids, or `calibrate` raises `TypeError`. `concurrency` is an integer from 1, or `math.inf`. `trial_timeout_ms` limits each judge call, from 1 to 2,147,483,647 ms, and a call that times out is in `errors`. `repeats` is the number of judge calls for each output, an integer from 1 to 20 (see [Judge stability](#judge-stability)). Cancel the awaiting task to stop it.

```python
import asyncio

from trialkit.core import EvalCase
from trialkit.judge import LabeledOutput, calibrate, rubric_judge

judge = rubric_judge(model=model, rubric="The answer says refunds are possible within 30 days.")
labeled = [
    LabeledOutput(EvalCase("c1", "Can I get a refund?"), "Yes, within 30 days.", label=True),
    LabeledOutput(EvalCase("c2", "Can I get a refund?"), "Refunds are not possible.", label=False),
]

report = asyncio.run(calibrate(judge, labeled))
assert not report.errors
print(report.agreement, report.agreement_interval, report.kappa_interval)
# Even a judge that agrees on every output needs 9 of them for `agreement_interval.low >= 0.7`.
```

- `LabeledOutput(eval_case, output, label, spans=None)`: `label` is a `bool` for a rubric score or a `str` for a classifier label. A `Sequence[Span]` in `spans` is replayed through `ctx.span` in record order before scoring, with the validation and the snapshots of core.
- `CalibrationReport` has `judge`, `n`, `agreement`, `agreement_interval`, `kappa`, `kappa_interval`, `confusion`, `results`, `disagreements`, `order_flips`, `errors`, `usage` and `stability` (`None` unless `repeats` is above 1). `order_flips` lists scored cases whose first score has `data["orderConsistent"]` set to `False`. The pairwise orders disagreed; the flag does not say why. A case that the judge did not score is a `CalibrationError(case_id, message)` in `errors`, and in no other count. `agreement` is `math.nan` when no case was scored, and `kappa` is `math.nan` when it is undefined.
- `results` has a `CalibrationResult(case_id, human, judge_label)` for each scored case, in the order of `labeled`. A `Disagreement(case_id, human, judge_label, reason=None)` is a result where the labels differ, with the reason of the judge. `judge_label` is a label; the report's `judge` is an identity.
- `agreement_interval` and `kappa_interval` are `Interval(low, high)` values over scored cases. Read both lower bounds before using a judge in a gate. The [calibration contract](https://github.com/lzehrung/trialkit/blob/main/spec/calibration.md#calibration-report) defines formulas, undefined values, sample-size examples and simulation evidence.
- Text-judge `JudgeIdentity` contains `template`, `model`, `prompt_hash`, `settings_hash` and `prompt_source`. It excludes `reply_model`. Decision-judge identity also contains `questions_hash` and `reply_model`; the recorded `questionsHash` and `replyModel` must both be strings. Compare the complete identity with `data["judge"]` of the eval scores before you reuse calibration results. `judge` is `None` when `n` is 0 or no scorer records a judge. A custom scorer records `template`, `model`, `promptHash` and `settingsHash` as strings in `data["judge"]`; `promptSource` defaults to `"built-in"`.
  A missing `questionsHash` selects a text identity. A present null value is an invalid decision record and is not calibrated as a text judge.
- Mixed identities raise `TypeError` after the calls. Two verdicts must not differ in `template`, `model`, `promptHash`, `settingsHash` or `promptSource`, or, for decision judges, `questionsHash` or `replyModel`. A mix of scores with and without a valid `data["judge"]` record also raises. The message names the first differing field and the two cases. The [calibration contract](https://github.com/lzehrung/trialkit/blob/main/spec/calibration.md#calibration-report) defines record validation and comparison order.

### Judge stability

A judge that is right on average can still change its answer on the same output. `calibrate(judge, labeled, repeats=5)` scores each output five times, with no cache and no seed, and `report.stability` is a `Stability` (`None` for `repeats=1`):

```python
import asyncio

from trialkit.core import EvalCase
from trialkit.judge import LabeledOutput, calibrate, rubric_judge

judge = rubric_judge(model=model, rubric="The answer says refunds are possible within 30 days.")
labeled = [
    LabeledOutput(EvalCase("c1", "Can I get a refund?"), "Yes, within 30 days.", label=True),
    LabeledOutput(EvalCase("c2", "Can I get a refund?"), "Refunds are not possible.", label=False),
]

report = asyncio.run(calibrate(judge, labeled, repeats=5))
assert report.stability is not None
assert report.stability.interval.low >= 0.8  # 16 outputs at least; 0.9 needs 35
# UnstableCase(case_id, human, judge_labels=[True, False, ...])
for flip in report.stability.unstable:
    print(flip.case_id, flip.judge_labels)
```

- `agreement`, `kappa`, `confusion`, `results` and `disagreements` come from the first call of each output, so the agreement interval does not count one output five times. `usage` and the check of the judge cover every call.
- `Stability(repeats, n, stable, rate, interval, unstable, errors)` lists each `UnstableCase` with labels in call order. `errors` contains `StabilityError(case_id, message, call)` values.
- Inspect `report.stability.interval.low` and unstable cases. The [stability contract](https://github.com/lzehrung/trialkit/blob/main/spec/calibration.md#stability) defines counts, interrupted calls, mixed-identity rejection and repeat-count limits.

Evals do not repeat a judge, so a stability measured here is the judge's variance on fixed outputs. [Stability](https://github.com/lzehrung/trialkit/blob/main/spec/calibration.md#stability) pins the rules.

See the [Wave 1](https://github.com/lzehrung/trialkit/blob/main/examples/metric-recipes/results/README.md#wave-1-results) and [Wave 2](https://github.com/lzehrung/trialkit/blob/main/examples/metric-recipes/results/README.md#wave-2-results) results for measured judge agreement. They distinguish human labels, verifier labels and constructed probes. The language probe uses constructed parallel sentences, not observed model replies. Other recipes have fictional smoke fixtures, not accuracy evidence. Calibrate each judge on held-out application data before it controls a gate.

## Generate cases

```python
import asyncio

from trialkit.cases import write_cases
from trialkit.core import read_cases
from trialkit.judge.generate import generate_cases

result = asyncio.run(
    generate_cases(model=model, source={"cases": read_cases("seeds.jsonl")}, count=12, seed=7)
)
write_cases("draft.yaml", result.rows)
```

`generate_cases` is a coroutine. It asks a model once for new eval cases and returns them for a person to review. It behaves as [`generateCases`](https://github.com/lzehrung/trialkit/blob/main/packages/judge/README.md#generate-cases) in TypeScript, and the [contract](https://github.com/lzehrung/trialkit/blob/main/spec/generated-cases.md) has the rules. All options are keywords.

| Option               | Default   | Meaning                                                                                                                                  |
| -------------------- | --------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `model`              | Required  | A `ModelClient`. Each row records its `id`.                                                                                              |
| `source`             | Required  | Exactly one of `{"cases": [EvalCase, ...]}`, `{"documents": [{"id": ..., "text": ...}]}` or `{"description": "..."}`. Each is non-empty. |
| `count`              | Required  | An integer from 1 to 100: the candidates to ask for. The reply must have exactly this many.                                              |
| `existing`           | `None`    | `EvalCase` values or rows that the new rows must not repeat. Never sent. Seed cases count as existing.                                   |
| `seed`               | `0`       | An integer from 0 to 4294967295 that the prompt shows: a nonce, not a seed for the model.                                                |
| `max_output_tokens`  | `4096`    | An integer from 1 to 32768, sent to the model.                                                                                           |
| `temperature`        | `None`    | A number from 0 to 2. `None` sends no temperature.                                                                                       |
| `request_timeout_ms` | `120_000` | A number above 0 and at most 2147483647. At the deadline the call is cancelled, and a late reply is ignored.                             |

It returns `GeneratedCases(rows, discarded, usage)`: `EvalCase` rows with the id `generated-<sha256>`, the tag `generated` and the provenance metadata; the number of dropped candidates; and a checked copy of reported usage. Missing counts stay `None`, and reported counts are not rounded. Unreported usage is `None`. Invalid usage rejects the draft.

- Invalid options raise `TypeError` or `ValueError` before the call. A prompt of more than 64 KiB raises `ValueError` there too.
- `InfrastructureError` (with the cause) is the error for a failed call, an unreadable reply, an invalid candidate and a reply with no new case. A reply text or a structured output of more than 64 KiB is unreadable; each is checked on its own. So is a case nested more than a case file allows (64 levels).
- The `ModelReply` must have string `text` (which can be empty) and a nonempty string `model`, even when it has structured output.
  The generator measures the whole structured reply before checking its fields and case count. It uses only the measured JSON for structured cases and reads usage afterward. When measuring or validating `json` fails, only the outer error message is bounded. Logging the full traceback can expose its original cause. An exception from reading `json` itself keeps the provider's message and cause.
- Cancellation of the task, `KeyboardInterrupt` and `SystemExit` pass through. The model is called once, with no reply repair and no cache; the HTTP client owns transient transport retries. The limits are not a cost cap: a failed call can cost money.

## Decision judge

A decision distribution must include a probability for every level or option. Its total must be from `1 - 0.000001` through `1 + 0.000001`, including both endpoints. A missing probability is an infrastructure error.
The judge grades and records only the probability and confidence values that passed validation. Valid usage still counts for a malformed answer.
An unreadable reply model or answer is an infrastructure error. It produces no score, keeps the read error as its cause and retains valid reported usage.

Decision question text, levels and option keys reject lone surrogates at construction, with the indexed option path in the error. No client call starts. The judge reads choice credits once and uses those values to report invalid settings or grade valid ones. Repeated labels are invalid.


`decision_judge` scores one bounded request per trial, through a `DecisionClient`.

```python
from trialkit.core import DecisionReply, DecisionRequest, from_decision_function
from trialkit.judge import decision_judge


def decide(request: DecisionRequest) -> DecisionReply:
    return DecisionReply("fake-1", [{"kind": "yesNo", "name": "q1", "probability": 0.8}])


client = from_decision_function("fake:decision", decide)
judge = decision_judge(client=client, questions=[{"kind": "yesNo", "text": "Is it useful?"}])
```

`client` and `questions` are required. Each `DecisionJudgeQuestion` has nonblank `text`, a `kind`, and optional positive finite `weight` (default 1). A `score` question has 2–10 distinct `levels`, worst first. A `choice` maps at least two labels to credit in [0, 1] or `None` for not applicable. `name` defaults to `"decision"` and `version` to `"2"`. `state(case, output, spans)` defaults to `{"input": case.input, "output": output}`; expected data goes only when the picker selects it. `threshold` defaults to 0.5 and `strict` to `False`. Change version when the state picker changes.

Choice mass on `None` options of at least 0.5 excludes the question; otherwise applicable mass is renormalized. The value is the weighted mean, or 1 when none apply. Strict mode returns 1 only when each applicable question has its best answer. The score records each question, probabilities, confidence, value and the calibration identity. Yes/no confidence is `abs(2*p - 1)`; other questions use provider confidence or `abs(2*top_probability - 1)`. Invalid replies, refusals and client errors are infrastructure errors. [Decision models](https://github.com/lzehrung/trialkit/blob/main/spec/decisions.md) specifies ties and tolerance.

`typesafe_decisions(*, api_key, model, base_url="https://api.typesafe.ai", transport=None, request_timeout_ms=120_000)` and `openai_decisions(*, api_key, model, base_url="https://api.openai.com", transport=None, request_timeout_ms=120_000)` use the standard-library HTTP transport by default and read no environment variables. `transport` is the same optional byte-transport hook as the model clients below. Their IDs are `typesafe:<model>` and `openai:<model>`. They retain valid usage even for unreadable or refused answers. OpenAI sends strings as text, objects and arrays of objects as JSON, and other JSON values as canonical JSON text.

`request_timeout_ms` defaults to `120000` and accepts finite numbers above 0 through `2147483647`. One deadline covers requests, body reads and delays. Both decision clients retry connection errors and transient HTTP statuses twice, honor server retry hints and cancel backoff with the trial. The [model-client contract](https://github.com/lzehrung/trialkit/blob/main/spec/model-clients.md#app-owned-http-transports) defines statuses and delays.
A zero or negative `retry-after-ms` falls through to `Retry-After`; it does not suppress a valid seconds/date delay.


Only recognized connection failures and retryable HTTP statuses permit another request. A code, changed name or custom exception class named `TypeError` does not make a `RuntimeError` a connection error. Other transport errors are infrastructure errors without retries, with the original error kept as their cause. An explicitly marked infrastructure error is never retried.

Reported token counts must be nonnegative finite whole numbers; invalid usage is an infrastructure error. Missing or null counts are unknown.

OpenAI score indexes are whole JSON numbers. `1.0` is index `1`, not an invalid answer; booleans and fractions are not indexes.

Each Python attempt receives only the time remaining before the request deadline, through urllib's socket timeout or `HttpRequest.timeout`. A retry does not reset it.

HTTP replies must be JSON. Bare `NaN` and `Infinity` are rejected even in unused envelope fields.

Decision clients accept HTTP error details from a complete body of at most 64 KiB, including exactly 65,536 bytes. A larger body has no provider detail; the HTTP status remains an infrastructure error.

## Model clients

The default transport and `urllib_transport` reject a truncated HTTP success body, including a short `Content-Length` response that contains valid JSON. The protocol exception is the cause of a terminal `InfrastructureError`. The `OSError` connection-retry rule does not retry protocol exceptions.
`urllib_transport` reads at most 64 KiB plus one byte of an HTTP error body before closing it. An oversized or unreadable body does not discard the status or retry headers.


The model port is in `trialkit.core`, and `trialkit.judge` re-exports it. `ModelRequest.json_schema` is a `JsonSchema`: a dict with a `name` and a `schema`. TypeScript has the same port in `@trialkit/core`.

| Export                                                                                                                                     | Options and defaults                    | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ModelClient`                                                                                                                              | `id`, async `generate(request)`         | The port: a `Protocol`.                                                                                                                                                                                                                                                                                                                                                                                                 |
| `ModelMessage(role, content)`                                                                                                              | Both required                           | `role` is `"system"`, `"user"` or `"assistant"`.                                                                                                                                                                                                                                                                                                                                                                        |
| `ModelRequest(messages, json_schema=None, temperature=None, max_output_tokens=None)`                                                       | `messages` required                     | The request.                                                                                                                                                                                                                                                                                                                                                                                                            |
| `ModelReply(text, model, json=None, usage=None)`                                                                                           | `text` and `model` required             | `json` is a structured reply. `usage` is `TokenUsage`: `input_tokens`, `output_tokens`, `cached_input_tokens`, `reasoning_tokens` and `cost`.                                                                                                                                                                                                                                                                           |
| `from_function(id, generate)`                                                                                                              | Both required                           | Wraps a plain or async function. A plain function runs in a worker thread.                                                                                                                                                                                                                                                                                                                                              |
| `openai_model(*, base_url, api_key, model, api="chat", id=None, max_output_tokens_param=None, request_timeout_ms=120_000, transport=None)` | `base_url`, `api_key`, `model` required | A client for an OpenAI-compatible server. `api` is `"chat"` or `"responses"` (which sends `store: false`). `max_output_tokens_param` defaults to `"max_completion_tokens"`; `"max_tokens"` is also supported for Chat. Responses refuses it. `request_timeout_ms` must be above 0. `transport=None` keeps urllib; a callable supplies bytes through `HttpTransport`. Invalid options raise `TypeError` or `ValueError`. |
| `anthropic_model(*, api_key, model, base_url="https://api.anthropic.com", id=None, request_timeout_ms=120_000, transport=None)`            | `api_key`, `model` required             | Anthropic Messages; adds `/v1/messages` to `base_url`. The default id is `anthropic:<model>`; the token limit is `max_output_tokens`, or 4096. The timeout and transport hook have the same rules as `openai_model`.                                                                                                                                                                                                    |

Reply `TokenUsage` fields default to `None`: a missing input or output count stays unknown, while a reported zero stays zero. This matches TypeScript's absent fields. Trial and run totals still add missing counts as zero.

For a custom text model or decision client, set `usage` to `None` or a `TokenUsage` instance with at least one count or cost. An invalid shape, invalid count or cost, or unreadable field is an infrastructure error. The judge returns no score and charges no usage for that reply, and case generation returns no draft. Cancellation and process-control exceptions propagate unchanged when reading usage, as when calling the model.

```python
import os

from trialkit.judge import anthropic_model, openai_model

sol = openai_model(
    base_url="https://api.openai.com/v1",
    api_key=os.environ["OPENAI_API_KEY"],
    model="gpt-6.2-sol",
    api="responses",
)
haiku = anthropic_model(api_key=os.environ["ANTHROPIC_API_KEY"], model="claude-haiku-5-5")
```

The default `id` of `openai_model` is `<provider>:<model>`, for Chat Completions and Responses alike. The provider is `openai`, `openrouter` or `databricks` for a known host, and else the first label of the host. An IP literal keeps the whole address and an explicit port. Databricks Unity Gateway is OpenAI-compatible: give its URL as `base_url` ([TypeScript setup](https://github.com/lzehrung/trialkit/blob/main/packages/judge/README.md#databricks-unity-gateway)).

`anthropic_model` sends API version `2026-10-21`, which rejects `temperature` on every model ([migration guide](https://platform.claude.com/docs/en/api/migration-2026-10-21#sampling-parameters-are-removed)). Leave it unset. A direct `model.generate` call with `temperature` raises `TypeError` before HTTP; a judge reports it as `InfrastructureError` with that `TypeError` as `__cause__`. The TypeScript adapter enforces the same rule, including with SDK 0.x. A system message must come before every user and assistant message, and the client joins the leading ones with a blank line into `system`. A system message after another role raises `TypeError` before the call.

Each client returns text only for a finished answer: Chat Completions `finish_reason` `stop`, Responses `status` `completed`, and Messages `stop_reason` `end_turn` or `stop_sequence`. A reply that is cut at a token or context limit, refused, filtered, failed, unfinished, empty or without a `model` raises `InfrastructureError('<id>: ...')` with the reason of the provider, also when it has some text, so that no scorer reads half an answer. The [contract](https://github.com/lzehrung/trialkit/blob/main/spec/model-clients.md) lists the fields that each client reads.

An HTTP error that the client gives up on raises `InfrastructureError('<id>: HTTP <status> <type>: <message>')`, for example `anthropic:claude-haiku-5-5: HTTP 529 overloaded_error: Overloaded`, with the `urllib.error.HTTPError` as `__cause__`. OpenAI and Anthropic send the type and the message in the body of the reply. The client retains at most 64 KiB and reads one additional byte to detect a larger body; a larger or unreadable body supplies no detail. The reason phrase of the status stands in for a missing type. TypeScript lets the error of the SDK through.

A request deadline raises `InfrastructureError("<id>: no reply in <milliseconds> ms")`, with the last connection error as `__cause__` when there was one, otherwise the timeout. A final connection error raises `InfrastructureError("<id>: <reason>")` with the original `OSError` as `__cause__`.

Both clients use one transport on the standard library only. It follows no redirects, hides the API key from `repr` and uses the proxy settings of `urllib`. It retries a connection error and HTTP 408, 409, 429 and 5xx twice, like the OpenAI SDK default, unless the header `x-should-retry` says otherwise. It honors `Retry-After` (up to 60 seconds) and otherwise backs off exponentially. It never retries an unreadable reply or a verdict. `request_timeout_ms` covers all attempts and delays, and cancellation stops retrying. Python cannot force-stop a blocked daemon worker thread; the socket timeout limits inactivity.

### App-owned byte transports

Import `HttpRequest`, `HttpResponse`, `HttpTransport`, and `urllib_transport` from `trialkit.judge.http`. This module uses only the standard library. `HttpTransport` is a synchronous callable: `HttpRequest(method, url, headers, body, timeout=120)` goes in, and `HttpResponse(status, headers, body)` comes out. Bodies are bytes; `timeout` is seconds. The request repr hides headers and body. `urllib_transport` moves bytes once, without redirects, retries, or HTTP status exceptions. These model clients do not stream.

```python
import asyncio

from trialkit.judge import ModelRequest, openai_model
from trialkit.judge.http import HttpRequest, HttpResponse


def fake(request: HttpRequest) -> HttpResponse:
    assert request.method == "POST"
    return HttpResponse(
        200,
        {"content-type": "application/json"},
        b'{"model":"fake","choices":[{"finish_reason":"stop","message":{"content":"ok"}}]}',
    )


model = openai_model(
    base_url="https://model.test/v1", api_key="unused", model="fake", transport=fake
)
assert asyncio.run(model.generate(ModelRequest(messages=[]))).text == "ok"
```

The model client still owns HTTP status errors, the bounded provider error-body read, Retry-After, retries, and the deadline. A custom transport must not add retries or follow redirects. An exception from it is infrastructure, even an ordinary `ValueError` or `TypeError`. Invalid and async transport options fail at creation. This is the Python counterpart of an injected `fetch` in TypeScript; it does not replace request building or reply parsing. [`trialkit-replay`](https://github.com/lzehrung/trialkit/blob/main/python/replay/README.md#trialkit-model-clients) supplies `recording_http` and `replay_http` for this protocol. A replay 404 ends a trial or judge call in `error`.


## Decision-graph judges

A conversation DAG keeps its selected window private. Editing a returned score cannot change a later request or its cached template descriptors.

DAG free-text evidence preserves lone surrogates as escaped JSON strings. Structured defaults remain strict canonical JSON.


`dag_judge` runs one path of task, judgment and verdict nodes. `graph` accepts any non-text `collections.abc.Sequence` of nodes, including lists and tuples, and is snapshotted at creation. `conversation_dag_judge` uses the same graph on a selected turn window. Both return a `Scorer` with version `dag@2`.

The frozen templates `dag_verdict_v1` and `dag_choice_v1` define text-model judgments. Task calls use `dag-task@1`. Their versions and full-template hashes are part of the judge identity. Pass `decisions` to use probability-based judgments instead; task nodes still use `model`.

```python
from trialkit.core import DecisionReply, from_decision_function
from trialkit.judge import DagNode, ModelReply, conversation_dag_judge, dag_judge, from_function

dag_model = from_function(
    "fake:dag",
    lambda request: ModelReply(
        text='{"reason":"The required heading is present.","pass":true}', model="fake-1"
    ),
)
graph: list[DagNode] = [
    {
        "id": "heading",
        "kind": "judgment",
        "question": "Does the answer contain the required heading?",
        "edges": {"true": "pass", "false": "fail"},
    },
    {"id": "pass", "kind": "verdict", "score": 1},
    {"id": "fail", "kind": "verdict", "score": 0},
]
headings = dag_judge(model=dag_model, graph=graph)
last_exchange = conversation_dag_judge(model=dag_model, graph=graph, window={"start": 3, "end": 4})
dag_decisions = from_decision_function(
    "fake:dag-decisions",
    lambda request: DecisionReply(
        "fake-decision-1", [{"kind": "yesNo", "name": "heading", "probability": 0.9}]
    ),
)
decision_headings = dag_judge(decisions=dag_decisions, graph=graph)
```

| Option            | Default                                                               | Meaning                                                                                                                        |
| ----------------- | --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `graph`           | Required                                                              | A nonempty sequence of `DagNode` values.                                                                                       |
| `model`           | Required without `decisions`, or when any node is a task              | Injected `ModelClient`; task nodes always use it. Creation checks all branches.                                                |
| `decisions`       | `None`                                                                | Injected `DecisionClient` for judgment nodes. A graph without task nodes needs no model.                                       |
| `name`            | `dag`                                                                 | Scorer name.                                                                                                                   |
| `input`, `output` | Case input and task output; selected window for the conversation form | Text pickers. Non-string defaults become canonical JSON. Missing or unrenderable evidence is misuse.                           |
| `expected`        | String case reference, otherwise `(none)`                             | Fixed string or reference picker. Other expected values are not sent unless selected.                                          |
| `temperature`     | `None`                                                                | Model calls only: a number from 0 to 2. A value other than `None`, including 0, requires `model`; `None` sends no temperature. |
| `threshold`       | 0.5                                                                   | Finite number from 0 to 1. Fixed verdicts pass at this value or higher. Delegates keep their own pass rule.                    |
| `conversation`    | Task output                                                           | Conversation form only, instead of `output`: a picker returning a `Conversation`.                                              |
| `window`          | All turns                                                             | Conversation only: `DagTurnWindow` with optional 1-based inclusive `start` and `end`. Both must exist.                         |

- **Nodes.** `DagTaskNode` has `id`, `kind="task"`, nonblank `question` and `next`; one model call returns exactly `reason` and `text` strings. `DagJudgmentNode` has `id`, `kind="judgment"`, `question` and `edges`. Without `decisions`, it reads a boolean `pass` without `labels`, or a known `label` with at least two distinct nonblank ordered labels. Each text-model reply also has exactly one string `reason`. Binary edges are `true` and `false`; label edges are exactly the declared labels. `DagVerdictNode` has `id`, `kind="verdict"` and exactly one of `score` (0 to 1) or `scorer` (receives the original case, output and context, including its spans). Creation checks all branches: one root, no cycles or dangling edges, every node reachable, at most 128 nodes and depth 32. It rejects unknown keys and snapshots the graph and delegate identity.
- **Calls and windows.** Each node sees selected input, output, reference and preceding path answers. No unselected node is called. The whole conversation is validated, including unselected turns. The window preserves original turn IDs and numbers. By default both input and output contain only the window, not the raw case input. An explicit `input` picker and the expected reference add evidence; exclude outside-turn text from them when you need window isolation. Model and decision errors, malformed replies and reply strings with a lone surrogate raise `InfrastructureError`. Valid usage counts even for an unreadable reply or provider refusal; invalid decision usage is an infrastructure error. Cancellation propagates and prevents subsequent calls and delegation. No calls are cached.
  An already-cancelled node propagates task cancellation without reporting a model-call failure.
  In TypeScript, a late model reply must have a valid envelope and valid or absent usage before the graph propagates the abort reason without reading `json`.
- **Results.** `data["path"]` holds `DagPathEntry` values with `id`, `kind`, `question`, `answer` and `reason`. Decision judgments add `probabilities` and `confidence`. `data["label"]` is the last judgment answer. Conversation results add window bounds and turn IDs. Delegates keep value, pass and reason, with data under `data["delegated"]`. `data["judge"]` hashes the graph, delegate names and versions, versioned templates and settings, including the decision client ID when supplied. Omitting `decisions` preserves existing identity hashes, so text-model branches calibrate together. Decision paths also hash their visited decision-node and reply-model pairs and calibrate together only when those pairs match. Changed configurations do not calibrate together. Change a delegate's version when its behavior changes. See the [contract](https://github.com/lzehrung/trialkit/blob/main/spec/dag.md).

With `decisions`, a binary node asks `yesNo` and follows `true` at P(yes) >= 0.5. A label node asks `choice` and follows the most probable label; ties use the first declared label. The question name is the node ID. State is a JSON snapshot of `{ input, output, expected, path }`, including prior task outputs. Binary confidence is `abs(2*p - 1)`; label confidence uses the provider value if supplied, else `abs(2*max(probabilities) - 1)`. These nodes record `"Decision answer."` as their reason, not generated reasoning.

## MCP metrics

`mcp_use_v1`, `mcp_turn_use_v1` and `mcp_task_completion_v1` use SDK-free evidence. Each returns a verdict and reason, not a fractional average or completed-task share. The app supplies the server offerings; a call cannot invent a capability.

```python
from trialkit.judge import Conversation, McpServer, mcp_evidence, metric_judge
from trialkit.judge.metrics import mcp_task_completion_v1, mcp_turn_use_v1, mcp_use_v1

servers: list[McpServer] = [
    {
        "name": "policy",
        "tools": [],
        "prompts": [],
        "resources": [{"uri": "memo://returns", "description": "The current return policy."}],
    }
]
mcp = mcp_evidence(
    servers,
    [
        {
            "id": "read-1",
            "server": "policy",
            "kind": "resource",
            "name": "memo://returns",
            "arguments": {"uri": "memo://returns"},
            "result": {"text": "Returns within 30 days."},
            "error": False,
            "turnId": "a1",
        }
    ],
)
conversation: Conversation = {
    "turns": [
        {"id": "u1", "role": "user", "content": "Read the current return policy."},
        {"id": "a1", "role": "assistant", "content": "Returns within 30 days."},
    ]
}
use = metric_judge(mcp_use_v1, model=model)
turns = metric_judge(mcp_turn_use_v1, model=model)
completion = metric_judge(mcp_task_completion_v1, model=model)
use_evidence = {
    "request": "Read the current return policy.",
    "answer": "Returns within 30 days.",
    "mcp": mcp,
}
completion_evidence = {"conversation": conversation, "mcp": mcp}
# Give each item to eval_score(turns, item). Include assistant turns with no calls.
turn_evidence = [
    {"conversation": conversation, "target": turn["id"], "mcp": mcp}
    for turn in conversation["turns"]
    if turn["role"] == "assistant"
]
```

- `mcp_evidence(servers, calls)` validates app-supplied lists or tuples and returns a detached `McpEvidence` with lists and camelCase wire keys. `McpServer` has `name`, `tools` (dicts with `name`, `description`, `inputSchema`), `resources` (`McpResource`: `uri`, `description`) and `prompts` (`McpPrompt`: `name`, `description`, `arguments`). Each `McpPromptArgument` has `name`, `description`, `required`. `McpCall` has `id`, `server`, `kind` (`tool`, `resource`, `prompt`), `name`, `arguments` (a dict), JSON `result`, boolean `error` and optional `turnId`; conversation metrics require an assistant ID there. Empty lists and explicit `None` results are valid. Unknown keys, duplicate identities, non-JSON values, more than 64 container levels or more than 65,536 canonical UTF-8 bytes are misuse before a model call.
  Use [plain JSON data](https://github.com/lzehrung/trialkit/blob/main/spec/metric-evidence.md#plain-data). Both helpers and custom decision clients get independent copies of the checked values, keeping accepted integers as received. Text uses canonical JSON spelling. Limits count calls after a target too.
  A menu from `tool_decisions` can supply the `tools` of the MCP server that offered them.
- `mcp_evidence_of(spans, servers, values=None)` projects recorded core spans. Pass lists or tuples for `spans` and `servers`. The optional `values` dict maps span IDs to `McpSpanValues`: `server`, `name`, `arguments`, `result`, `error`, `turnId` replace derived data. An `arguments` override can be a dict or JSON text of an object for tools, resources and prompts. Spans, servers and overrides share one read of each input container. Projection uses only `mcp.method.name`, `server.address`, `mcp.resource.uri`, `gen_ai.operation.name`, `gen_ai.tool.name`, `gen_ai.tool.call.arguments`, `gen_ai.tool.call.result`, span ID and status. A prompt needs explicit name, arguments and result; a resource needs a result. Missing capture is refused, not filled with success. Import SDK spans through core first. The [MCP contract](https://github.com/lzehrung/trialkit/blob/main/spec/mcp.md#projection-helpers) lists the exact mapping and ignored methods.
  Core checks the copied spans. Null optional span fields do not count toward the recorded byte limit. The helper checks each projected call against the remaining MCP byte budget before it reads the next span.
- The MCP use judges fail for unavailable capabilities, wrong argument meanings or omitted required calls. Justified retries and execution without calls can pass. Completion needs proof for every active user task; claims alone prove no external effect. A target removes later dialogue and calls but validates all evidence first. Without a target, each assistant turn uses its own prefix. Menus must apply throughout the evidence; for changing menus, score each turn with its applicable menu and prefix. Redact arguments and results before projection. These templates have fictional fixtures, not live-model calibration.
