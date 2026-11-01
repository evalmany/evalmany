# @trialkit/judge

Model-graded scorers for trialkit. A judge is a scorer that asks a model about an output.

- `rubricJudge`: does the output meet a rubric? Gives pass or fail, and a reason.
- `classifierJudge`: which label from a fixed list fits the output? Gives the label, its score and a reason.
- Versioned prompt templates. Each score records the template, a hash of the system prompt and the judge model, so you know when verdicts stop being comparable.
- `calibrate`: runs a judge on outputs that people labeled, and reports agreement, Cohen's kappa and a confusion matrix.

A judge reads the reply of the model strictly. A reply that is not exactly the JSON that the template asks for ends the trial in `error`. It never counts as a pass or a fail.

## Install

```sh
npm install --save-dev @trialkit/judge @trialkit/core
```

Node.js 22.12 or later; the code also runs in Bun, Deno and other runtimes that have `crypto.subtle`. The package has no dependencies; `@trialkit/core` is a peer. A judge needs a model client. Use `@trialkit/model-openai` (peer `openai`), `@trialkit/model-ai-sdk` (peer `ai`), or `fromFunction` from `@trialkit/core` for any other client.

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

const refundPolicy = rubricJudge<{ question: string }>({
  name: 'refund-policy',
  model,
  rubric: 'The answer says that a refund is possible within 30 days, and promises nothing else.',
  input: (evalCase) => evalCase.input.question, // the judge sees the question, not the whole input object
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
  subject: (input, ctx) => answerQuestion(input.question, { signal: ctx.signal }),
  scorers: [refundPolicy],
  policy: { attempts: 3, verdict: 'majority', earlyStop: false, errorRetries: 1 },
});
```

Each call does this:

1. It renders the template. The rubric goes into the system prompt. The case input, the output and the reference answer go into the user prompt, each in its own tag.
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

| Option        | Default                                             | Meaning                                                                                           |
| ------------- | --------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `model`       | required                                            | The `ModelClient`.                                                                                |
| `rubric`      | required                                            | The criteria. A classifier uses it as the instructions for the labels.                            |
| `name`        | `rubric`, or `classifier`                           | The name of the scorer. Use different names when an eval has more than one judge.                 |
| `template`    | `rubricV1`, or `classifierV1`                       | A `JudgeTemplate` (see Templates).                                                                |
| `input`       | the case input; a non-string becomes JSON           | `(evalCase) => string`. What the judge sees as the input.                                         |
| `output`      | the output; a non-string becomes JSON               | `(output) => string`. The text that the judge grades.                                             |
| `expected`    | the `expected` of the case as text, or none         | `(evalCase) => string \| undefined`. The reference answer. The prompt shows `(none)` without one. |
| `temperature` | `0`                                                 | `number \| null`. Passed to the model. `null` leaves the field out of the request.                |
| `choices`     | required (classifier)                               | `{ [label]: score }`. Each score is from 0 to 1.                                                  |
| `pass`        | the score of the label is at least 0.5 (classifier) | `(label) => boolean`.                                                                             |

An invalid option (an empty rubric, a score outside 0 to 1, a template of the other kind) throws when you make the judge.

**Temperature.** The default is `0`. It lowers the variance of the verdicts but does not remove it. Some models do not accept a temperature: the OpenAI reasoning models (the gpt-5 family) answer `temperature: 0` with HTTP 400. For these, set `temperature: null`. The judge then leaves the field out, and the model runs at its own fixed or default temperature, so expect more variance between trials than at 0. Calibrate and compare with the same setting.

### Strict reading of the reply

The judge reads a JSON object. It takes `reply.json` when that is an object. Otherwise it parses `reply.text`, after it removes one surrounding ` ```json ` fence. Nothing else is accepted: no prose around the JSON, no other fence, no trailing commas.

The object must have exactly the fields of the template, with these types:

- Rubric judge: `reason` (a string) and `pass` (a boolean). The string `"true"` is not a boolean.
- Classifier: `reason` (a string) and `label` (a string that is one of the `choices`, with the same case).
- No other fields.

Anything else throws `infrastructureError('judge reply unreadable: …')`. The message tells what is wrong and shows the start of the reply. The trial ends in `error`, not in `fail`, so a bad judge reply never lowers a pass rate. Set `errorRetries` in the trial policy to retry it.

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

## Templates

The prompt of a judge is versioned data, not code. Each template is a JSON file in [`spec/judge-templates/`](../../spec/judge-templates), named `<id>.v<version>.json`. The Python package reads the same files, and [the contract](../../spec/judge-templates/README.md) says how to render them.

