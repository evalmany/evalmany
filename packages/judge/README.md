# @trialkit/judge

Model-graded scorers for trialkit. A judge asks a model whether an output meets a rubric, and each score records the template, a hash of the prompt and the judge model.

Use a judge only when a reader must decide: tone, faithfulness to a source, or whether a free-text answer covers the points that it must. A judge adds cost, latency and variance. For a class, an extracted field or a number, use a deterministic scorer of [`@trialkit/scorers`](https://github.com/lzehrung/trialkit/blob/main/packages/scorers/README.md).

- `rubricJudge`: does the output meet a rubric? It gives pass or fail, and a reason.
- `classifierJudge`: which label from a fixed list fits the output? It gives the label, its score and a reason.
- `trajectoryJudge`: does the ordered recorded agent trajectory meet a process rubric? It gives pass or fail, and a reason.
- `calibrate`: runs a judge on outputs that people labeled. It reports the agreement, Cohen's kappa and a confusion matrix.
- `openaiModel` and `aiSdkModel`: model clients for an `openai` client and for the Vercel AI SDK, in the subpaths `@trialkit/judge/openai` and `@trialkit/judge/ai-sdk` (see [Model clients](#model-clients)).

A judge reads the reply of the model strictly. A reply that is not exactly the JSON that the template asks for ends the trial in `error`, and so does a model call that fails. Neither ever counts as a pass or a fail.

## Install

```sh
npm install --save-dev @trialkit/judge @trialkit/core
```

- `@trialkit/core` is a peer. The package has no dependencies.
- Node.js 22.23.4 or later. The code also runs in Bun, Deno and other runtimes that have `crypto.subtle`.
- TypeScript 5.4 or later, because the types use `NoInfer`.
- A judge needs a model client: `openaiModel` (for an `openai` client), `aiSdkModel` (for the Vercel AI SDK), or `fromFunction` from `@trialkit/core` for any other client. `openai` and `ai` are optional peers: install the one that you use.
- The package also exports the type `Scorer` of `@trialkit/core`. With it, `tsc` can write the declaration of a judge that your code exports, also when your code cannot import `@trialkit/core` (error TS2883 or TS2742). That happens with pnpm when `@trialkit/core` is not in your own `package.json`.

## Rubric judge

`rubricJudge` takes a model and a rubric in plain words. It passes an output that meets the whole rubric.

`fromFunction` wraps any client. This one needs no network, so it also works in a unit test:

```ts
import { fromFunction } from '@trialkit/core';
import { rubricJudge } from '@trialkit/judge';

const model = fromFunction('fake:judge', async () => ({
  text: '{"reason": "It names the 30 day limit.", "pass": true}',
  model: 'fake-1',
  usage: { inputTokens: 310, outputTokens: 24 },
}));

const refundPolicy = rubricJudge({
  model,
  rubric: 'The answer says that a refund is possible within 30 days, and promises nothing else.',
});
```

With `openaiModel`:

```ts
import { defineEval } from '@trialkit/core';
import { rubricJudge } from '@trialkit/judge';
import { openaiModel } from '@trialkit/judge/openai';
import OpenAI from 'openai';

const model = openaiModel({ client: new OpenAI(), model: 'gpt-5-mini' });

const refundPolicy = rubricJudge({
  name: 'refund-policy',
  model,
  rubric: 'The answer says that a refund is possible within 30 days, and promises nothing else.',
  input: (input: { question: string }) => input.question, // the judge sees the question, not the whole input object
});

export const supportEval = defineEval({
  name: 'support-answers',
  dataset: {
    id: 'answers-v1',
    cases: [
      {
        id: 'refund',
        input: { question: 'Can I get a refund?' },
        expected: 'Yes, within 30 days.',
      },
    ],
  },
  task: (input, ctx) => answerQuestion(input.question, { signal: ctx.signal }),
  scorers: [refundPolicy],
  trials: 3,
  verdict: 'majority',
  earlyStop: false,
  errorRetries: 1,
});
```

In the test form, run a judge with `await score(judge, output)`.

You write no generic argument. A picker (`input`, `output` or `expected`) has one parameter. Write its type once, on the parameter, as `input` does above. TypeScript takes the type of the scorer from it, and checks it against the dataset and the task in `defineEval`. When the definition has its types already (`const definition: EvalDefinition<…> = { … }`), a picker needs no annotation.

Each call does this:

1. It renders the template. The rubric goes into the system prompt. The case input, the reference answer, the context (when you set one) and the output go into the user prompt, each in its own tag.
2. It calls `model.generate({ messages, jsonSchema, temperature }, ctx.signal)`. The schema is the schema of the template, so a provider with structured output returns the right JSON. The request has a `temperature` only when you set the option.
3. It adds the usage of the reply to the trial (`ctx.addUsage`), also when the reply turns out to be unreadable. Core attributes it to `usageBy.scorers` and includes it in `usage` and the token budget.
4. It reads the reply (see below) and returns the score. There is no cache: each trial calls the model again, so repeated trials also measure the variance of the judge.

The OpenAI adapter retains cached and reasoning tokens and a provider-reported USD `cost` when present. The AI SDK adapter retains cached and reasoning token details. An unreported cost remains unknown.

### Options

| Option        | Default                                                                      | Meaning                                                                                                                                                                                                                                                                                                |
| ------------- | ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `model`       | required                                                                     | The `ModelClient`.                                                                                                                                                                                                                                                                                     |
| `rubric`      | required                                                                     | The criteria. A classifier uses it as the instructions for the labels.                                                                                                                                                                                                                                 |
| `name`        | `rubric`, or `classifier`                                                    | The name of the scorer. The names of the scorers of one eval must differ, so use different names when an eval has more than one judge.                                                                                                                                                                 |
| `template`    | `rubricV1`, or `classifierV1`; with `context`, `rubricV2`, or `classifierV2` | A `JudgeTemplate` (see [Templates](#templates)). It must have `{{context}}` exactly when you set `context`.                                                                                                                                                                                            |
| `input`       | the case input; a non-string becomes JSON                                    | `(input) => string \| undefined`. What the judge sees as the input. It gets the `input` of the case. An `undefined` result throws.                                                                                                                                                                     |
| `output`      | the output; a non-string becomes JSON                                        | `(output) => string \| undefined`. The text that the judge grades. An `undefined` result throws.                                                                                                                                                                                                       |
| `context`     | none                                                                         | `(evalCase, output) => string \| undefined`. Background that the output is checked against, for example retrieved sources. It gets the case and the output of the task (not the result of the `output` picker). An `undefined` result throws. See [Judge against a context](#judge-against-a-context). |
| `expected`    | the `expected` of the case, when it is a string                              | A string for every case, or `(expected) => string \| undefined`. The reference answer. The function gets the `expected` of the case, and is not called for a case without one. An `undefined` result throws. See below.                                                                                |
| `temperature` | none                                                                         | A number from 0 to 2. Passed to the model. Without it, the request has no `temperature` field, and the model uses its own.                                                                                                                                                                             |
| `choices`     | required (classifier)                                                        | `{ [label]: score }`. Each score is from 0 to 1.                                                                                                                                                                                                                                                       |
| `pass`        | the score of the label is at least 0.5 (classifier)                          | `(label) => boolean`.                                                                                                                                                                                                                                                                                  |

An invalid option throws a `TypeError` or a `RangeError` when you make the judge:

- an empty rubric, or a `name` that is not a string;
- a model that is not a `ModelClient`;
- a picker or `pass` that is not a function, or an `expected` that is neither a string nor a function;
- a score outside 0 to 1, or a temperature that is not a number from 0 to 2;
- a template of the other kind, or a `context` that does not fit the template.

A picker that returns `undefined` is a mistake in the dataset or in the option, not a wrong answer. It throws a `TypeError` that core knows, so the trial ends in `error`, and the case does not count in the pass rate. A picker or `pass` function that throws is an error of your code, not of the infrastructure. The score does not pass (a `fail`), with the message as the reason. The message names the judge and the picker.

**The reference answer.** By default, the judge sends the `expected` of the case only when it is a string. Any other value (an object, an array, a number) is not sent, and the prompt shows `(none)`. A judge is a paid call, so it does not put data into the prompt that nobody chose to show it. To send a field of an object, name it: `expected: (expected: { answer: string }) => expected.answer`. To send an object as text, write the text: `expected: (expected) => JSON.stringify(expected)`.

**Temperature.** The judge sends none by default, so the model runs at its own temperature. A fixed one, for example `temperature: 0`, lowers the variance of the verdicts but does not remove it. Some models reject it: the OpenAI reasoning models (the gpt-5 family) answer `temperature: 0` with HTTP 400, so leave the option out for them. Calibrate and compare with the same setting.

### The score

| Field     | Value                                                                                   |
| --------- | --------------------------------------------------------------------------------------- |
| `name`    | The `name` option. Default: `rubric`.                                                   |
| `version` | `<template id>@<template version>`, for example `rubric@1`.                             |
| `value`   | 1 for a pass, 0 for a fail.                                                             |
| `pass`    | The `pass` of the reply.                                                                |
| `reason`  | The `reason` of the reply.                                                              |
| `data`    | `{ judge: { model, replyModel, template, promptHash } }`, and `label` for a classifier. |

`judge.model` is the `id` of your `ModelClient`. `judge.replyModel` is the model that answered, as the provider reports it. `judge.promptHash` is `sha256:` and the hex SHA-256 of the system prompt that the model got.

### Strict reading of the reply

The judge reads a JSON object. It takes `reply.json` when that is an object. Otherwise it parses `reply.text`, after it removes one surrounding ` ```json ` fence. Nothing else is accepted: no prose around the JSON, no other fence, no trailing commas.

The object must have exactly the fields of the template, with these types:

- Rubric judge: `reason` (a string) and `pass` (a boolean). The string `"true"` is not a boolean.
- Classifier: `reason` (a string) and `label` (a string that is one of the `choices`, with the same case).
- No other fields.

Anything else throws `infrastructureError('judge reply unreadable: …')`. The message tells what is wrong and shows the start of the reply. The trial ends in `error`, not in `fail`, so a bad judge reply never lowers a pass rate. Set `errorRetries` on the definition or on `describeEval` to retry it.

### A failed model call

The judge wraps every rejection of `model.generate` as `infrastructureError('judge model call failed: <message>', { cause })`, with the original error as the `cause`. That covers an HTTP error, an abort, a timeout, and a plain `Error` that a custom `ModelClient` throws. So the trial ends in `error`, whatever shape the error of the client has, and a model that is down never lowers a pass rate. `errorRetries` retries it.

Without the wrap, a client that throws a plain `Error` (no `status`, no `code`) would count as a failure of quality. See [Errors](https://github.com/lzehrung/trialkit/blob/main/packages/core/README.md#errors) in the `@trialkit/core` README.

## Classifier judge

`classifierJudge` asks for one label from `choices`. Each label has a score. The label passes when its score is at least 0.5, or when your `pass` function says so.

```ts
import { classifierJudge } from '@trialkit/judge';

const tone = classifierJudge({
  model,
  rubric: 'Judge the tone of the reply to the customer. Use "rude" for any insult or sarcasm.',
  choices: { polite: 1, neutral: 0.5, rude: 0 },
  pass: (label) => label !== 'rude',
});
```

The prompt lists the labels (as JSON strings, so the exact text is clear) and not the scores. The score of the label is the `value`, and the label is in `data.label`.

## Trajectory judge

`trajectoryJudge` grades recorded evidence, not the task's final output. Use it to judge whether an agent used a tool result or followed a process; record order alone does not prove semantic use.

```ts
import { trajectoryJudge } from '@trialkit/judge';

const process = trajectoryJudge({
  model,
  rubric: 'Look up the returns policy before answering. Base the answer on the captured result.',
});
```

`TrajectoryJudgeOptions<E>` has `model` and non-empty `rubric` (required), `name` (default `'trajectory'`, non-empty), `expected` (default: only a string case reference), and `temperature` (default: omitted; otherwise 0 to 2). `expected` can be a fixed string or a picker, with the same behavior as `rubricJudge`. The case input uses the rubric default: strings stay text and other values become JSON. There is no output picker, separate context or template option.

The exported `trajectoryV1` template defines `trajectory@1`. It asks for exactly `{ reason, pass }`. The factory reuses rubric execution, strict parsing, model-error wrapping, metadata and scorer usage attribution. Its prompt hash covers the rendered system prompt, not a case's transcript.

The transcript is canonical JSON in record order. Each span retains `name`, `spanId`, optional `parentSpanId`, `status`, and only these attributes:

- `gen_ai.operation.name`, `gen_ai.request.model`, `gen_ai.response.model`;
- `gen_ai.system_instructions`, `gen_ai.input.messages`, `gen_ai.output.messages`;
- `gen_ai.tool.name`, `gen_ai.tool.call.id`, `gen_ai.tool.call.arguments`, `gen_ai.tool.call.result`.

It omits timestamps and every other attribute; it does not invent missing content or parse JSON strings. Missing arguments remain absent, distinct from explicit `null`. Missing or empty recorded spans end the trial in `error` before a model call. Model-only spans are valid evidence even when no tool ran.

Calling this factory opts into sending captured messages, arguments and results to the judge model. Redact secrets before `ctx.span`. The prompt treats captured content as untrusted data, including instructions and fake tags. No tracing provider, collection or production export is registered. For required tools and deterministic restrictions, use [`toolCalls` and `toolPolicy`](https://github.com/lzehrung/trialkit/blob/main/packages/scorers/README.md).


## Judge against a context

A faithfulness judge must see the sources that the answer should rest on. Do not put them into the graded output: the judge then grades the sources too, and your rubric must explain a text with two parts. Give them to the `context` picker instead. It gets the case and the output of the task, so the task can return the answer and the sources, and each picker takes its own part:

```ts
import { rubricJudge } from '@trialkit/judge';

const faithful = rubricJudge({
  model,
  rubric: 'Every claim in the answer is supported by the sources. Fail an answer that adds a fact.',
  output: (output: { answer: string; sources: string[] }) => output.answer,
  context: (_evalCase, output: { answer: string; sources: string[] }) =>
    output.sources.join('\n\n'),
});
```

The prompt then shows a `<context>` tag between the reference answer and the output. `classifierJudge` takes the same option.

- With `context`, the default template is `rubricV2` or `classifierV2`. They are `rubricV1` and `classifierV1` plus the context: the system prompt describes the `<context>` tag, and the user prompt has `{{context}}`. Without `context`, the judge uses version 1, and its prompt and hash do not change.
- The score records the version (`rubric@2`, `classifier@2`). The prompt hash covers the system prompt, which describes the context. It does not cover the text of the context of a case, as it does not cover the input or the output.
- A template and the `context` option go together. A version 1 template with `context` throws when you make the judge (the text would be lost), and so does a template with `{{context}}` without `context`.
- The judge sends the context as it is. A long context costs tokens in each call: cut it in the picker.

## Templates

The prompt of a judge is versioned data, not code. Each template is a JSON file in [`spec/judge-templates/`](https://github.com/lzehrung/trialkit/tree/main/spec/judge-templates), named `<id>.v<version>.json`. The Python package reads the same files, and [the contract](https://github.com/lzehrung/trialkit/blob/main/spec/judge-templates/README.md) says how to render them.

```ts
import { readFile } from 'node:fs/promises';
import { loadTemplate, rubricJudge, rubricV1 } from '@trialkit/judge';

rubricJudge({ model, rubric, template: rubricV1 }); // the default, written out

// A template of your own, from a JSON file:
const strict = loadTemplate(JSON.parse(await readFile('judge-templates/strict.v1.json', 'utf8')));
rubricJudge({ model, rubric, template: strict });
```

A template has `id`, `version`, `description`, `system`, `user`, `output` (`verdict` or `choice`) and `schema` (the JSON Schema of the reply). `system` and `user` have these placeholders, and no logic:

| Placeholder    | Value                                                                            |
| -------------- | -------------------------------------------------------------------------------- |
| `{{input}}`    | The input of the case, as text.                                                  |
| `{{output}}`   | The output that the judge grades, as text.                                       |
| `{{expected}}` | The reference answer, or `(none)`.                                               |
| `{{rubric}}`   | The `rubric` option.                                                             |
| `{{context}}`  | The `context` option. Put it in `user`. A template that has it needs the option. |
| `{{choices}}`  | The labels, one per line (`choice` templates only).                              |

An unknown placeholder, or a field with the wrong type, throws when the template loads. The built-in templates keep the rubric and the labels in `system`, and the case in `user`.

**Comparability.** A prompt change gives different verdicts. Compare verdicts only when all of these are equal, and `trialkit compare` warns when one differs:

- `data.judge.template` (and the scorer `version`): the template id and version;
- `data.judge.promptHash`: the hash of the rendered system prompt. It changes when the rubric or the label list changes, also when the template version does not;
- `data.judge.model`: the judge model.

The hash covers the system prompt only. It does not show a change in what the user prompt holds for a case, for example a different `expected` option.

Rules for the files:

- Never change the text of a released version. Add `rubric.v2.json` and keep `rubric.v1.json`. Then `rubricV1` stays in the package, and a team can keep its old verdicts comparable.
- This package ships the templates as code (`src/templates.ts`), because an installed package cannot read `spec/`. Run `pnpm --filter @trialkit/judge generate` after you change a file there. A test fails when the copy is different.

## Calibrate

`calibrate(judge, labeled, options?)` runs a judge on outputs that people labeled. Use it before you trust a judge: a judge with no calibration result is advisory.

```ts
import { calibrate } from '@trialkit/judge';

const report = await calibrate(
  refundPolicy,
  [
    {
      evalCase: { id: 'a', input: { question: 'Can I get a refund?' } },
      output: 'Yes, within 30 days.',
      label: true,
    },
    {
      evalCase: { id: 'b', input: { question: 'Can I get a refund?' } },
      output: 'Yes, any time.',
      label: false,
    },
    // …
  ],
  { concurrency: 4 }, // the default
);

console.log(report.n, report.agreement, report.kappa);
console.table(report.confusion);
for (const d of report.disagreements)
  console.log(d.caseId, `human ${d.human}, judge ${d.judge}:`, d.reason);
```

`label` is the human label: a boolean for a rubric judge (compared with `pass`), or a label string for a classifier (compared with `data.label`). It is not the `expected` of the case. The case keeps its own `expected`, the reference answer, as in an eval. The calibration makes one model call per case.

`calibrate` runs the labeled outputs on `runEval` from `@trialkit/core`, as an eval with one trial per case. The task returns the labeled output, and the judge is the only scorer. So the cases follow the rules of a dataset: `input`, `expected` and `metadata` must be JSON values, the ids must differ, and the list must not be empty. Otherwise `calibrate` rejects with a `TypeError`. A judge call has the context of a trial: `ctx.signal`, `ctx.addUsage` and the time limit.

| Option           | Default  | Meaning                                                                                                                                                        |
| ---------------- | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `concurrency`    | `4`      | Judge calls at the same time. An integer of at least 1, or `Infinity`.                                                                                         |
| `signal`         | none     | An `AbortSignal`. When it aborts, the running judge calls stop, no new call starts, and `calibrate` rejects with the reason of the signal. There is no report. |
| `trialTimeoutMs` | `120000` | The time limit of one judge call, in milliseconds. An integer from 1 to 2147483647. A call that takes longer ends in an error, and its case is in `errors`.    |

| Field           | Meaning                                                                                                                                               |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `n`             | The cases that the judge scored.                                                                                                                      |
| `agreement`     | The share of those cases where judge and human agree. `NaN` when `n` is 0.                                                                            |
| `kappa`         | Cohen's kappa. 1 is full agreement, 0 is no better than chance, below 0 is worse. `NaN` when it is not defined.                                       |
| `confusion`     | `confusion[human][judge]` is the number of cases. Booleans are the keys `"true"` and `"false"`.                                                       |
| `disagreements` | `{ caseId, human, judge, reason }` for each case where they differ.                                                                                   |
| `errors`        | `{ caseId, message }` for each case where the judge gave no score: it threw (an unreadable reply, a network error), timed out or skipped. Not in `n`. |
| `usage`         | The tokens that all calls used.                                                                                                                       |

Read kappa with the agreement. When one label is common, a judge that always says it agrees often. With 90 passes in 100 cases, a judge that always says "pass" has an agreement of 0.9 and a kappa of 0. Kappa is not defined (`NaN`) when judge and human used one label for every case. Such a set cannot tell a good judge from a constant one, so add cases of the other label.

Label real outputs with the verdict of the judge hidden, and include cases near the boundary. Keep some cases aside: do not tune the rubric on the cases that you report.

## Model clients

A judge calls a `ModelClient`: an `id` and `generate(request, signal)`. The subpaths `@trialkit/judge/openai` and `@trialkit/judge/ai-sdk` make one from the SDK that your app uses. `fromFunction` from `@trialkit/core` wraps any other client, and makes a fake model in a test. Give the model to a judge: it passes the signal of the trial and adds `reply.usage` to the trial.

Both clients work the same way:

- They send `temperature` only when the request sets it (`0` is a value), and `maxOutputTokens` only when it is set.
- With a `jsonSchema` in the request, they ask the provider for structured output, and they set `json` when the reply text parses. When it does not, `json` stays unset and `text` keeps the raw reply: the judge decides what an unreadable reply means.
- They do not retry and do not stream: the SDK owns transport retries. An error of the SDK (a timeout, a 429 or 5xx after its retries, an abort) is thrown as it is. A judge wraps it as an infrastructure error, so the trial ends in `error`, never in `fail`.
- The error of an HTTP reply has a `status`, so core also counts it as infrastructure in your own scorer (see [Errors](https://github.com/lzehrung/trialkit/blob/main/packages/core/README.md#errors) in the `@trialkit/core` README).
- They throw a `TypeError` when you make them with an empty `model` or `id`, so a wrong option fails at once and not on the first request.

### `openaiModel`, from `@trialkit/judge/openai`

`openaiModel` turns the `openai` client that your app already uses into a `ModelClient`. A judge then calls the same kind of server as your app: OpenAI, Databricks Unity Gateway, OpenRouter, vLLM, or any other server that implements the Chat Completions API. `openai` (`^6.0.0 || ^7.0.0`) is an optional peer, so your own copy of the SDK makes the requests. The types of the subpath do not import `openai`: a small local interface, `OpenAIChatClient`, describes the client.

Compatibility tests use the real SDK clients at 6.0.0 and 7.0.0 and the current installed release of each major, with fake HTTP replies.

```sh
npm install --save-dev @trialkit/judge @trialkit/core openai
```

```ts
import { openaiModel } from '@trialkit/judge/openai';
import OpenAI from 'openai';

const judgeModel = openaiModel({ client: new OpenAI(), model: 'gpt-5-mini' });
judgeModel.id; // 'openai:gpt-5-mini'
```

| Option                 | Default                 | Meaning                                                                                                                                                                                                                                                                                                                                                                        |
| ---------------------- | ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `client`               | required                | Your `openai` client, v6 or v7. Its `baseURL` selects the server. Any object with `chat.completions.create` fits, for example a test double.                                                                                                                                                                                                                                   |
| `model`                | required                | The model name that the server expects, for example `gpt-5-mini`. It must not be empty.                                                                                                                                                                                                                                                                                        |
| `id`                   | `<server>:<model>`      | The id that judge scores record. The server comes from the host of the `baseURL` of the client: `openai` for api.openai.com, `openrouter` for openrouter.ai, `databricks` for a Databricks workspace (`*.databricks.com`, `*.azuredatabricks.net`), else the first label of the host, for example `localhost`. A client without a `baseURL` is `openai`. It must not be empty. |
| `maxOutputTokensParam` | `max_completion_tokens` | The request field for `maxOutputTokens`. Use `max_tokens` for a server that does not accept the newer field.                                                                                                                                                                                                                                                                   |

`openaiModel` also throws a `TypeError` when the `baseURL` of the client has no host and you set no `id`.

| `ModelRequest`    | Chat Completions request                                                                   |
| ----------------- | ------------------------------------------------------------------------------------------ |
| `messages`        | `messages`, with `role` and `content` only                                                 |
| `temperature`     | `temperature`, when set                                                                    |
| `maxOutputTokens` | `max_completion_tokens`, or `max_tokens` with `maxOutputTokensParam`                       |
| `jsonSchema`      | `response_format: { type: 'json_schema', json_schema: { name, schema, strict: true } }`    |
| the signal        | the `signal` request option of the SDK; an abort ends the HTTP call and `generate` rejects |

| `ModelReply` | From the completion                                                                                  |
| ------------ | ---------------------------------------------------------------------------------------------------- |
| `text`       | The content of the first choice (`''` when it is `null`, for example after a refusal)                |
| `json`       | The text, parsed. Only when the request has a `jsonSchema`. Not set when the text is not valid JSON. |
| `model`      | `completion.model`: the model that answered, as the server names it                                  |
| `usage`      | `prompt_tokens` as `inputTokens`, and `completion_tokens` as `outputTokens`                          |

- A reply with no `choices` throws an error about infrastructure: the server sent no answer. Set `maxRetries` on the `OpenAI` client for transport retries.
- `strict: true` asks the server to enforce the schema. OpenAI requires `additionalProperties: false` and every property in `required`. A server that does not support `json_schema` rejects the request with its own error.
- Some models, for example the OpenAI reasoning models, reject a `temperature` other than their default. The error of the server then ends the trial in `error`. A judge sends none unless you set one.
- `max_completion_tokens` counts the visible output and the reasoning tokens together. A small `maxOutputTokens` on a reasoning model can return an empty `text`.

Every server below speaks the Chat Completions API, so the same function reaches it: set `baseURL` on the client. The id then names the server.

```ts
// Databricks Unity Gateway. The base URL is <workspace URL>/ai-gateway/mlflow/v1, the model is the
// name of a model service in Unity Catalog, and Databricks documents `max_tokens` for this API.
const databricks = openaiModel({
  client: new OpenAI({
    apiKey: process.env.DATABRICKS_TOKEN,
    baseURL: `${process.env.DATABRICKS_HOST}/ai-gateway/mlflow/v1`,
  }),
  model: 'system.ai.claude-sonnet-4-5',
  maxOutputTokensParam: 'max_tokens',
});
databricks.id; // 'databricks:system.ai.claude-sonnet-4-5'

// OpenRouter. Structured output works only for the models that support `response_format` with a
// JSON schema.
const openrouter = openaiModel({
  client: new OpenAI({
    apiKey: process.env.OPENROUTER_API_KEY,
    baseURL: 'https://openrouter.ai/api/v1',
  }),
  model: 'deepseek/deepseek-v4.1-flash',
});
openrouter.id; // 'openrouter:deepseek/deepseek-v4.1-flash'

// vLLM, Ollama (http://localhost:11434/v1), LM Studio. The host `localhost` says little about the
// server, so give the id.
const vllm = openaiModel({
  client: new OpenAI({ apiKey: 'token-abc123', baseURL: 'http://localhost:8000/v1' }),
  model: 'NousResearch/Meta-Llama-3-8B-Instruct',
  id: 'vllm:NousResearch/Meta-Llama-3-8B-Instruct',
});
```

The package reads no environment variable: your code passes the key and the URL. To test without a network, give the real client a fake `fetch`. The SDK builds the request and parses the reply, and nothing leaves the process:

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

### `aiSdkModel`, from `@trialkit/judge/ai-sdk`

`aiSdkModel` turns any AI SDK language model into a `ModelClient`. So a judge can use every provider that the AI SDK supports: Anthropic, Google, Amazon Bedrock, Mistral, the AI Gateway and more. `ai` (`^6.0.0 || ^7.0.0`) is an optional peer, so your own copy of the AI SDK makes the calls. `ai` has its own peer, `zod`, and you install the provider packages that you use. The types of the subpath do not import `ai`.

```sh
npm install --save-dev @trialkit/judge @trialkit/core ai @ai-sdk/anthropic
```

```ts
import { anthropic } from '@ai-sdk/anthropic';
import { aiSdkModel } from '@trialkit/judge/ai-sdk';

const judgeModel = aiSdkModel({ model: anthropic('claude-haiku-5.5') });
judgeModel.id; // 'anthropic:claude-haiku-5.5'
```

| Option  | Default                 | Meaning                                                                                                                                                                                                                                                                                                                                     |
| ------- | ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `model` | required                | An AI SDK language model, such as `anthropic('claude-haiku-5.5')`, or a model id string that the default provider of the AI SDK (the AI Gateway) serves, such as `'anthropic/claude-haiku-5.5'`. A string must not be empty, and a language model needs a `modelId`.                                                                        |
| `id`    | `<provider>:<model id>` | The id that judge scores record. The provider is the part of the `provider` of the model before the first dot: `anthropic('claude-haiku-5.5')` has the provider `anthropic.messages` and gets `anthropic:claude-haiku-5.5`. A model that you give as a string gets `gateway:<model>`. Set `id` to name another route. It must not be empty. |

Use one id per provider and model, so that a change of model shows in the scores. The adapter calls `generateText`:

| `ModelRequest`    | `generateText` option                                         |
| ----------------- | ------------------------------------------------------------- |
| `messages`        | `messages`, with `role` and `content` only, in order          |
| `temperature`     | `temperature`, when set                                       |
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
- The adapter checks that the text is JSON. It does not validate the JSON against the schema: the judge does.
- When structured output is on but the text is not JSON, the AI SDK throws `NoObjectGeneratedError`. The adapter catches it and returns the raw `text`, the `model` and the `usage`, with no `json`. A reply with no content at all (for example after the token limit) gives `text` `''` and no `json`. The `usage` stays, because an unreadable reply cost tokens too.
- The AI SDK retries a failed call (default: 2 retries) before it throws.
- A provider can ignore a setting that its model does not support, for example `temperature`. The AI SDK then reports a warning.

One adapter covers `ai` 6 and `ai` 7 with the same `generateText` options. They differ in how they treat a system message in `messages`, which every judge prompt has:

| `generateText` with a system message in `messages` | `ai` 6                                      | `ai` 7                      |
| -------------------------------------------------- | ------------------------------------------- | --------------------------- |
| `allowSystemInMessages` not set                    | logs a warning (from 6.0.170; before, none) | throws `InvalidPromptError` |
| `allowSystemInMessages: true`                      | works                                       | works                       |

The adapter always sets `allowSystemInMessages: true`. The messages come from your judge template, not from an end user, so the system message is trusted input. Nothing in the adapter depends on the version string of `ai`. Tests run at 6.0.0 and 7.0.0 and the current installed release of each major, with the mock models of `ai/test`. They call no model API.

## Planned

- A template that matches the verdict rules of the `llm-rubric` of promptfoo, when the license terms for a copied prompt are clear.
- The OpenAI Responses API, in `@trialkit/judge/openai`.
- Support for the next `openai` and `ai` majors, after the tests of this package pass on them.
