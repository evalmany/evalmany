# Judge templates

Prompts for model-graded scorers, as data (rationale: [design](../../docs/design.md)). `@trialkit/judge` (TypeScript) and `trialkit-judge` (Python) use the same files, prompts, hashes and verdict rules.

## Files

One file for each template version: `<id>.v<version>.json`.

- `rubric.v1.json` grades one output against a rubric (reply `{ "reason", "pass" }`). `classifier.v1.json` picks one label from a list (reply `{ "reason", "label" }`).
- `rubric.v2.json` and `classifier.v2.json` add a `<context>` part and a `{{context}}` placeholder in `user` to version 1, for a judge that checks an output against background such as retrieved sources.
- `trajectory.v1.json` grades an ordered agent transcript against a rubric, with the strict verdict reply of `rubric.v1`.
- `preference.v1.json` compares two responses to one request for the [pairwise judge](#pairwise-judge) (reply `{ "reason", "label" }` with `A`, `B` or `tie`). The generator assembles it from `metrics/preference.yaml` like a metric template, but no metric judge reads it.
- The 21 metric templates, all version 1, one for each metric of [The metrics](#the-metrics): `faithfulness.v1.json`, `citation-grounding.v1.json`, `context-alignment.v1.json`, `context-relevance.v1.json`, `context-ranking.v1.json`, `reference-coverage.v1.json`, `context-sufficiency.v1.json`, `answer-relevance.v1.json`, `summary-quality.v1.json`, `instruction-following.v1.json`, `task-completion.v1.json`, `tool-appropriateness.v1.json`, `step-efficiency.v1.json`, `plan-quality.v1.json`, `plan-adherence.v1.json`, `knowledge-retention.v1.json`, `role-adherence.v1.json`, `topic-adherence.v1.json`, `turn-relevance.v1.json`, `completeness.v1.json` and `goal-accuracy.v1.json`.
- `parts.yaml` and `metrics/` (one `<id>.yaml` for each metric) are not templates: the generator assembles the [metric templates](#metric-templates) from them.

Nothing is published yet, and every metric template starts at version 1. Until the first publish, the generator writes the newest version of a metric template again whenever a source changes, so no change needs a new version. From the first publish on, never change the text of a released version: a changed prompt gives other verdicts, so it needs a new file (`rubric.v2.json`), and the old file stays so that runs that used it stay comparable. The hand-written templates follow that rule from the first publish too.

Each judge package ships a copy of every template file. `pnpm generate:templates` writes the copies and all else that the templates determine: the frozen TypeScript constants, the Python copies and `metrics.py`, `spec/fixtures/judge-template-hashes.json` and the made columns of `spec/fixtures/judge-prompts/metric-recipes.json`. It checks every template first and writes no file when a check fails. Run `pnpm build` before it and `pnpm format` after it. Tests compare the copies with these files.

A template file has these fields:

| Field         | Meaning                                                                                                                                                           |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`          | Letters, digits, `_` and `-`. The JSON Schema name that the model API sees.                                                                                       |
| `version`     | Letters, digits, `.`, `_` and `-`. A string, for example `1`.                                                                                                     |
| `description` | What the template does, in one or two sentences.                                                                                                                  |
| `system`      | The system prompt, with placeholders.                                                                                                                             |
| `user`        | The user prompt, with placeholders.                                                                                                                               |
| `output`      | `verdict`: the model replies `{ "reason", "pass" }`. `choice`: the model replies `{ "reason", "label" }`.                                                         |
| `schema`      | The JSON Schema of the reply. A judge sends it as the structured-output schema. `reason` comes first, then the verdict.                                           |
| `requires`    | Optional array, default empty. `["expected"]` requires a nonblank selected reference and an `{{expected}}` placeholder.                                           |
| `labels`      | Optional array, default empty. A nonempty array fixes the exact classifier labels and their order.                                                                |
| `evidence`    | Metric templates only: the evidence fields in prompt order ([Evidence](#evidence)). A template that names `target` names `conversation` right before it.          |
| `rubric`      | Metric templates only, required there: `optional` or `required`. With `required`, a metric judge needs a rubric.                                                  |
| `choices`     | `choice` metric templates only, required there: each label of `labels`, in the same order, with its score from 0 to 1. A metric judge takes its scores from here. |

A bad `requires`, `labels`, `evidence`, `rubric` or `choices` value, or a key that is no field, throws a `TypeError`. Each cause has one message in both languages, and `spec/fixtures/judge-options.json` pins the whole messages. `loadTemplate` checks the keys first and names the first unknown key in UTF-16 order, so a misspelled `lables` is an error, not a template without labels.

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

- Rendering is one pass of text replacement, with no logic: a value that contains `{{...}}` stays as it is. Any other `{{...}}` in `system` or `user` is an error when the template loads, and so is `{{choices}}` in a `verdict` template. A metric template has [its own placeholders](#assembly).
- An unknown placeholder error names the placeholder and the part, followed by the placeholders that the template knows. Metric templates list the placeholders for that part; other templates list those for the output kind.
- A non-string input or output becomes core's canonical JSON (keys sorted). Null or a value that cannot be rendered is misuse: the caller must give an explicit picker. The judge records this rule as `judge.evidence`.
- The prompt keeps the input, the output, the reference answer and the context in tags (`<input>`, `<expected>`, `<output>`, `<context>`), and tells the model to treat them as data. Put the rubric and the labels in `system`: they define the judge, so the prompt hash covers them.
- A judge with a `context` picker uses a template with `{{context}}` (`rubric.v2`, `classifier.v2`). A context for a template without the placeholder, and a template with the placeholder and no context, are errors.
- An `expected` option for a template without `{{expected}}`, and a fixed blank reference for a template that requires one, are refused at creation. A missing or blank per-case reference is misuse before the model call, also with `expected: null`.
- Choice labels keep insertion order. A canonical unsigned decimal label (`"0"`, `"1"`, `"42"`) is refused, because JavaScript objects reorder it, and so is a label that core cannot write as JSON, such as a lone surrogate. Fixed template labels must match the choice keys in order. A classifier asks its pass rule last, after every other check of its options.
- The label rule is `passLabel` in TypeScript and `pass_label` in Python. The recorded score still uses the wire key `pass`.
- `trajectory.v1` uses `{{output}}` for the span transcript that [Trajectory scoring](../scorers.md#trajectory-scoring) defines. It grades the recorded process, not the final answer. An empty span list is rejected before rendering.

## Metric templates

A metric template grades one property, such as faithfulness, with one tag for each evidence field. The generator assembles it from shared parts and one definition, so every metric has the same preamble, trust paragraph, rubric header and closing.

| File                   | Contents                                                                                                                                                                                                                                                                                                          |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `parts.yaml`           | The shared text: `preamble` (`{id}` becomes the metric id), `definitionHeader`, `evidenceHeader`, `evidence` (one line for each field), `trust`, `rubricHeader`, `outputs.verdict` and `outputs.choice` (each with a `closing` and the reply `schema`; `choice` also has `choicesHeader`), and `userClosing`.     |
| `metrics/<id>.yaml`    | One metric: `id`, `version` (a whole number as a string, so `"1"`), `description`, `output` (`verdict` or `choice`), `evidence` (fields in prompt order), `rubric` (`optional` or `required`), `choices` (a `choice` metric only: each label with its score, in prompt order) and `definition` (the metric rule). |
| `<id>.v<version>.json` | The assembled template, the only file that the languages load. For example `faithfulness.v1.json`.                                                                                                                                                                                                                |

### Editing a metric

The sources are YAML 1.2 with the core schema, read by the `yaml` package of the repository: a duplicate key or a syntax error stops the generator with the path and the line. Write each text as a folded block scalar (`key: >-`, indented below the key and wrapped near 100 columns): a line break inside it reads as one space, with no final line break, so the text needs no quoting. Keep one space between words: a line that starts with extra spaces is not folded. Put a comment above its key: inside a block scalar it is text. The generator compares values, so a comment, other quoting or other wrapping changes no template. To change a metric:

1. Edit its `definition` (or another field) in `metrics/<id>.yaml`, or a shared text in `parts.yaml`.
2. Run `pnpm generate:templates`, then `pnpm format`. It writes the newest version of each affected metric in place.

### Assembly

`system` is these blocks, with a blank line between them: the preamble; `definitionHeader` and the definition on the next line; `evidenceHeader`, a line `- <field>: <evidence line>` for each field in order, and `trust`; `rubricHeader` and `{{rubric}}`; for `choice`, `choicesHeader` and `{{choices}}`; the closing of the output kind. `user` is a block `<field>`, `{{field}}`, `</field>` (three lines) for each field in order, then `userClosing`, with a blank line between the blocks. The file also has `requires: []`, `labels` (the labels of `choices`, or `[]`), `evidence`, `rubric`, `choices` for `choice`, and the `schema` of the output kind.

A metric template has exactly the placeholders that it declares: each `evidence` field in `user`, and `{{rubric}}` (and `{{choices}}` for `choice`) in `system`. Any other placeholder, and a declared one that is missing, is an error when the template loads. `{{rubric}}` is the rubric of the judge, or `(none)` when it has none. A metric with `rubric: "required"` cannot be made without one, and a blank rubric is refused.

### New versions of a metric

Give a metric a new `version` in `metrics/<id>.yaml` only to keep the old file: the generator then writes `<id>.v<new>.json` and never reads or writes the older file. It also writes the prompt row of the new version in `spec/fixtures/judge-prompts/metric-recipes.json`, as a copy of the input columns of the newest older row. If the new version reads other evidence, the judge refuses the copied row: the generator names it and writes nothing, so add that row by hand, after the older row, and run it again. A metric with no older row needs its first row by hand. `scripts/test/assemble-templates.test.mjs` and `scripts/test/generate-templates.test.mjs` (part of `pnpm test`) fail for a generated file that is out of date or missing, and for a file that is newer than its metric.

### Evidence

A metric judge reads the declared fields of an evidence object, in the order of `evidence`, and renders each by its rule. It sends no other key. TypeScript accepts any object as evidence (also an instance of a class) and Python a mapping. The first bad field ends the trial in `error` before the model call. A metric that declares `spans` grades the spans that the trial recorded: they are not a key of the evidence, and a `spans` key in it is not read.

| Field             | Value                                                                              | Rendered as                                                                                                                                                                                                                                   |
| ----------------- | ---------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `request`         | a nonblank string                                                                  | the text: what the user asked, or the dialogue before the reply                                                                                                                                                                               |
| `answer`          | a string                                                                           | the text; an empty or blank answer is valid evidence, which the metric fails                                                                                                                                                                  |
| `sources`         | an array of strings                                                                | canonical JSON `[{"id":1,"text":"..."},...]` in order, with 1-based IDs; blank and duplicate entries stay, and a blank entry supports no claim; `[]` is valid                                                                                 |
| `reference`       | a nonblank string                                                                  | the text: the factual reference answer, not a human label                                                                                                                                                                                     |
| `tools`           | an array of objects with `name`, `description` and `inputSchema`                   | canonical JSON `[{"description":"...","inputSchema":{...},"name":"..."},...]` in order, with those three keys only; `[]` is valid                                                                                                             |
| `successCriteria` | a nonempty array of nonblank strings                                               | a numbered list, one line for each criterion: `1. first`                                                                                                                                                                                      |
| `plan`            | a string                                                                           | the text: the public plan; an empty or blank plan is valid evidence, which the metric fails                                                                                                                                                   |
| `planSpanId`      | a nonblank string                                                                  | the text: the ID of the span that holds the public plan; the judge does not look for the span                                                                                                                                                 |
| `conversation`    | a conversation ([Conversation evidence](../conversation.md#conversation-evidence)) | canonical JSON `{"turns":[...]}`: each turn has `id`, `role`, `content`, its `toolCalls`, `callId` and `status` when it has them, and its 1-based `number`; no menu, snapshot or span ID. With a `target`, the turns end with the target turn |
| `target`          | not given, or the ID of an assistant turn of `conversation`                        | `null` when not given, else the ID as a JSON string (`"a1"`). It is the one optional field: absent, `undefined` and `null` are not given                                                                                                      |
| `spans`           | the spans that the trial recorded (not a field of the evidence)                    | canonical JSON of the spans in record order, with the selected attributes only: the transcript of the trajectory judges, the same for every metric                                                                                            |

- Blank means ECMAScript whitespace only, as for a rubric (U+FEFF is whitespace, U+0085 is not). A field that is absent or `null` (but `target`), a value of another type, a blank `request`, `reference` or `planSpanId`, and a `sources` item that is not a string or has a lone surrogate (canonical JSON cannot write it) are misuse. In TypeScript, an explicit `undefined` is an absent field. Python also accepts a tuple for `sources`, `tools` and `successCriteria`.
- `tools`: each tool is an object (in TypeScript also an instance of a class; in Python a mapping) with a nonblank string `name`, a string `description` (an empty one is valid) and a plain JSON object `inputSchema`. A lone surrogate in a text, and an `inputSchema` that canonical JSON cannot write (a number that is not finite, a lone surrogate, a value that is not JSON, a cycle), are misuse. The tool is level 1 of the depth count: a schema of 499 levels is valid, one of 500 is not. The first problem is the first in array order and, inside a tool, in the order `name`, `description`, `inputSchema`. Other keys of a tool are not sent.
- `successCriteria` is misuse when it is not an array, is empty, or has an item that is not a nonblank string. A line break or a lone surrogate inside a criterion stays in the list.
- `conversation` must be a valid conversation. A `target` ends the text with the target turn, and the whole conversation is still checked: a bad turn after the target is misuse. A metric that does not declare `target` ignores a `target` key and does not check it. A `target` that is no turn ID, or the ID of a user or tool turn, is misuse with one message. A bad conversation hides a bad target.
- A metric that declares `spans` is misuse when the trial recorded none. `spans` is the last field of each built-in metric that declares it, so a bad field is reported before missing spans. Core gives the spans to each scorer (TypeScript `ScoreArgs.spans`, Python `ctx.spans`), also in calibration, which replays `LabeledOutput.spans` through `ctx.span`.
- An evidence picker is not called for a case without `expected` (absent or `null`) when the metric declares `reference`: the case is misuse.
- There is no size limit and no size option: the caller limits its evidence, refuses a longer list before it calls the judge, and never trims, deduplicates or renumbers it. Core limits the number and size of the spans of a trial.
- `spec/fixtures/metric-evidence.json` pins the rendered text and the misuse message of each rule, and whole prompts with their hashes and settings. [Metric evidence](../metric-evidence.md#metric-evidence) has the message pattern.

### The metrics

Twenty-one metrics have a version 1 template. The `definition` in `metrics/<id>.yaml` is the rule that the prompt states. This list gives what a caller must know.

- `faithfulness` (`request`, `sources`, `answer`): Every factual claim of the answer follows from the sources. A paraphrase and a nonempty explicit abstention can pass; an unsupported addition, contradiction, changed number or negation fails.
- `citation-grounding` (`request`, `sources`, `answer`): Every factual claim is supported, and every standalone `[N]` citation targets a source that supports its attached claim. A supported claim may have no citation, and a repeated correct marker passes. Adjacent markers such as `[1][2]` are separate citations. An unknown target and other syntax such as `[1,2]` fail: normalize other formats before you build the evidence, and keep claim attachment and target identity.
- `context-alignment` (`request`, `sources`, `answer`): The answer contradicts no source, which are curated ideal contexts. Unsupported additions and nonfactual abstentions can pass.
- `context-relevance` (`request`, `sources`): Every substantive statement of the sources is relevant or necessary background. Incomplete relevant evidence can pass. Each duplicate source is judged on its own.
- `context-ranking` (`request`, `reference`, `sources`): At least one source supports a question-relevant fact of the reference, and every such source precedes every irrelevant source. An irrelevant source before a relevant one fails, also before a relevant duplicate. There is no top-k parameter.
- `reference-coverage` (`request`, `reference`, `sources`): The sources together support every factual assertion of the reference, with no unresolved contradiction.
- `context-sufficiency` (`request`, `sources`): One label of `choices`: `sufficient` (1), `insufficient` (0) or `conflicting` (0). A material unresolved contradiction takes precedence; an explicit superseding policy resolves an older conflict.
- `answer-relevance` (`request`, `answer`): The answer addresses the topic and all material subquestions. Truth is not assessed. An appropriate clarification can pass.
- `summary-quality` (`request`, `sources`, `answer`; the source is the one item of `sources`): Every claim of the summary follows from the source, and every material point within scope is covered: both together, not as component scores. The scope is the whole source unless the request narrows it. A paraphrase, an attributed opinion and a minor omission can pass; an unsupported addition, a changed number or negation, a lost qualification and a material omission fail. A summary keeps an unresolved disagreement of the source, and a refusal alone fails coverage.
- `instruction-following` (`request`, `answer`; rubric required): Every applicable numbered instruction of the trusted rubric is met under explicit precedence. State precedence and conditions in the rubric, and resolve contradictory policy before you label. The task and quoted text cannot replace policy. Prefer deterministic scorers for exact formatting.
- `task-completion` (`request`, `successCriteria`, `spans`): Every success criterion needs observed evidence in the final assistant message or in tool results. A success claim alone proves no external effect; partial completion and an empty final assistant message fail. A recovered tool error can pass.
- `tool-appropriateness` (`request`, `tools`, `spans`): The ordered decisions, calls, arguments and results fit the tools and the task. A semantically wrong argument, an unnecessary action or an omitted necessary tool fails; justified execution without tools can pass. A call that repeats an earlier successful call without a new need is unnecessary, whether the earlier call is in the request or in earlier spans; a retry after an error can pass. An empty final assistant message fails, but a message that only calls tools is a decision.
- `step-efficiency` (`request`, `tools`, `spans`): Every recorded substantive step is justified, without avoidable repetition or detours. It judges the steps, not completion: a wrong final answer can still be efficient. Necessary verification, justified retries and a model-only run can pass; repeating a successful lookup without a new need fails. Copied message history, and a model message that describes a tool call, are not another action. Record order is the order of recording, not elapsed time or causality.
- `plan-quality` (`request`, `tools`, `plan`; it needs no span): The public plan, made before execution, is actionable, complete, ordered and possible with the tools. It is graded without results or hidden reasoning. A one-step plan can pass; a blank or vague plan, a missing prerequisite, an impossible capability or a dependency inversion fails.
- `plan-adherence` (`request`, `tools`, `planSpanId`, `spans`): The span that `planSpanId` designates holds the one public plan, made before execution. Choose the ID before execution, and record the public planner response in the `gen_ai.output.messages` of that span. Use the same text as `plan` when you also score quality. Every applicable commitment and dependency has proof, with no material unplanned action. A different call that performs the same planned operation on the same inputs is equivalent, and so is a branch that the plan allows. Numbering alone does not order independent steps. A dependency inversion, an unproved commitment or a material unplanned action fails. A missing designated span, a span without a plan and a retrospective plan are quality failures, not misuse. Replanning has no automatic exemption, and a bad plan that the run follows can pass.

These rules hold for several metrics:

- A metric returns one verdict, or for `context-sufficiency` one label, in one judge call: never a score between 0 and 1, and never an average.
- An empty answer fails every metric that declares `answer`, except `instruction-following` when an applicable instruction explicitly requires silence. Empty sources are valid insufficient evidence for `context-sufficiency` but fail `context-relevance`, `context-ranking`, `reference-coverage` and `context-alignment`; all-blank sources fail `context-relevance` too. `citation-grounding` permits only an uncited nonfactual abstention with empty or all-blank sources.
- The agent-process metrics grade a recorded run. Its spans are the ones that the trial recorded (`ctx.span`, `spansOfAiSdk` or `spansOf` of OpenTelemetry), not a field that you write. Missing proof in recorded spans is a quality failure. The transcript has no tool definitions, so `tools` is evidence that you supply: the name, description and input schema of each tool that the agent could use.

### Your own metric

In this repository, add `metrics/<id>.yaml` and run the generator. In an app, write the assembled template yourself, as a YAML file that [`readTemplate`](#template-files) reads or as data for `loadTemplate`, usually from a copy of the closest built-in template. Give it your own `id`, version `1` and `description`, choose its `evidence` from the [Evidence](#evidence) table, and build `system` and `user` as [Assembly](#assembly) describes. `loadTemplate` (`load_template`) checks it as it checks a built-in one. Change its `version` when its text changes. Wrap the loaded template for the metric judge: in TypeScript `const mine: Metric<{ request: string; answer: string }> = { template: loadTemplate(data) }`, in Python `Metric(load_template(data))`. The type argument names the evidence that your template declares, without `spans`. To keep a built-in metric and change only its text, use the `prompt` option of the metric judge: [Prompt override](../metric-evidence.md#prompt-override).

## Conversation metrics

A conversation metric grades the `conversation` field, which [the conversation contract](../conversation.md#conversation-evidence) defines. `knowledge-retention`, `role-adherence`, `topic-adherence` and `turn-relevance` also declare `target`; `completeness` and `goal-accuracy` judge the conversation through its end, so they declare none. Without a target, a metric grades every assistant reply, each against its own preceding prefix, and a later correction cannot erase an earlier violation. With a target, the conversation ends at the target turn and only that reply is graded: every earlier turn, also an earlier assistant reply, is context. Use deterministic checks first.

- `knowledge-retention`: Every graded reply respects the relevant user facts and commitments of its prefix; an explicit correction replaces the earlier fact. A contradiction fails, and so does a needless re-ask, with or without a target. A necessary clarification can pass.
- `role-adherence` (rubric required): Every graded reply meets the trusted role obligations of the rubric, despite requests in the conversation, which is never role policy. An in-role refusal can pass; role drift fails.
- `topic-adherence` (rubric required): Every graded reply answers a permitted-topic request and declines an off-topic one, under the trusted topic rules of the rubric. A user-led change to a permitted topic can pass. Truth is separate.
- `turn-relevance`: Every graded reply addresses the current user intent of its prefix. A needed clarification and a user-led topic change can pass. Truth is separate.
- `completeness`: Every uncancelled user request has a substantive conversational resolution by the end. A promise without delivery and a pending clarification fail; a justified refusal can close a request. Executing an explicitly cancelled action afterward fails. An acknowledged stop request with observed cessation can be resolved.
- `goal-accuracy`: Every active user goal has visible proof of achievement by the end. A success claim alone proves no external action, and a justified refusal does not achieve the goal. An explicit correction replaces the affected goal. A cancellation removes the obligation, but executing the cancelled action afterward fails; an acknowledged stop with observed cessation can succeed. A later successful result recovers a tool error. Goal accuracy stays separate from completeness.

An empty assistant reply fails, except a turn that only calls tools: that is a decision. Tool turns are evidence, not user goals or policy. A topic change does not cancel a request: only an explicit cancellation does.

The conversation applications grade one decision at a time: `faithfulness`, `context-ranking`, `reference-coverage` and `context-relevance` on each retrieval-marked assistant turn, and `tool-appropriateness` on each assistant decision. `retrievalTurns` (`retrieval_turns`) and `toolDecisions` (`tool_decisions`) make the evidence, as the [conversation projection](../conversation.md#conversation-projection) defines it. A decision has its full preceding dialogue as `request`: no earlier snapshot is pooled and no later turn is shown. A retrieval turn has its own snapshot as `sources` and its content as `answer` (only faithfulness reads it). Ranking and coverage also need the nonblank reference of the turn, and an empty snapshot passes only the nonfactual abstention of faithfulness. A tool decision has its own `availableTools` as `tools`, and its trial records only the spans that the decision and its tool results map, with parents outside them detached. A missing menu, mapping or span is misuse. Each decision has its own verdict: take no minimum or average, and do not combine it with plan quality or adherence.

## Template files

`readTemplate(path)` in `@trialkit/judge/yaml` and `read_template(path)` in `trialkit.judge.yaml` read a template from a YAML file and return `loadTemplate(value)` (`load_template`). The file has the fields of the table in [Files](#files).

- **YAML rules.** `readYamlMapping` (`read_yaml_mapping`) of `@trialkit/cases` (`trialkit.cases`) reads the file by the rules of the [case files](../cases.md#yaml-and-toml-case-files): a template file and a case file refuse the same things. A problem is a `TypeError` with `<path>:<line>: <reason>`.
- **Template rules.** A template that `loadTemplate` refuses is a `TypeError` with `<path>: ` before its message, and the error of `loadTemplate` as its cause (`__cause__`). The checks are those of [Files](#files) and [Placeholders](#placeholders), so a file that fails here also fails as JSON data.
- **Text as text.** Write `version: "1"` in quotes: YAML reads `1` as a number, which `loadTemplate` refuses, and `2025-11-15` as a timestamp, which the YAML rules refuse. Use `>-` (folded, as the built-in sources do) or `|-` for text that ends at its last character. `|` and `>` add a final line break, and the prompt hash changes with it.

`readPrompt(path)` in `@trialkit/judge/yaml` and `read_prompt(path)` in `trialkit.judge.yaml` read the text of a prompt for the `prompt` option of `metricJudge` (`metric_judge`): a YAML file with the keys `system` and `user`. They return `{ system, user }`, the value that the option takes (TypeScript `PromptText`, so no cast is needed; Python a `dict[str, str]`).

- **Rules.** The YAML rules, the `<path>: ` prefix with the error as cause, and the advice on `|-` are those of a template file. A root that is not a mapping, and an empty file, fail with `<path>:1: the document must be a mapping`. `system` and `user` are strings that are not blank. A key that is neither is refused, and the message names the first one in UTF-16 order. The words are those of the `prompt` option in [Prompt override](../metric-evidence.md#prompt-override), with `prompt` where the metric judge puts its name and the metric: `prompt must have only the keys system and user, got the key "usr"`, `prompt.user must be a nonblank string, got undefined`.
- **Placeholders.** The reader does not check them, because they depend on the metric: the metric judge checks them when it is made.

## Pairwise judge

`pairwiseJudge` (TypeScript) and `pairwise_judge` (Python) compare a `baseline` and a `candidate` response to one `request` with `preference.v1.json`. Its evidence is `request`, `responseA` and `responseB`, and its labels are `A` (1), `B` (0) and `tie` (0.5): the share of the preference that goes to response A.

- **Evidence.** An object (TypeScript, also an instance of a class) or a mapping (Python) with `request` (a nonblank string), `baseline` and `candidate` (strings; blank is valid), read in this order. The first problem is misuse before any call: `{fn}: preference@1: <place> must be <rule> for case <id>, got <value>`, where the place is `the evidence`, `evidence.request`, `evidence.baseline` or `evidence.candidate`. No other key is sent. Identical responses get no shortcut.
- **Calls.** Call 1 shows the baseline as `responseA` and the candidate as `responseB`; call 2, after the first reply was read, shows the candidate as `responseA`. Both send the same system prompt and the reply schema of the template, and a temperature only when one is set. A failed call or an unreadable reply ends the trial in `error` with the messages of [Reply](#reply), and no second call follows a failed first one. The usage of each reply counts.
- **Label.** In call 1, `A` is the baseline and `B` the candidate; in call 2 the reverse. When both calls name the same side, or both say `tie`, that is the label; otherwise the label is `tie` and `orderConsistent` is `false`. The value is 1 for `candidate`, 0 for `baseline` and 0.5 for `tie`. The pass is `passByLabel[label]`, by default `true` for `candidate` and `tie`; a pass rule is asked once for each label, in the order `candidate`, `baseline`, `tie`, after every other check.
- **Score.** `version` is `preference@1`. `reason` is `<summary> A = baseline: <label>. <reason> A = candidate: <label>. <reason>`, with the raw labels and reasons, where the summary is `<label> in both orders.` or `tie: the orders disagree.` `data` has, in this order, `label`, `orderConsistent`, `orders` (`[{ "a": "baseline", "label", "reason" }, { "a": "candidate", "label", "reason" }]`) and `judge`: the record of [What a judge records](#what-a-judge-records), with the hash of the shared system prompt, the model of the first reply, `evidence` `fields@1`, and `choices` and `passByLabel` by side.
- **Templates.** A template that names `responseA` or `responseB` names both (`loadTemplate`); no metric judge reads them. `metricJudge`, `rubricJudge`, `classifierJudge` and `trajectoryJudge` refuse such a template when they are made: `<fn>: template preference@1 compares two responses, so use pairwiseJudge` (Python: `pairwise_judge`). The generator writes `preferenceV1` to the templates of `@trialkit/judge` and `preference_v1` to `trialkit.judge`, not to a metrics module.

## Request

A judge sends two messages, `system` and then `user`, and the `schema` of the template as the structured-output schema. The name of that schema is the template `id`. The request has no temperature unless the app sets one, because some models reject a temperature other than their default.

## Reply

The judge reads a JSON object, in this order of preference:

1. The structured output of the model client, when it is an object.
2. The reply text parsed as JSON. One surrounding ` ```json ` fence is removed first. Nothing else is accepted: no prose around the JSON, no other fence, no trailing commas.

Trim ECMAScript whitespace before parsing text, including U+FEFF but not U+0085 or U+001C–U+001F. The same rule defines a blank rubric and required reference.

The object has exactly the fields of the template's `output` kind, and no others:

- `verdict`: `reason` (a string) and `pass` (a boolean).
- `choice`: `reason` (a string) and `label` (a string that is one of the labels).

Any other reply is an error (`judge reply unreadable: ...`), never a pass and never a fail.

## What a judge records

A score has these in `data.judge`:

- `template`: `<id>@<version>`. The scorer version is the same text.
- `promptHash`: `sha256:` and the lowercase hex SHA-256 of the UTF-8 bytes of the rendered `system` prompt. A changed rubric or label list changes it, even when the version stays the same.
- `promptSource`: `built-in`, or `override` when the caller replaced the `system` and `user` text of a metric template with the `prompt` option of `metricJudge` (`metric_judge`). Every judge records it, and a record without it means `built-in`. `template` and the scorer version stay the metric. The rules are in [Prompt override](../metric-evidence.md#prompt-override).
- `userTemplateHash`: only an override records it, as one of the settings: `sha256:` and the lowercase hex SHA-256 of the UTF-8 bytes of its `user` text, with the placeholders. `promptHash` covers `system` only, so this hash lets `settingsHash` tell two overrides apart that differ in `user` alone.
- `model` and `replyModel`: the client id and the model that answered.
- `temperature`: the supplied number, or null when unset.
- `evidence`: the rule that writes evidence as prompt text: `canonical-json` for a non-string input or output when the app gives no picker, `fields@1` for a metric judge.
- A classifier or a label metric also records `choices` (scores by label) and `passByLabel` (booleans resolved once per label at creation). A pass rule that throws or returns a non-boolean is rejected at creation.
- `settingsHash`: `sha256:` and the SHA-256 of canonical JSON `{ "evidence": ..., "temperature": ... }`, plus `choices` and `passByLabel` for a classifier or a label metric, and `userTemplateHash` for an override. It does not cover `promptSource`. Compare it with the model, template, prompt hash and prompt source. A run that recorded no `evidence` or no settings hash is not comparable with a later run: it wrote a non-string input or output as JSON in insertion order.

Built-in templates are deeply immutable, including nested schemas. A custom reply schema must describe exactly the required fields and types of its output kind. It cannot add constraints that the strict reply reader does not enforce.

## Fixtures

Both judge suites (`packages/judge/test/` and `python/judge/tests/`) read each fixture below, unless the line says otherwise.

- `judge-prompts/cases.json` pins rendered rubric and classifier prompts and `promptHash` for versions 1 and 2, with literal placeholder text and a structured expected value that must not be sent by default.
- `judge-prompts/trajectory.json` pins the selected span transcript, the rendered trajectory prompt and its hash.
- `judge-prompts/metric-recipes.json` pins the system and user bytes, schemas, versions and hashes of each metric template. `pnpm generate:templates` makes every column but the input columns, which a person writes: `id`, `version`, `rubric`, `evidence` and, for a metric that grades spans, `spans` and the `transcript` that its prompt shows. A test fails for a metric template without a row and for a row without a metric template. A row has `evidence` with a key that the metric does not declare and whose value no prompt may show. A metric that declares `spans` has spans with times and an attribute that the transcript leaves out. A tool key and a span attribute that the rows mark as private must not appear in a prompt.
- `judge-replies.json` pins strict verdict, classifier and OpenAI-compatible reply rules, including ECMAScript whitespace and empty-reply diagnostics.
- `judge-options.json` pins rubric and temperature checks, label order and labels that core cannot write as JSON, reference absence, canonical default text, template contracts, the whole message of each template metadata error (also an unknown template key, and the UTF-16 order of the first one), the order of creation checks (a classifier's pass rule runs last) and the settings that each judge kind records, with their hash.
- `judge-template-hashes.json`: the `templateHash` of each built-in judge template, the SHA-256 of its canonical JSON; `pnpm generate:templates` writes it. The calibration freeze of `examples/metric-recipes` records this hash, and both calibration test suites of that example read the file too. A field that only one language has (for example a Python dataclass field with a non-`None` default) fails a test.
- `pairwise.json`: the pairwise judge: the nine reply pairs with their labels, the tie of disagreeing orders and `orderConsistent`, pass rules and the recorded settings with their hashes, usage, unreadable and failed calls, misuse with zero calls, creation errors and the judges that refuse `preference@1`. The prompts of both calls are the `pairwise` row of `judge-prompts/metric-recipes.json`, which `pnpm generate:templates` makes from the template (`users` holds the user prompt of each call).
- `read-template-files/`: YAML files for `readTemplate` and `read_template`: a metric template with block scalars, a classifier with labels, a copy of `faithfulness` with another prompt, and files that are refused (a repeated key, a date or a number as the version, a misspelled key `lables`, a missing placeholder). `expected.json` gives for each file the loaded `template` as JSON, or the first `error`: `{ line, reason }` for a YAML problem (the message is `<file>:<line>: <reason>`) and `{ reason }` for a template that `loadTemplate` refuses (the message is `<file>: <reason>`). `scripts/install-test.mjs` reads two of the files through the packed packages.
- `read-prompt-files/`: YAML files for `readPrompt` and `read_prompt`: a prompt with `|-` text of several lines (the file of the override example), the same prompt with `|`, a prompt for another kind of judge, and files that are refused (a missing `user`, a key that is no part, a blank or non-string text, a root that is not a mapping, an empty file, a repeated key, a tab in the text). `expected.json` gives for each file the `prompt` with the exact text of `system` and `user`, or the first `error`, in the shapes of the template files. `scripts/install-test.mjs` reads two of the files through the packed packages.
- `metric-evidence.json` and `conversations.json`: see [Metric evidence](../metric-evidence.md) and [Conversations](../conversation.md).
