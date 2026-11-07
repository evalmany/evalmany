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

All factory options are keyword-only. `input` and `output` default to the case input and task output as text; non-strings become JSON where possible. A picker must return a string. `expected=None` sends a string case reference only; a fixed string or a picker of the case's expected value overrides it. Missing or non-string references are `(none)`. `context(case, output)` is absent by default and requires a template with `{{context}}`, and vice versa. `temperature=None` sends no temperature; explicit values must be 0–2.

| Export             | Options and defaults                                                                                                                                                             | Meaning                                                                                                                                                      |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `rubric_judge`     | `model`, `rubric` required; `name="rubric"`, `template=None`, `input=None`, `output=None`, `context=None`, `expected=None`, `temperature=None`                                   | Binary scorer. Uses `rubric_v1`, or `rubric_v2` with context.                                                                                                |
| `classifier_judge` | `model`, `rubric`, `choices` required; `name="classifier"`, `template=None`, `input=None`, `output=None`, `context=None`, `expected=None`, `temperature=None`, `pass_label=None` | `choices` maps labels to scores 0–1. Passes at score ≥ 0.5, or when `pass_label(label)` returns true. Uses `classifier_v1`, or `classifier_v2` with context. |
| `trajectory_judge` | `model`, `rubric` required; `name="trajectory"`, `expected=None`, `temperature=None`                                                                                             | Grades recorded spans with `trajectory_v1`, not the final output.                                                                                            |
| `Scorer`           | Re-export from `trialkit.core`                                                                                                                                                   | Protocol of each returned scorer.                                                                                                                            |

Rubric and trajectory replies must contain exactly `reason` and boolean `pass`; classifier replies must contain exactly `reason` and a known `label`. One surrounding `json` fence is accepted. A structured `ModelReply.json` dict takes precedence over text. Scores record the client id, reply model, template version and hash of the rendered system prompt. Usage is added through `ctx.add_usage` before parsing.

## Templates and calibration

| Export                                                                                   | Options and defaults           | Meaning                                                                            |
| ---------------------------------------------------------------------------------------- | ------------------------------ | ---------------------------------------------------------------------------------- |
| `JudgeTemplate(id, version, description, system, user, output, schema)`                  | All required                   | A versioned template; `output` is `"verdict"` or `"choice"`.                       |
| `load_template(data)`                                                                    | Required                       | Validate a template mapping or `JudgeTemplate`.                                    |
| `rubric_v1`, `rubric_v2`, `classifier_v1`, `classifier_v2`, `trajectory_v1`              | Built-in templates             | Shared specification versions.                                                     |
| `calibrate(judge, labeled, *, concurrency=4, trial_timeout_ms=120_000)`                  | `judge` and `labeled` required | Async calibration against human labels; cancel the awaiting task to stop it.       |
| `LabeledOutput(eval_case, output, label)`                                                | All required                   | A labeled case and output.                                                         |
| `CalibrationReport`                                                                      | Returned by `calibrate`        | Has `n`, `agreement`, `kappa`, `confusion`, `disagreements`, `errors` and `usage`. |
| `Disagreement(case_id, human, judge, reason=None)`, `CalibrationError(case_id, message)` | As shown                       | Calibration discrepancies and errors.                                              |

## Model clients

| Export                                                                                                                            | Options and defaults                    | Meaning                                                                                                                                                |
| --------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `ModelClient`                                                                                                                     | `id`, async `generate(request)`         | Model port.                                                                                                                                            |
| `ModelMessage(role, content)`                                                                                                     | Both required                           | Message role is `system`, `user` or `assistant`.                                                                                                       |
| `ModelRequest(messages, json_schema=None, temperature=None, max_output_tokens=None)`                                              | `messages` required                     | Model request.                                                                                                                                         |
| `ModelReply(text, model, json=None, usage=None)`                                                                                  | `text` and `model` required             | Reply and optional `input_tokens`, `output_tokens`, `cached_input_tokens`, `reasoning_tokens`, `cost` usage.                                           |
| `from_function(id, generate)`                                                                                                     | Both required                           | Wrap a plain or async model function.                                                                                                                  |
| `openai_model(*, base_url, api_key, model, id=None, max_output_tokens_param="max_completion_tokens", request_timeout_ms=120_000)` | `base_url`, `api_key`, `model` required | OpenAI-compatible Chat Completions client. Default id is `<provider>:<model>` from the host; use `max_output_tokens_param="max_tokens"` when required. |

The HTTP client follows no redirects, hides the API key from `repr` and uses `urllib` proxy settings. Timeout or cancellation stops waiting; Python cannot force-stop a blocked daemon worker. Its socket timeout limits inactivity.

## Trajectory judge

```python
from trialkit.judge import trajectory_judge

process = trajectory_judge(
    model=model,
    rubric="Look up the returns policy before answering. Use the captured result in the answer.",
)
```

The canonical JSON transcript preserves span order, ids, parent ids and status. It includes only `gen_ai.operation.name`, `gen_ai.request.model`, `gen_ai.response.model`, `gen_ai.system_instructions`, `gen_ai.input.messages`, `gen_ai.output.messages`, `gen_ai.tool.name`, `gen_ai.tool.call.id`, `gen_ai.tool.call.arguments` and `gen_ai.tool.call.result`. It omits times and unknown attributes. Missing spans are `error` before a model call; model-only spans are valid. Missing arguments differ from explicit `None`. Sequence is not proof the agent used a result.

This judge sends captured messages, arguments and results to the model. Redact secrets before `ctx.span`. Use [`tool_calls` and `tool_policy`](https://github.com/lzehrung/trialkit/blob/main/python/scorers/README.md) for deterministic requirements and limits.
