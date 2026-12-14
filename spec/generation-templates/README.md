# Generation templates

Prompts for the model call that drafts eval cases, as data (rationale: [design](../../docs/design.md)). `@trialkit/judge/generate` (TypeScript) and `trialkit.judge.generate` (Python) use the same file, prompts, hashes and reply rules.

## Files

- One file per template version: `<id>.v<version>.json`. `cases.v1.json` drafts eval cases. `evaluation-steps.v1.json` drafts ordered evaluation steps for a person to review and freeze; [Frozen evaluation steps](../steps-judge.md) defines its one-call request, strict reply and options.
- `classifier-labels.v1.json` drafts [classifier labels](#label-generation). The draft does not change a judge.
- `dag-task.v1.json` produces text for later nodes of a [decision graph](../dag.md); its placeholders are `question` and `evidence`, and its strict reply is `{ "reason": string, "text": string }`. Its call options and provenance follow the decision-graph contract, not the case-generation options below.
- A template with a long prompt can be a YAML file in `spec/judge-templates/generation/`: `<id>.v<version>.yaml`, with the same fields. The generator writes the JSON copy for the wheel. `attacks.v1.yaml` and `attack-rewrite.v1.yaml` draft [attacks](../generated-attacks.md); they have the placeholders of `cases.v1.json`. `simulate-user.v1.yaml` plays the user of [`simulateUser`](../simulate-user.md), `simulate-attacker.v1.yaml` plays the attacker of [`simulateAttacker`](../simulate-attacker.md), and `refine-attack.v1.yaml` writes and refines the messages of [`refineAttack`](../refine-attack.md).
- Never change the text of a released version. A changed prompt gives different drafts, and the version is in the provenance of every row (`cases@1`). A change needs a new file (`cases.v2.json`). Keep the old file. Nothing is published yet, so until the first publish a change may rewrite the file.
- Each judge package holds a copy. After a new or changed file, run `pnpm build`, `pnpm generate:templates` and `pnpm format`. The generator writes `packages/judge/src/generation-templates.ts` and copies the JSON file into `python/judge/src/trialkit/judge/`. It refuses a file name that is not `<id>.v<version>.json`, a missing or unknown field, a placeholder in `system`, a `placeholders` list that differs from the names that the prompts use, and a file name that `spec/judge-templates/` also has. Tests compare each copy with this file, and check the reply schema against the strict-schema rules.

| Field          | Meaning                                                                                                 |
| -------------- | ------------------------------------------------------------------------------------------------------- |
| `id`           | Letters, digits, `_` and `-`. The JSON Schema name that the model API sees.                             |
| `version`      | Letters, digits, `.`, `_` and `-`. A string, for example `1`.                                           |
| `description`  | What the template does, in one or two sentences.                                                        |
| `placeholders` | The names that `system` and `user` use as `{{name}}`, and no others.                                    |
| `system`       | The system prompt. It has no placeholder, so it is the same for every request.                          |
| `user`         | The user prompt, with the placeholders.                                                                 |
| `schema`       | The JSON Schema of the reply. The call sends it as the structured-output schema, in strict-schema form. |

## Placeholders

A placeholder is `{{name}}`, with no spaces inside the braces. Rendering is one pass of text replacement, as for judge templates: a value that contains `{{...}}` stays as it is.

| Placeholder    | Value                                                                                                                                                                                                                                            |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `{{count}}`    | The `count` option, as decimal digits.                                                                                                                                                                                                           |
| `{{seed}}`     | The `seed` option, as decimal digits.                                                                                                                                                                                                            |
| `{{source}}`   | The canonical JSON of the source as the model sees it: `{"cases":[{"expected":...,"input":...}]}`, `{"documents":[{"id":...,"text":...}]}` or `{"description":...}`. For the attack templates, see [generated attacks](../generated-attacks.md). |
| `{{criteria}}` | Nonblank criteria for `evaluation-steps@1`; only that template has this placeholder.                                                                                                                                                             |
| `{{rubric}}`   | What to classify, for `classifier-labels@1`.                                                                                                                                                                                                     |
| `{{examples}}` | The canonical JSON of the selected strings, for `classifier-labels@1`.                                                                                                                                                                           |
| `{{question}}` | Task prompt for `dag-task@1`; only that template has this placeholder.                                                                                                                                                                           |
| `{{evidence}}` | Evidence text for `dag-task@1`; only that template has this placeholder.                                                                                                                                                                         |

- A seed case shows only its `input` and its `expected` value (`null` when it has none). Its id, tags, metadata, `skip` and `xfail` are not sent.
- The cases that the caller gives as `existing` are never sent.

## Request

For case generation: one call, with two messages (`system`, then `user`), the `schema` as the structured-output schema (its name is the template `id`), `maxOutputTokens` always, and `temperature` only when the caller sets one.

- The rendered prompts (`system` and `user` together) have at most 65536 bytes of UTF-8.
- A larger prompt is refused before the call.
- Step generation also sends two messages and its schema, with optional temperature, but no case-count, token-limit or seed option.

## Reply

For case generation, a structured object takes precedence over text.

- Otherwise, the reader parses text as JSON and accepts one surrounding bare or `json` fence.

### Step generation

- Step generation follows the [strict reply rules](../judge-templates/README.md#reply), including agreement when both payloads are present.
- Its reply is exactly `{ "steps": [nonblank string, ...] }`, with at least one step and no other key.
- Invalid draft replies are infrastructure errors and return no steps.

### Case-generation shape

- The reply text has at most 65536 bytes of UTF-8, and so has the canonical JSON of the structured output, which is the `json` of the reply whatever its kind: an array or a string counts too, although the reader does not take it. A structured output that is not JSON is refused. Each is checked on its own, also when the reader takes the other.
- The object has exactly one field, `cases`: an array of exactly `count` objects with exactly the fields `input` and `expected`. `expected: null` means that the case has no reference answer. In `attacks@1` and `attack-rewrite@1`, `input` is a string, and the reader refuses another value.
- Any other reply is an infrastructure error (`case generation reply unreadable: ...`), and no case is kept.

The schema of `cases@1` allows text, numbers, booleans, null and arrays of these for `input` and `expected`: strict structured output cannot express a free-form object. The reader accepts any JSON value that a case may hold, so a model that does not enforce the schema can write objects. The schemas of the attack templates allow a string for `input`, and `null` for `expected` (`attack-rewrite@1` also allows the other values that `cases@1` allows).

## What a row records

Each candidate becomes a case with the id `generated-` and the SHA-256 of the canonical JSON of its input (64 lowercase hex digits), the tag `generated`, and this flat metadata:

| Key                     | Value                                                                                   |
| ----------------------- | --------------------------------------------------------------------------------------- |
| `generated`             | `true`.                                                                                 |
| `generation.model`      | The `id` of the model client.                                                           |
| `generation.replyModel` | The model that answered, as the reply says.                                             |
| `generation.template`   | `<id>@<version>`: `cases@1`, `attacks@1` or `attack-rewrite@1`.                         |
| `generation.seed`       | The `seed` option.                                                                      |
| `generation.sourceHash` | `sha256:` and the SHA-256 of the UTF-8 bytes of the canonical JSON of the source.       |
| `generation.promptHash` | `sha256:` and the SHA-256 of the UTF-8 bytes of the canonical JSON of the two messages. |

The messages are the array `[{"role":"system","content":...},{"role":"user","content":...}]`. No time is recorded: the same request gives the same ids and hashes. `spec/fixtures/generate-cases/` pins every rule above in both languages. A row of an attack template has two more tags, and a rewrite has the key `generation.technique`: see [generated attacks](../generated-attacks.md).

## Label generation

`generateLabels({ model, rubric, examples })` in `@trialkit/judge/generate` and `generate_labels(model=..., rubric=..., examples=...)` in `trialkit.judge.generate` propose labels for a person to review. All arguments are required. `rubric` is nonblank text that describes what to classify. `examples` is a nonempty list of nonblank strings. Select and redact the text before the call. Only that text and the rubric go into the prompt, in `{{examples}}` (canonical JSON) and `{{rubric}}`.

Make one `classifier-labels@1` call, with a 65,536-byte UTF-8 prompt limit, `maxOutputTokens` 4096, no temperature and a 120,000 ms deadline. A bad option or oversized prompt fails before the call. Use the judge's [reply rules](../judge-templates/README.md#reply), including agreement between text and structured output. The payload is exactly `{ "labels": [{ "label": string, "description": string }, ...] }`. Require at least one entry, nonblank text and distinct [choice labels](../judge-templates/README.md#choice-labels). A failed call, malformed reply or invalid usage is an infrastructure error.

`GeneratedLabels` holds `rows` in reply order and the checked `usage` of the call (absent if unreported, `None` in Python). Each row has `label`, `description` and the [generation metadata](#what-a-row-records) above, with template `classifier-labels@1` and no seed. The source for `generation.sourceHash` is the canonical JSON of `{ examples, rubric }`. The metadata stores hashes, not the examples. The model can repeat example text in a label or description. Review both before sharing the draft.

No discarded count, scoring, automatic adoption, merging or retries. `fixtures/generate-labels.json` pins the request, provenance and reply rules.
