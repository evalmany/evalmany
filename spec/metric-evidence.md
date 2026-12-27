# Metric evidence

`fixtures/metric-evidence.json` pins how `metricJudge` (TypeScript) and `metric_judge` (Python) read the evidence of a [metric template](judge-templates/README.md#metric-templates).

## Fixture layout

- `caseId` is the id of the case in each row.
- `spans` are the spans that the trial recorded, for the rows of a metric that declares `spans`.
- `{fn}` in a message stands for `metricJudge` or `metric_judge`.
- Values use the tags of [Values in fixtures](values.md#values-in-fixtures).

- `fields`: one block for each evidence field that a caller supplies (all but `spans`), with `field`, `metric` (`<id>@<version>`), a valid `evidence` object of that metric, and rows. A row puts its `value` in the field of `evidence`, or removes the field when it has `absent: true`. A `valid` row has the `text` that replaces `{{<field>}}`. An `invalid` row has the whole `error`: a misuse error before the model call, so the trial ends in `error`. The trial of each row of these blocks recorded the top-level `spans`. The `tools` block also pins the depth limit of the `inputSchema` of a tool (the rule is in [Metric templates](judge-templates/README.md#metric-templates)).
  - The `conversation` and `target` blocks use `knowledge-retention@1`. A `valid` row of the `target` block also has `conversation`: the text that replaces `{{conversation}}`, which ends at the target turn. `target` is optional, so its `absent` and `null` rows are valid and have the text `null`. The `conversation` block pins the refusals of a conversation and the depth of the call arguments in it: 495 nested objects are valid, and 496 are not.
- `metrics`: whole prompts. Each row has `metric`, `evidence` (the task output when the judge has no evidence picker; a key that the metric does not declare is not sent), for a metric that declares `spans` the `spans` that its trial recorded, `rubric` (`null` when not given), the rendered `system` and `user`, `promptHash`, and the `settings` that the score records, with `settingsHash`. `settings.evidence` is `fields@1`, the name of these rules.
  - One row has a `target` for a metric that does not declare one: the key is neither read nor checked.
- `misuse`: evidence that is not an object; two bad fields, of which the first in the order of the `evidence` of the metric wins; a case without `expected` for a metric that needs a reference; and recorded spans that are missing or empty for a metric that declares `spans`. A row with `picker: true` has an evidence picker: a case without `expected` is misuse, and the picker is not called. The case has the `expected` of the row, or none. A row has the `spans` that its trial recorded; without the key, the trial recorded none.
- `mcp`: `fixtures/mcp.json` pins its SDK-free structure, limits, projection and turn selection. The field is canonical JSON, validated before selection. With a conversation it must follow `conversation` (and its `target` when present). A bad value uses place `evidence.mcp` and rule `valid MCP evidence: <reason>`; [MCP evidence](mcp.md) defines each reason. The `mcp` block of `fields` also pins empty and invalid values.
- `rubric`: what creating a metric judge refuses: no rubric for a metric that requires one, and a blank rubric.
- `prompt`: the `prompt` option ([Prompt override](#prompt-override)), in four lists:
  - `valid`: an override that the judge accepts. A row has the `metric`, the `rubric` (`null` when not given), the `prompt`, the `evidence` (and, for a metric that declares `spans`, the `spans` that the trial recorded), the rendered `system` and `user`, the `promptHash` of that `system`, the `promptSource` that the score records (`override`), and the `settings`, which include `userTemplateHash`, with their `settingsHash`. Rows with one `system` text and another `user` text have the same `promptHash` and another `settingsHash`.
  - `notGiven`: `prompt` is `null` (`None` in Python), which is no override. A row has the `evidence`, the `promptHash` of the built-in prompt and the `promptSource` `built-in`.
  - `invalid`: an option that creating the judge refuses, with the whole `error`. A row may also have a `rubric`.
  - `misuse`: an override whose evidence is misuse (the whole `error`), so that the rules of the evidence are the ones of the template.

## Plain data

Pass plain JSON data for `conversation`, `target`, MCP evidence (including server menus and overrides), and span inputs to judges, calibration and projection helpers. The judge checks these values before it uses them and names the path of invalid data in a misuse error.

Direct scorer calls use spans from the trial context when no separate span list is supplied. In TypeScript, an explicit `spans` argument takes precedence, even if it is empty.

- In TypeScript, objects have a realm's `Object.prototype` or a `null` prototype and only own enumerable string-keyed data properties. Arrays have a realm's `Array.prototype` or a `null` prototype, own enumerable data elements at every index and no other own property except `length`. The reader checks descriptors, without invoking getters, array iterators or `toJSON`. A `toJSON` property is not allowed.
- In Python, use `dict`, `list` or `tuple` containers with JSON scalar values and string keys. The reader uses the base types to read the stored data; it ignores subclass method overrides. Tuples are copied as lists. Other mappings or sequences are not JSON containers. A dictionary change that interrupts the read is misuse and names the path.
- Span inputs follow the [recorded span rule](agent-spans.md): `null` optional `parentSpanId`, `start` and `end` (also `undefined` in TypeScript) are absent from the recorded span and do not count toward its size. When the same object is used as ordinary JSON evidence, a `null` field remains `null` and an `undefined` field is misuse. The reader does not change the supplied data or another consumer's copy.

In TypeScript, an undefined `target` is absent. An optional evidence field that is inherited, such as `spans` on a labeled case, is misuse rather than absent.

The metric reads only its declared fields. For a metric that declares `conversation` or `mcp`, give it a plain object or dict of those fields. Exceptions thrown by the picker itself follow the [error classification rules](errors.md).

## Misuse messages

A misuse message names the function, the metric, the place, the case and the value:

```text
{fn}: <id>@<version>: <place> must be <rule> for case <case id>, got <value>
```

`<value>` is the `describeValue` (`describe_value`) text. For a missing key, both languages use `; the value is missing` instead of `, got <value>`. An index counts from 0.

| `<place>`                                                                                            | `<rule>`                                                                                         |
| ---------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `evidence.request`, `evidence.reference`, `evidence.planSpanId`, `evidence.successCriteria[<index>]` | `a nonblank string`                                                                              |
| `evidence.answer`, `evidence.plan`                                                                   | `a string`                                                                                       |
| `evidence.sources[<index>]`, `evidence.tools[<index>].description`                                   | `a string`; for a string that has a lone surrogate, `a string without a lone surrogate`          |
| `evidence.tools[<index>].name`                                                                       | `a nonblank string`; for a string that has a lone surrogate, `a string without a lone surrogate` |
| `evidence.sources`                                                                                   | `an array of strings`                                                                            |
| `evidence.successCriteria`                                                                           | `a nonempty array of strings`                                                                    |
| `evidence.tools`                                                                                     | `an array of { name, description, inputSchema }`                                                 |
| `the evidence`, `evidence.tools[<index>]`                                                            | `an object`                                                                                      |
| `evidence.tools[<index>].inputSchema`                                                                | `a JSON object`, or one of the narrower rules below                                              |

Other places and rules:

- A tool `inputSchema` gets `a JSON object` when it is not a plain object, or when canonical JSON refuses it for a cause that has no rule of its own, such as a cycle or a value that is not JSON. Three causes have their own rule: a number that is not finite (`a JSON object with finite numbers`), a lone surrogate (`a JSON object without a lone surrogate`) and too many levels (`a JSON object of at most 499 levels`, counted with the tool as the first level).
- A conversation gives `a valid conversation: <reason>`, where `<reason>` is the reason of the [conversation reader](conversation.md#conversation-evidence). Its `<value>` is the conversation snapshot or the scalar given in its place. If no safe value is available, the message ends after the case ID.
- A `target` gives `the ID of an assistant turn of evidence.conversation`: one message for a string that is no turn ID, the ID of a user or a tool turn, an empty string, and a value that is not a string. The message shows a scalar as given, but names an array, object or function without reading its contents. A `target` that is absent, `undefined` or `null` is not given; that is not misuse.
- MCP evidence gives `valid MCP evidence: <reason>` (see [MCP evidence](mcp.md#shape-and-validation)). If no safe value is available, the message ends after the case ID.
- A case without `expected` gives `{fn}: <id>@<version>: evidence.reference needs an expected value for case <case id>` and the same missing-value suffix. `expected: null` and no `expected` are the same, as for every optional field.
- A metric that declares `spans` and gets none gives `{fn}: <id>@<version>: recorded spans are required`, with no case and no value. It is the message of the transcript of the trajectory judges.
- A metric that requires a rubric gives `{fn}: <id>@<version> requires a rubric` without one. A blank rubric gives `{fn}: rubric must be a non-empty string, got <value>`, as for the other judges.

## Decision state

Both model ports use the same picker and check fields in template order.

- The text model receives the rendered fragments; the decision model receives numbered sources, projected tools, the numbered conversation, the selected MCP evidence, a recorded span transcript, and a target string or null, as JSON values.
- `successCriteria` remains numbered text.
- A required reference picker does not run when `expected` is missing or null.

A tool is checked with its own JSON frame (499 schema levels); the decision state's surrounding object and tools array also count toward its 500-level limit.

- The complete state is normalized and detached before calling the decision client.
- It cannot contain lone surrogates, even in free text that could appear as-is in a text prompt.
- Conversation and MCP data are checked in full before target selection.
- The shared [decision cases](fixtures/decisions/metric-cases.json) pin the projected state, including redacted keys, and score identity.

## Prompt override

`prompt` is `{ system, user }` in TypeScript and a mapping with the keys `system` and `user` in Python.

- It replaces the `system` and `user` text of the template of the metric.
- Everything else is the library's: the evidence fields, their checks and their rendering, the reply schema and the strict reading of the reply, the outcomes `error` and `fail`, the rubric (a metric that requires one still requires it), the labels and their scores.
- `null` (`None`) means no `prompt`.
- Rendering is the one pass of the [template contract](judge-templates/README.md#placeholders): a value that contains `{{...}}` stays as it is.

Creating the judge checks `prompt` after the rubric and before the pass rule. A bad `prompt` is a `TypeError`. These checks run in this order, and the message names the first problem:

1. `prompt` must be an object (in Python a mapping).
2. `prompt` must have no other key than `system` and `user`. When several keys are unknown, the message names the first in the order of UTF-16 code units.
3. `system`, then `user`, must be a string that is not blank. Blank means ECMAScript whitespace only, as for a rubric (U+FEFF is whitespace, U+0085 is not). A missing key shows as `undefined`.
4. The placeholders, for `system` and then `user`, by the rule that `loadTemplate` applies to a metric template: a placeholder that the part does not know, and then a known one that it lacks. `system` knows `{{rubric}}`, and `{{choices}}` for a label metric. `user` knows the `evidence` fields of the template, and has each one. A placeholder is `{{name}}` with no space inside the braces. A part may use a placeholder more than once, and in any order.

```text
{fn}: <id>@<version>: prompt must be an object with system and user, got <value>
{fn}: <id>@<version>: prompt must have only the keys system and user, got the key <key>
{fn}: <id>@<version>: prompt.<part> must be a nonblank string, got <value>
{fn}: <id>@<version>: prompt.<part> has the unknown placeholder {{<name>}}; this metric knows <names> in <part>
{fn}: <id>@<version>: prompt.<part> has no {{<name>}} placeholder
```

`<id>@<version>` is the template of the metric, `<part>` is `system` or `user`, and each `<value>` and `<key>` is the `describeValue` text. `<names>` are the placeholders that the part knows, in the order of the template, as `{{rubric}}, {{choices}}`. The missing placeholder is the first of these that the part lacks.

What a text metric score with a prompt override records:

- `data.judge.template` remains the metric (for example `faithfulness@1`). The override does not change the text scorer's version (for example `faithfulness@1:reply`).
- `data.judge.promptHash` hashes the rendered `system` prompt sent by the text metric. [Judge identity](judge-templates/README.md#what-a-judge-records) defines what other judge families hash.
- `data.judge.promptSource` is `override` for this score and `built-in` without an override. A record without the field is read as `built-in` by `calibrate`, `evalmany report` and `evalmany compare`.
- `data.judge.userTemplateHash`: only an override records it, as one of the settings: `sha256:` and the lowercase hex SHA-256 of the UTF-8 bytes of the `user` text of the override, as given, with its placeholders. `promptHash` covers the `system` prompt only, and a built-in template fixes its `user` text, so this hash tells apart two overrides that differ in `user` alone. They have the same `promptHash` and another `settingsHash`, so `evalmany compare` reports a change and `calibrate` refuses the mix. A built-in judge records no `userTemplateHash`, so its settings and every hash of a history from before the field stay the same.
- `settingsHash` does not cover `promptSource`. An override that has the text of the template has the same `promptHash` as the built-in judge, and another `promptSource` and `settingsHash`.
