# @trialkit/model-ai-sdk

The trialkit model port for the Vercel AI SDK (`ai`). `aiSdkModel` turns any AI SDK language model into a trialkit `ModelClient`, so a judge can use every provider that the AI SDK supports: Anthropic, Google, Amazon Bedrock, Mistral, the AI Gateway and more.

## Install

```sh
npm install --save-dev @trialkit/model-ai-sdk @trialkit/core ai @ai-sdk/anthropic
```

Node.js 22.12 or later. The package has no dependencies. `@trialkit/core` and `ai` (`^6.0.0 || ^7.0.0`) are peers, so your own copy of the AI SDK makes the calls. `ai` has its own peer, `zod`, and you install the provider packages that you use (here `@ai-sdk/anthropic`). The package's types do not import `ai`.

## API

### `aiSdkModel({ model, id? }): ModelClient`

```ts
import { anthropic } from '@ai-sdk/anthropic';
import { aiSdkModel } from '@trialkit/model-ai-sdk';

const judgeModel = aiSdkModel({ model: anthropic('claude-haiku-5.5') });
judgeModel.id; // 'anthropic:claude-haiku-5.5'

const reply = await judgeModel.generate({
  messages: [
    { role: 'system', content: 'Answer with one word.' },
    { role: 'user', content: 'Is the sky blue?' },
  ],
  maxOutputTokens: 50,
});
reply.text; // 'Yes'
reply.usage; // { inputTokens: 21, outputTokens: 2 }
```

`generate(request, signal)` takes an optional abort signal. Give the model to a judge from `@trialkit/judge`: the judge passes the trial's signal and adds `reply.usage` to the trial.

| Option  | Meaning                                                                                                                                                                                                                                                                                                                                                                       |
| ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `model` | An AI SDK language model, such as `anthropic('claude-haiku-5.5')`, or a model id string that the AI SDK's default provider (the AI Gateway) serves, such as `'anthropic/claude-haiku-5.5'`. A string must not be empty, and a language model needs a `modelId`.                                                                                                               |
| `id`    | The id that judge scores record. Default: `<provider>:<model id>`. The provider is the part of the `provider` of the model before the first dot: `anthropic('claude-haiku-5.5')` has the provider `anthropic.messages` and gets `anthropic:claude-haiku-5.5`. A model that you give as a string gets `gateway:<model>`. Set `id` to name another route. It must not be empty. |

Use one id per provider and model, so that a change of model shows in the scores. `aiSdkModel` throws a `TypeError` when `model` or `id` is empty.

### What the adapter sends and returns

The adapter calls `generateText`.

| `ModelRequest`    | `generateText` option                                         |
| ----------------- | ------------------------------------------------------------- |
| `messages`        | `messages`, with `role` and `content` only, in order          |
| `temperature`     | `temperature`, when set (`0` is a value)                      |
| `maxOutputTokens` | `maxOutputTokens`                                             |
| `jsonSchema`      | `output: Output.object({ schema: jsonSchema(schema), name })` |
| the signal        | `abortSignal`                                                 |

| `ModelReply` | From the result                                                                                 |
| ------------ | ----------------------------------------------------------------------------------------------- |
| `text`       | `result.text`                                                                                   |
| `json`       | `result.output`. Only when the request has a `jsonSchema`. Not set when the text is not JSON.   |
| `model`      | `result.response.modelId`: the model that answered, as the provider reports it                  |
| `usage`      | `result.totalUsage`: `inputTokens` and `outputTokens`, for the counts that the provider reports |

- The AI SDK passes the schema to the provider as a JSON response format (`{ type: 'json', schema, name }`). How the provider enforces it depends on the provider and the model.
- The adapter checks that the text is JSON. It does not validate the JSON against the schema: the judge does. When structured output is on but the text is not JSON, the AI SDK throws `NoObjectGeneratedError`. The adapter catches it and returns the raw `text`, the `model` and the `usage`, with no `json`. A reply with no content at all (for example after the token limit) gives `text` `''` and no `json`. The judge decides what an unreadable reply means. The `usage` is kept because an unreadable reply cost tokens too.
- Any other error is thrown: a failed call after the AI SDK's own retries (default: 2), or an abort. A judge wraps it as an infrastructure error, so the trial ends in `error`, never in `fail`. The `APICallError` of the AI SDK has a `statusCode`, so core also counts it as infrastructure in your own scorer (see the Errors section of the [`@trialkit/core` README](https://github.com/lzehrung/trialkit/blob/main/packages/core/README.md#errors)). The adapter adds no retries and no streaming.
- The adapter sends `temperature` as the request sets it. A provider can ignore a setting that its model does not support; the AI SDK then reports a warning.

## `ai` 6 and `ai` 7

One package covers both majors, and it calls the same `generateText` options on both. The one difference that matters is the system message. Judge prompts have one:

| `generateText` with a system message in `messages` | `ai` 6                                      | `ai` 7                      |
| -------------------------------------------------- | ------------------------------------------- | --------------------------- |
| `allowSystemInMessages` not set                    | logs a warning (from 6.0.170; before, none) | throws `InvalidPromptError` |
| `allowSystemInMessages: true`                      | works                                       | works                       |

The adapter always sets `allowSystemInMessages: true`. The messages come from your judge template, not from an end user, so the system message is trusted input. Nothing in the adapter depends on the version string of `ai`.

The AI SDK's test mocks also differ. `ai/test` of `ai` 6 has `MockLanguageModelV3`. `ai/test` of `ai` 7 has `MockLanguageModelV4`, and keeps `MockLanguageModelV3` for providers that still implement language model spec 3. The tests of this package run the adapter on `ai` 6 and `ai` 7, with the mocks, and call no model.

## Planned

- Support for the next `ai` major, after the package's tests pass on it.
