# Judge templates

Prompts for model-graded scorers, as data (design section 8). `@trialkit/judge` (TypeScript) and `trialkit-judge` (Python) use the same files, prompts, hashes and verdict rules.

## Files

- One file per template version: `<id>.v<version>.json`, for example `rubric.v1.json`.
- Never change the text of a released version. A changed prompt gives different verdicts, so it needs a new file (`rubric.v2.json`). Keep the old file: runs that used it stay comparable.
- A new or changed file also needs a new copy in both judge packages. Run `pnpm --filter @trialkit/judge generate` for TypeScript and copy the JSON into the Python judge package. Tests compare the package copies with these files.

| Field         | Meaning                                                                                                                 |
| ------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `id`          | Letters, digits, `_` and `-`. The JSON Schema name that the model API sees.                                             |
| `version`     | Letters, digits, `.`, `_` and `-`. A string, for example `1`.                                                           |
| `description` | What the template does, in one or two sentences.                                                                        |
| `system`      | The system prompt, with placeholders.                                                                                   |
| `user`        | The user prompt, with placeholders.                                                                                     |
| `output`      | `verdict`: the model replies `{ "reason", "pass" }`. `choice`: the model replies `{ "reason", "label" }`.               |
| `schema`      | The JSON Schema of the reply. A judge sends it as the structured-output schema. `reason` comes first, then the verdict. |

## Placeholders

A placeholder is `{{name}}`, with no spaces inside the braces.

| Placeholder    | Value                                                                                                                                                                      | Template kind |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------- |
| `{{input}}`    | The case input, as text.                                                                                                                                                   | both          |
| `{{output}}`   | The output that the judge grades, as text.                                                                                                                                 | both          |
| `{{expected}}` | The reference answer, as text. `(none)` when the case has none.                                                                                                            | both          |
| `{{rubric}}`   | The rubric (verdict) or the instructions for the labels (choice), as the app wrote them.                                                                                   | both          |
| `{{context}}`  | The context of the case, as text: background that the output is checked against, for example retrieved sources. Only a template that has this placeholder shows a context. | both          |
| `{{choices}}`  | The labels, one per line. Each line is `- ` and the label as a JSON string, for example `- "polite"`. Scores are not shown.                                                | `choice` only |

- Rendering is one pass of text replacement. There is no logic. A value that contains `{{...}}` stays as it is.
- Any other `{{...}}` in `system` or `user` is an error when the template loads. So is `{{choices}}` in a `verdict` template.
- A non-string value becomes its JSON text.
- The prompt keeps the case input, the output, the reference answer and the context in tags (`<input>`, `<expected>`, `<output>`, `<context>`), and tells the model to treat them as data. Put the rubric and the labels in `system`: they define the judge, so the prompt hash covers them.
- A judge that gets a `context` picker from the app uses a template with `{{context}}` (`rubric.v2`, `classifier.v2`). It is an error to give a context to a template without the placeholder, or to use a template with the placeholder and give no context: the text would be lost, or the placeholder would stay empty. A judge without a context uses version 1, so the hash and the verdicts of existing runs do not change.
- `trajectory.v1` uses `{{output}}` for the ordered, selected span transcript. It grades the agent's recorded process, not just its final answer. The caller opts into sending captured messages and tool content; unrelated attributes and timestamps are omitted. An empty span list is rejected before rendering or calling the model.

## Request

A judge sends two messages, `system` and then `user`, and the `schema` of the template as the structured-output schema. The name of that schema is the template `id`. The request has no temperature unless the app sets one, because some models reject a temperature other than their default.

## Reply

The judge reads a JSON object, in this order of preference:

1. The structured output of the model client, when it is an object.
2. The reply text parsed as JSON. One surrounding ` ```json ` fence is removed first. Nothing else is accepted: no prose around the JSON, no other fence, no trailing commas.

The object has exactly the fields of the template's `output` kind, and no others:

- `verdict`: `reason` (a string) and `pass` (a boolean).
- `choice`: `reason` (a string) and `label` (a string that is one of the labels).

Any other reply is an error (`judge reply unreadable: ...`), never a pass and never a fail.

## What a judge records

- `judge.template`: `<id>@<version>`.
- `judge.promptHash`: `sha256:` and the lowercase hex SHA-256 of the UTF-8 bytes of the rendered `system` prompt. A changed rubric or label list changes it, even when the version stays the same.
- `judge.model` and `judge.replyModel`: the client id and the model that answered.
- The scorer version is `<id>@<version>`.
