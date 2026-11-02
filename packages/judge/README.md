# @trialkit/judge

Model-graded scorers for trialkit. A judge is a scorer that asks a model about an output.

- `rubricJudge`: does the output meet a rubric? Gives pass or fail, and a reason.
- `classifierJudge`: which label from a fixed list fits the output? Gives the label, its score and a reason.
- A `context` picker for both: the retrieved sources, or other background, that the output is checked against (see Judge against a context).
- Versioned prompt templates. Each score records the template, a hash of the system prompt and the judge model, so you know when verdicts stop being comparable.
- `calibrate`: runs a judge on outputs that people labeled, and reports agreement, Cohen's kappa and a confusion matrix.

A judge reads the reply of the model strictly. A reply that is not exactly the JSON that the template asks for ends the trial in `error`. It never counts as a pass or a fail.

## Install

```sh
npm install --save-dev @trialkit/judge @trialkit/core
```

Node.js 22.12 or later; the code also runs in Bun, Deno and other runtimes that have `crypto.subtle`. TypeScript 5.4 or later, because the types use `NoInfer`. The package has no dependencies; `@trialkit/core` is a peer. A judge needs a model client. Use `@trialkit/model-openai` (peer `openai`), `@trialkit/model-ai-sdk` (peer `ai`), or `fromFunction` from `@trialkit/core` for any other client.

The package also exports the type `Scorer` of `@trialkit/core`. With it, `tsc` can write the declaration of a judge that your code exports, also when your code cannot import `@trialkit/core` (error TS2883 or TS2742). That happens with pnpm when `@trialkit/core` is not in your own `package.json`.

## Rubric judge

`rubricJudge` takes a model and a rubric in plain words. It passes an output that meets the whole rubric.

With `fromFunction`, you wrap any client. This one needs no network, so it also works in a unit test:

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

With `@trialkit/model-openai`:

```ts
import { defineEval } from '@trialkit/core';
import { rubricJudge } from '@trialkit/judge';
import { openaiModel } from '@trialkit/model-openai';
import OpenAI from 'openai';

const model = openaiModel({ client: new OpenAI(), model: 'gpt-5-mini' });

const refundPolicy = rubricJudge({
  name: 'refund-policy',
  model,
  rubric: 'The answer says that a refund is possible within 30 days, and promises nothing else.',
  input: (input: { question: string }) => input.question, // the judge sees the question, not the whole input object
  temperature: null, // the gpt-5 models reject `temperature: 0`, so leave the field out of the request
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
  attempts: 3,
  verdict: 'majority',
  earlyStop: false,
  errorRetries: 1,
});
```

You write no generic argument. A picker (`input`, `output` or `expected`) has one parameter. Write its type once, on the parameter, as `input` does above. TypeScript takes the type of the scorer from it, and checks it against the dataset and the task in `defineEval`. When the definition has its types already (`const definition: EvalDefinition<…> = { … }`), a picker needs no annotation.

Each call does this:

1. It renders the template. The rubric goes into the system prompt. The case input, the reference answer, the context (when you set one) and the output go into the user prompt, each in its own tag.
2. It calls `model.generate({ messages, jsonSchema, temperature }, ctx.signal)`. The schema is the schema of the template, so a provider with structured output returns the right JSON. The request has no `temperature` field when the option is `null`.
3. It adds the token usage of the reply to the trial (`ctx.addUsage`), also when the reply turns out to be unreadable.
4. It reads the reply (see below) and returns the score. There is no cache: each attempt calls the model again, so repeated trials also measure the variance of the judge.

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

### Options

| Option        | Default                                                                      | Meaning                                                                                                                                                                                                                                                                    |
| ------------- | ---------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `model`       | required                                                                     | The `ModelClient`.                                                                                                                                                                                                                                                         |
| `rubric`      | required                                                                     | The criteria. A classifier uses it as the instructions for the labels.                                                                                                                                                                                                     |
| `name`        | `rubric`, or `classifier`                                                    | The name of the scorer. The names of the scorers of one eval must differ, so use different names when an eval has more than one judge.                                                                                                                                     |
| `template`    | `rubricV1`, or `classifierV1`; with `context`, `rubricV2`, or `classifierV2` | A `JudgeTemplate` (see Templates). It must have `{{context}}` exactly when you set `context`.                                                                                                                                                                              |
| `input`       | the case input; a non-string becomes JSON                                    | `(input) => string \| undefined`. What the judge sees as the input. It gets the `input` of the case. An `undefined` result throws.                                                                                                                                         |
| `output`      | the output; a non-string becomes JSON                                        | `(output) => string \| undefined`. The text that the judge grades. An `undefined` result throws.                                                                                                                                                                           |
| `context`     | none                                                                         | `(evalCase, output) => string \| undefined`. Background that the output is checked against, for example retrieved sources. It gets the case and the output of the task (not the result of the `output` picker). An `undefined` result throws. See Judge against a context. |
| `expected`    | the `expected` of the case, when it is a string                              | A string for every case, or `(expected) => string \| undefined`. The reference answer. The function gets the `expected` of the case, and is not called for a case without one. An `undefined` result throws. See below.                                                    |
| `temperature` | `0`                                                                          | A number from 0 to 2, or `null`. Passed to the model. `null` leaves the field out of the request.                                                                                                                                                                          |
| `choices`     | required (classifier)                                                        | `{ [label]: score }`. Each score is from 0 to 1.                                                                                                                                                                                                                           |
| `pass`        | the score of the label is at least 0.5 (classifier)                          | `(label) => boolean`.                                                                                                                                                                                                                                                      |