```ts
import { readFile } from 'node:fs/promises';
import { loadTemplate, rubricJudge, rubricV1 } from '@trialkit/judge';

rubricJudge({ model, rubric, template: rubricV1 }); // the default, written out

// A template of your own, from a JSON file:
const strict = loadTemplate(JSON.parse(await readFile('judge-templates/strict.v1.json', 'utf8')));
rubricJudge({ model, rubric, template: strict });
```

A template has `id`, `version`, `description`, `system`, `user`, `output` (`verdict` or `choice`) and `schema` (the JSON Schema of the reply). `system` and `user` have these placeholders, and no logic:

| Placeholder    | Value                                               |
| -------------- | --------------------------------------------------- |
| `{{input}}`    | The input of the case, as text.                     |
| `{{output}}`   | The output that the judge grades, as text.          |
| `{{expected}}` | The reference answer, or `(none)`.                  |
| `{{rubric}}`   | The `rubric` option.                                |
| `{{choices}}`  | The labels, one per line (`choice` templates only). |

An unknown placeholder, or a field with the wrong type, throws when the template loads. The built-in templates keep the rubric and the labels in `system`, and the case in `user`.

**Comparability.** A prompt change gives different verdicts, so compare verdicts only when all of these are equal:

- `data.judge.template` (and the scorer `version`): the template id and version;
- `data.judge.promptHash`: the hash of the rendered system prompt. It changes when the rubric or the label list changes, also when the template version does not;
- `data.judge.model`: the judge model.

Rules for the files:

- Never change the text of a released version. Add `rubric.v2.json` and keep `rubric.v1.json`. Then `rubricV1` stays in the package, and a team can keep its old verdicts comparable.
- This package ships the templates as code (`src/templates.ts`), because an installed package cannot read `spec/`. Run `pnpm --filter @trialkit/judge generate` after you change a file there. A test fails when the copy is different.

## Calibrate

`calibrate(judge, labeled, { concurrency })` runs a judge on outputs that people labeled. Use it before you trust a judge. A judge with no calibration result is advisory.

```ts
import { calibrate } from '@trialkit/judge';

const report = await calibrate(
  refundPolicy,
  [
    {
      evalCase: { id: 'a', input: { question: 'Can I get a refund?' } },
      output: 'Yes, within 30 days.',
      expected: true,
    },
    {
      evalCase: { id: 'b', input: { question: 'Can I get a refund?' } },
      output: 'Yes, any time.',
      expected: false,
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

`expected` is the human label: a boolean for a rubric judge (compared with `pass`), or a label string for a classifier (compared with `data.label`). The calibration makes one model call per case.

| Field           | Meaning                                                                                                                |
| --------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `n`             | The cases that the judge scored.                                                                                       |
| `agreement`     | The share of those cases where judge and human agree. `NaN` when `n` is 0.                                             |
| `kappa`         | Cohen's kappa. 1 is full agreement, 0 is no better than chance, below 0 is worse. `NaN` when it is not defined.        |
| `confusion`     | `confusion[human][judge]` is the number of cases. Booleans are the keys `"true"` and `"false"`.                        |
| `disagreements` | `{ caseId, human, judge, reason }` for each case where they differ.                                                    |
| `errors`        | `{ caseId, message }` for each case where the judge threw (an unreadable reply, a network error). They are not in `n`. |
| `usage`         | The tokens that all calls used.                                                                                        |

Read kappa with the agreement. When one label is common, a judge that always says it agrees often. With 90 passes in 100 cases, a judge that always says "pass" has an agreement of 0.9 and a kappa of 0. Kappa is not defined (`NaN`) when judge and human used one label for every case: such a set cannot tell a good judge from a constant one, so add cases of the other label.

Label real outputs, with the judge's verdict hidden, and include cases near the boundary. Keep some cases aside: do not tune the rubric on the cases that you report.

## Use judges for free text only

A judge adds cost, latency and variance. For a class, an extracted field or a number, use a deterministic scorer (`@trialkit/scorers`). Use a judge when only a reader can decide: tone, faithfulness to a source, whether a free-text answer covers the points that it must.

## Planned

- A template that matches the verdict rules of promptfoo's `llm-rubric`, when the license terms for a copied prompt are clear.
- `trialkit-judge` for Python, reading the same templates.
- `trialkit compare` warnings when the template, the prompt hash or the judge model differ between two runs.
