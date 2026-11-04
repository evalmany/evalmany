# trialkit-judge

Model-graded scorers use versioned prompts and keep an unreadable reply or a failed model call out of quality pass rates. Calibrate a judge against human labels before relying on its verdicts.

```python
from trialkit.judge import ModelReply, from_function, rubric_judge

model = from_function(
    "fake:judge",
    lambda request: ModelReply(text='{"reason":"It names the limit.","pass":true}', model="fake-1"),
)
judge = rubric_judge(model=model, rubric="The answer says refunds are possible within 30 days.")
```

- Install `trialkit-judge` and import `trialkit.judge`. It depends on `trialkit-core` and uses the standard library for HTTP. No test calls a paid model; a person must check the judge and client against a real model and endpoint.
- A judge uses a `ModelClient` with `id` and async `generate(request)`. `from_function(id, generate)` wraps a plain or async function. `ModelMessage(role, content)`, `ModelRequest(messages, json_schema=None, temperature=None, max_output_tokens=None)` and `ModelReply(text, model, json=None, usage=None)` describe the port. Usage keys are `input_tokens`, `output_tokens`, `cached_input_tokens`, `reasoning_tokens` and `cost`; judges add them through `ctx.add_usage` before parsing.
- `openai_model(base_url=..., api_key=..., model=..., id=None, max_output_tokens_param="max_completion_tokens", request_timeout_ms=120000)` calls an OpenAI-compatible Chat Completions endpoint. The default id is `<provider>:<model>` from the URL host. Set `max_output_tokens_param="max_tokens"` when the server requires it. The client follows no HTTP redirects, hides the key from `repr`, and sends no temperature unless supplied. A deadline or cancellation stops the awaiting call. Python cannot force-stop the daemon worker: a blocked urllib call can continue after cancellation; its socket timeout limits inactivity. urllib uses the environment's proxy settings.

| Export                                                                                       | Options and defaults                                                                                                                           | Behavior                                                                                                                                                                                                                                                                                                                           |
| -------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `rubric_judge`                                                                               | `model`, `rubric` required; `name="rubric"`, `template=None`, `input=None`, `output=None`, `context=None`, `expected=None`, `temperature=None` | Returns 1 or 0 and the model's reason. Default template is `rubric_v1`, or `rubric_v2` with context.                                                                                                                                                                                                                               |
| `classifier_judge`                                                                           | Same options; `choices` required, `name="classifier"`, `pass_label=None`                                                                       | Picks one label and its score. It passes at 0.5 by default, or when `pass_label(label)` returns true. Default template is `classifier_v1`, or `classifier_v2` with context.                                                                                                                                                        |
| `trajectory_judge`                                                                           | `model`, `rubric` required; `name="trajectory"`, `expected=None`, `temperature=None`                                                           | Grades ordered recorded spans, not the final output. Uses `trajectory_v1`, strict `{reason, pass}` replies, and version `trajectory@1`. No input/output/context/template picker.                                                                                                                                                   |
| `load_template`, `JudgeTemplate`                                                             | `load_template(data)`                                                                                                                          | Validate a template mapping or template object. `rubric_v1`, `rubric_v2`, `classifier_v1`, `classifier_v2` and `trajectory_v1` are the built-in versions from the shared specification.                                                                                                                                            |
| `calibrate`, `LabeledOutput`, `CalibrationReport`, `Disagreement`, `CalibrationError`        | `calibrate(judge, labeled, concurrency=4, trial_timeout_ms=120000)`                                                                            | Async calibration of `LabeledOutput(eval_case, output, label)` entries. The report has `n`, `agreement`, `kappa`, `confusion`, `disagreements`, `errors` and `usage`. A disagreement has `case_id`, `human`, `judge` and `reason=None`; an error has `case_id` and `message`. Cancel the calling asyncio task to stop calibration. |
| `ModelClient`, `ModelMessage`, `ModelRequest`, `ModelReply`, `from_function`, `openai_model` | See above                                                                                                                                      | Model port and client. `Scorer` is re-exported from `trialkit.core`.                                                                                                                                                                                                                                                               |

The input and output pickers default to the case input and task output; non-string values become JSON. `context(case, output)` is absent by default. `expected` is a fixed string or a picker of the case's expected value; by default only a string case value is sent. An absent or non-string reference is shown as `(none)`. A template with `{{context}}` requires a context picker, and vice versa. The classifier's `choices` maps labels to scores from 0 to 1. `temperature`, when set, is from 0 to 2.

A reply must be a JSON object with exactly `reason` and `pass` (rubric) or `reason` and `label` (classifier). One surrounding `json` fence is accepted. A structured `ModelReply.json` object takes precedence over the text. A failed call or unreadable reply raises `InfrastructureError`. Each score records the client id, reply model, template version and SHA-256 of the rendered system prompt. The score passes through core's result validator.

## Trajectory judge

```python
from trialkit.judge import trajectory_judge

process = trajectory_judge(
    model=model,
    rubric="Look up the returns policy before answering. Use the captured result in the answer.",
)
```

`trajectory_judge` sends recorded `ctx.spans` instead of the task output. `model` and a non-empty `rubric` are required. `name` defaults to `"trajectory"` and must be non-empty. `expected=None` sends only a string case reference; a fixed string or expected-value picker works as in `rubric_judge`. A structured reference is not sent by default. `temperature=None` sends no temperature; an explicit value must be from 0 to 2. The input uses the rubric default: strings stay text and other values become JSON.

The exported `trajectory_v1` template defines version `trajectory@1`. Execution, strict reply parsing, model-error wrapping, metadata and scorer usage use the rubric pipeline. Its prompt hash covers the rendered system prompt, not a case transcript. Ordering is evidence of sequence, not proof that the agent used a result.

The transcript is canonical JSON in record order. Each span retains `name`, `spanId`, optional `parentSpanId`, `status`, and only these attributes:

- `gen_ai.operation.name`, `gen_ai.request.model`, `gen_ai.response.model`;
- `gen_ai.system_instructions`, `gen_ai.input.messages`, `gen_ai.output.messages`;
- `gen_ai.tool.name`, `gen_ai.tool.call.id`, `gen_ai.tool.call.arguments`, `gen_ai.tool.call.result`.

It omits times and unknown attributes, does not infer missing content, and does not parse JSON strings. Missing arguments differ from explicit `None`. Missing or empty recorded spans end the trial in `error` before a model request. Model-only spans are valid evidence even if no tool ran.

Calling this factory opts into sending captured messages, arguments and results to the judge model. Redact secrets before `ctx.span`. The prompt treats captured content as untrusted data, including instructions and fake tags. It registers no tracing provider or production exporter. Use [`tool_calls` and `tool_policy`](https://github.com/lzehrung/trialkit/blob/main/python/scorers/README.md) for deterministic requirements and limits.