An invalid option throws when you make the judge, as a `TypeError` or a `RangeError`: an empty rubric, a `name` that is not a string, a model that is not a `ModelClient`, a picker or `pass` that is not a function, an `expected` that is neither a string nor a function, a score outside 0 to 1, a temperature that is not a number from 0 to 2 or `null`, a template of the other kind, or a `context` that does not fit the template. A picker that returns `undefined` is a mistake in the dataset or in the option, not a wrong answer: it throws a `TypeError` that core knows, so the trial ends in `error`, and the case does not count in the pass rate. A picker or `pass` function that throws is an error of your code, not of the infrastructure: the score does not pass (a `fail`), with the message as the reason. The message names the judge and the picker.

**The reference answer.** By default the judge sends the `expected` of the case only when it is a string. Any other value (an object, an array, a number) is not sent, and the prompt shows `(none)`. A judge is a paid call, so it does not put structured data into the prompt that nobody chose to show it. To send a field of an object, name it: `expected: (expected: { answer: string }) => expected.answer`. To send an object as text, write the text: `expected: (expected) => JSON.stringify(expected)`.

**Temperature.** The default is `0`. It lowers the variance of the verdicts but does not remove it. Some models do not accept a temperature: the OpenAI reasoning models (the gpt-5 family) answer `temperature: 0` with HTTP 400. For these, set `temperature: null`. The judge then leaves the field out, and the model runs at its own fixed or default temperature, so expect more variance between trials than at 0. Calibrate and compare with the same setting.

### Strict reading of the reply

The judge reads a JSON object. It takes `reply.json` when that is an object. Otherwise it parses `reply.text`, after it removes one surrounding ` ```json ` fence. Nothing else is accepted: no prose around the JSON, no other fence, no trailing commas.

The object must have exactly the fields of the template, with these types:

- Rubric judge: `reason` (a string) and `pass` (a boolean). The string `"true"` is not a boolean.
- Classifier: `reason` (a string) and `label` (a string that is one of the `choices`, with the same case).
- No other fields.

Anything else throws `infrastructureError('judge reply unreadable: …')`. The message tells what is wrong and shows the start of the reply. The trial ends in `error`, not in `fail`, so a bad judge reply never lowers a pass rate. Set `errorRetries` on the definition or on `describeEval` to retry it.

### A failed model call

The judge wraps every rejection of `model.generate` (an HTTP error, an abort, a timeout, and a plain `Error` that a custom `ModelClient` throws) as `infrastructureError('judge model call failed: <message>', { cause })`. The original error is the `cause`. So the trial ends in `error`, whatever shape the error of the client has, and a model that is down never lowers a pass rate. `errorRetries` retries it. Without the wrap, a client that throws a plain `Error` (no `status`, no `code`) would be sorted as a failure of quality (see the Errors section of the [`@trialkit/core` README](https://github.com/lzehrung/trialkit/blob/main/packages/core/README.md#errors)).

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

## Judge against a context

A faithfulness judge must see the sources that the answer should rest on. Do not put them into the graded output: the judge then grades the sources too, and your rubric must explain a text with two parts. Give them to the `context` picker. It gets the case and the output of the task, so the task can return the answer and the sources, and each picker takes its own part:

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
- The judge sends the context as it is. A long context costs tokens in each call; cut it in the picker.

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

**Comparability.** A prompt change gives different verdicts, so compare verdicts only when all of these are equal:

- `data.judge.template` (and the scorer `version`): the template id and version;
- `data.judge.promptHash`: the hash of the rendered system prompt. It changes when the rubric or the label list changes, also when the template version does not;
- `data.judge.model`: the judge model.

The hash covers the system prompt only. It does not show a change in what the user prompt holds for a case, for example a different `expected` option.

Rules for the files:

- Never change the text of a released version. Add `rubric.v2.json` and keep `rubric.v1.json`. Then `rubricV1` stays in the package, and a team can keep its old verdicts comparable.
- This package ships the templates as code (`src/templates.ts`), because an installed package cannot read `spec/`. Run `pnpm --filter @trialkit/judge generate` after you change a file there. A test fails when the copy is different.

## Calibrate

`calibrate(judge, labeled, options?)` runs a judge on outputs that people labeled. Use it before you trust a judge. A judge with no calibration result is advisory.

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

Read kappa with the agreement. When one label is common, a judge that always says it agrees often. With 90 passes in 100 cases, a judge that always says "pass" has an agreement of 0.9 and a kappa of 0. Kappa is not defined (`NaN`) when judge and human used one label for every case: such a set cannot tell a good judge from a constant one, so add cases of the other label.

Label real outputs, with the judge's verdict hidden, and include cases near the boundary. Keep some cases aside: do not tune the rubric on the cases that you report.

## Use judges for free text only

A judge adds cost, latency and variance. For a class, an extracted field or a number, use a deterministic scorer (`@trialkit/scorers`). Use a judge when only a reader can decide: tone, faithfulness to a source, whether a free-text answer covers the points that it must.

## Planned

- A template that matches the verdict rules of promptfoo's `llm-rubric`, when the license terms for a copied prompt are clear.
- `trialkit-judge` for Python, reading the same templates.
- `trialkit compare` warnings when the template, the prompt hash or the judge model differ between two runs.
