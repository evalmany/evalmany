# @trialkit/model-openai

The trialkit model port for an `openai` SDK client. `openaiModel` turns the client that your app already uses into a trialkit `ModelClient`. A judge then calls the same kind of server as your app: OpenAI, Databricks Unity Gateway, OpenRouter, vLLM, or any other server that implements the Chat Completions API.

## Install

```sh
npm install --save-dev @trialkit/model-openai @trialkit/core openai
```

Node.js 22.12 or later. The package has no dependencies. `@trialkit/core` and `openai` (`^6.0.0 || ^7.0.0`) are peers, so your own copy of the SDK makes the requests. The package's types do not import `openai`: the client is described by a small local interface, `OpenAIChatClient`.

## API

### `openaiModel(options): ModelClient`

```ts
import OpenAI from 'openai';
import { openaiModel } from '@trialkit/model-openai';

const judgeModel = openaiModel({ client: new OpenAI(), model: 'gpt-5-mini' });
judgeModel.id; // 'openai:gpt-5-mini'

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

| Option                 | Meaning                                                                                                                                                                    |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `client`               | Your `openai` client, v6 or v7. Its `baseURL` selects the server. Any object with `chat.completions.create` fits, for example a test double.                               |
| `model`                | The model name that the server expects, for example `gpt-5-mini`. It must not be empty.                                                                                    |
| `id`                   | The id that judge scores record. Default: `openai:<model>`. Use one id per server, for example `databricks:<model service>` or `openrouter:<model>`. It must not be empty. |
| `maxOutputTokensParam` | The request field for `maxOutputTokens`: `max_completion_tokens` (default) or `max_tokens`, for a server that does not accept the newer field.                             |

`openaiModel` throws a `TypeError` when `model` or `id` is empty, so a wrong option fails when you create the model and not on its first request.

### What the adapter sends and returns

| `ModelRequest`    | Chat Completions request                                                                   |
| ----------------- | ------------------------------------------------------------------------------------------ |
| `messages`        | `messages`, with `role` and `content` only                                                 |
| `temperature`     | `temperature`, when set (`0` is a value)                                                   |
| `maxOutputTokens` | `max_completion_tokens`, or `max_tokens` with `maxOutputTokensParam`                       |
| `jsonSchema`      | `response_format: { type: 'json_schema', json_schema: { name, schema, strict: true } }`    |
| the signal        | the `signal` request option of the SDK; an abort ends the HTTP call and `generate` rejects |

| `ModelReply` | From the completion                                                                                  |
| ------------ | ---------------------------------------------------------------------------------------------------- |
| `text`       | The content of the first choice (`''` when it is `null`, for example after a refusal)                |
| `json`       | The text, parsed. Only when the request has a `jsonSchema`. Not set when the text is not valid JSON. |
| `model`      | `completion.model`: the model that answered, as the server names it                                  |
| `usage`      | `prompt_tokens` as `inputTokens`, and `completion_tokens` as `outputTokens`                          |

- A reply with no `choices` throws an error about infrastructure (the server sent no answer), so the trial ends in `error`. So does an SDK error (a timeout, a 429 or 5xx after the SDK's own retries). The adapter lets the error through, and a judge wraps it as an infrastructure error, so the trial ends in `error`, never in `fail`. The error of an HTTP reply has a `status`, so core also counts it as infrastructure in your own scorer (see the Errors section of the [`@trialkit/core` README](https://github.com/lzehrung/trialkit/blob/main/packages/core/README.md#errors)). The adapter does not retry and does not stream; set `maxRetries` on the `OpenAI` client for transport retries.
- Parsing is strict. When structured output is on but the text is not JSON (a Markdown fence, a prose answer), `json` is not set and `text` keeps the raw reply. The judge decides what an unreadable reply means.
- `strict: true` asks the server to enforce the schema. OpenAI requires `additionalProperties: false` and every property in `required`. A server that does not support `json_schema` rejects the request with its own error.
- The adapter sends `temperature` as the request sets it. Some models, for example the OpenAI reasoning models, reject a `temperature` other than their default; the server's error then ends the trial in `error`.
- `max_completion_tokens` counts the visible output and the reasoning tokens together. A small `maxOutputTokens` on a reasoning model can return an empty `text`.

## Other servers

Every server below speaks the Chat Completions API, so the same adapter reaches it: set `baseURL` on the client, and give the model its own id.

### Databricks Unity Gateway

The unified Chat Completions API of Unity Gateway is at `<workspace URL>/ai-gateway/mlflow/v1/chat/completions`. The model is the name of a model service in Unity Catalog. Databricks documents `max_tokens` for this API.

```ts
// DATABRICKS_HOST is the workspace URL, for example https://adb-1234567890123456.7.azuredatabricks.net
const client = new OpenAI({
  apiKey: process.env.DATABRICKS_TOKEN,
  baseURL: `${process.env.DATABRICKS_HOST}/ai-gateway/mlflow/v1`,
});
const judgeModel = openaiModel({
  client,
  model: 'system.ai.claude-sonnet-4-5',
  id: 'databricks:system.ai.claude-sonnet-4-5',
  maxOutputTokensParam: 'max_tokens',
});
```

The judge calls then get the gateway's permissions, rate limits, guardrails and usage tracking. The package does not read `DATABRICKS_TOKEN`: your code passes the token.

### OpenRouter

```ts
const client = new OpenAI({
  apiKey: process.env.OPENROUTER_API_KEY,
  baseURL: 'https://openrouter.ai/api/v1',
});
const judgeModel = openaiModel({
  client,
  model: 'deepseek/deepseek-v4.1-flash',
  id: 'openrouter:deepseek/deepseek-v4.1-flash',
});
```

Structured output works only for the models that support `response_format` with a JSON schema.

### vLLM, and other local servers

```ts
const client = new OpenAI({ apiKey: 'token-abc123', baseURL: 'http://localhost:8000/v1' });
const judgeModel = openaiModel({
  client,
  model: 'NousResearch/Meta-Llama-3-8B-Instruct',
  id: 'vllm:NousResearch/Meta-Llama-3-8B-Instruct',
});
```

Ollama (`http://localhost:11434/v1`) and LM Studio work the same way.

## Test without a network

Give the real SDK client a fake `fetch`. The SDK builds the request and parses the reply, and nothing leaves the process:

```ts
const client = new OpenAI({
  apiKey: 'test',
  maxRetries: 0,
  fetch: async () =>
    new Response(
      JSON.stringify({
        id: 'x',
        object: 'chat.completion',
        created: 0,
        model: 'gpt-5-mini',
        choices: [
          { index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } },
        ],
      }),
      { headers: { 'content-type': 'application/json' } },
    ),
});
```

## Planned

- The OpenAI Responses API, in this package.
- Support for the next `openai` major, after the package's tests pass on it. The tests run the adapter with real `openai` 6 and `openai` 7 clients.
