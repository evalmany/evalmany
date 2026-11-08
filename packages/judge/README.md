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

| Entry                    | Exports                                                                                                                                                                                                                                                                                                                                                                                   |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@trialkit/judge`        | `rubricJudge`, `classifierJudge`, `trajectoryJudge`, `calibrate`, `loadTemplate`, `rubricV1`, `rubricV2`, `classifierV1`, `classifierV2`, `trajectoryV1`, and type exports `Scorer`, `JudgeTemplate`, `TemplateOutput`, `JudgeOptions`, `ClassifierJudgeOptions`, `TrajectoryJudgeOptions`, `CalibrateOptions`, `CalibrationReport`, `CalibrationError`, `Disagreement`, `LabeledOutput`. |
| `@trialkit/judge/openai` | `openaiModel` plus `OpenAIModelOptions`, `OpenAIChatClient`, `OpenAIChatBody`, `OpenAIChatReply`, `OpenAIRequestOptions`, and `MaxOutputTokensParam`.                                                                                                                                                                                                                                     |
| `@trialkit/judge/ai-sdk` | `aiSdkModel`, `AiSdkModelOptions`, and `AiSdkLanguageModel`.                                                                                                                                                                                                                                                                                                                              |

## Judges

`rubricJudge(options)` passes only when the rubric is met. `classifierJudge(options)` asks for one label in `choices`; its score is that label's value. Both return a core `Scorer` with `version` `<template id>@<template version>`.

| Option        | Default                                        | Meaning                                                                                                                                                      |
| ------------- | ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `model`       | Required                                       | A core `ModelClient`.                                                                                                                                        |
| `rubric`      | Required                                       | Non-empty criteria; it is part of the system prompt.                                                                                                         |
| `name`        | `rubric` or `classifier`                       | Scorer name; scorer names within one eval must differ.                                                                                                       |
| `template`    | `rubricV1`/`classifierV1`; V2 with `context`   | A `JudgeTemplate` with the matching output kind.                                                                                                             |
| `input`       | Case input; non-string becomes JSON            | `(input) => string \| undefined`; what the judge sees.                                                                                                       |
| `output`      | Task output; non-string becomes JSON           | `(output) => string \| undefined`; what the judge grades.                                                                                                    |
| `context`     | None                                           | `(evalCase, output) => string \| undefined`; background in a separate `<context>` tag. Its presence must exactly match a `{{context}}` template placeholder. |
| `expected`    | String `evalCase.expected`, otherwise `(none)` | A fixed string or `(expected) => string \| undefined`; non-string case values are not sent unless selected.                                                  |
| `temperature` | Omitted                                        | Finite number from 0 through 2. Omitted means no request field.                                                                                              |
| `choices`     | Required for `classifierJudge`                 | Non-empty `{ label: score }`; each score is 0 through 1.                                                                                                     |
| `pass`        | Label score is at least `0.5`                  | `(label) => boolean` for `classifierJudge`.                                                                                                                  |

Options are checked when the judge is made. A picker that returns `undefined` is misuse and ends the trial in `error`; a thrown picker or `pass` function is a quality `fail`. The score has `name`, `version`, `value`, `pass`, `reason`, and `data.judge` (`model`, provider `replyModel`, `template`, `promptHash`); classifiers also store `data.label`.

The judge accepts a reply object in `reply.json`, or `reply.text` containing exactly one JSON object, optionally inside one `json` fence. A rubric reply must be exactly `{ reason: string, pass: boolean }`; a classifier reply must be exactly `{ reason: string, label: one of choices }`. Other text, extra fields, wrong types, or an unknown label produce an infrastructure error. Every rejected `model.generate` call is wrapped as an infrastructure error, including a plain custom-client error.

`trajectoryJudge(options)` uses `model`, `rubric`, `name` (default `trajectory`), `expected`, and `temperature`; it has no `output`, `context`, or `template` option. It requires recorded spans and grades canonical JSON in record order. The transcript retains span ids, parent ids, status, and the supported GenAI operation, model, message, and tool-call attributes only. Missing spans end the trial in `error`. Captured span content goes to the judge model, so redact secrets before `ctx.span`.

## Templates

`JudgeTemplate` has `id`, `version`, `description`, `system`, `user`, `output` (`'verdict'` or `'choice'`), and a reply `schema`. `loadTemplate(data)` validates that shape and the placeholders. Templates may use `{{input}}`, `{{output}}`, `{{expected}}`, `{{rubric}}`, `{{context}}`, and, for choice templates, `{{choices}}`; unknown placeholders fail validation.

The built-ins are versioned prompt data. Do not change a released template; add a new id or version. Compare judge verdicts only when scorer version, `data.judge.template`, `data.judge.promptHash`, and `data.judge.model` agree. The prompt hash covers the rendered system prompt, including rubric and choices, but not a case's input, output, expected value, or context text.

## Calibrate

`calibrate(judge, labeled, options?)` runs a scorer over human-labeled outputs. `LabeledOutput` is `{ evalCase, output, label }`; `label` is boolean for a rubric score or a classifier label string. The list must be non-empty and have valid, unique eval cases.

| `CalibrateOptions` option | Default  | Meaning                                                                                       |
| ------------------------- | -------- | --------------------------------------------------------------------------------------------- |
| `concurrency`             | `4`      | Integer at least 1, or `Infinity`.                                                            |
| `signal`                  | None     | Aborts running calls, prevents new calls, and rejects calibration.                            |
| `trialTimeoutMs`          | `120000` | Per-call integer millisecond limit from 1 through 2147483647. Timed-out calls enter `errors`. |

`CalibrationReport` contains `n`, `agreement`, Cohen's `kappa`, `confusion`, `disagreements`, `errors`, and aggregate `usage`. `Disagreement` has `caseId`, human and judge labels, and optional reason. `CalibrationError` has `caseId` and message. `agreement` is `NaN` for no scored cases; `kappa` is also `NaN` when it is undefined. Keep calibration data separate from cases used to tune the rubric.

## Model clients

`openaiModel({ client, model, id?, maxOutputTokensParam? })` adapts a structural Chat Completions client. `client` and non-empty `model` are required; `id` defaults to `<server>:<model>` and `maxOutputTokensParam` defaults to `max_completion_tokens` (`max_tokens` is the alternative). It forwards messages, supplied temperature, max-output tokens, JSON schema, and the trial signal. `OpenAIChatClient` defines the required `chat.completions.create` shape; `OpenAIChatBody`, `OpenAIChatReply`, and `OpenAIRequestOptions` are its structural request/reply types.

`aiSdkModel({ model, id? })` adapts an AI SDK language model or non-empty model-id string (`AiSdkLanguageModel`). `id` defaults to `<provider>:<model>` or `gateway:<model>` for a string. It sends the same request settings through `generateText`, enables system messages for both supported majors, and requests structured output when core supplies a JSON schema. Both adapters leave retries to their SDK, do not stream, preserve reply usage, and pass provider errors to the judge wrapper.
