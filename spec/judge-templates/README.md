# Judge templates

Prompts for model-graded scorers, as data (design section 8). `@trialkit/judge` (TypeScript) and `trialkit-judge` (Python) use the same files, prompts, hashes and verdict rules.

## Files

- One file per template version: `<id>.v<version>.json`, for example `rubric.v1.json`.
- Never change the text of a released version. A changed prompt gives different verdicts, so it needs a new file (`rubric.v2.json`). Keep the old file: runs that used it stay comparable.
- A new file also needs a copy in both judge packages. Run `pnpm --filter @trialkit/judge generate` to write TypeScript constants and Python packaged JSON copies. Tests compare both copies with these files.
- `parts.json` and `metrics/` are not templates: the generator assembles the [metric templates](#metric-templates) from them.

| Field         | Meaning                                                                                                                                                                   |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`          | Letters, digits, `_` and `-`. The JSON Schema name that the model API sees.                                                                                               |
| `version`     | Letters, digits, `.`, `_` and `-`. A string, for example `1`.                                                                                                             |
| `description` | What the template does, in one or two sentences.                                                                                                                          |
| `system`      | The system prompt, with placeholders.                                                                                                                                     |
| `user`        | The user prompt, with placeholders.                                                                                                                                       |
| `output`      | `verdict`: the model replies `{ "reason", "pass" }`. `choice`: the model replies `{ "reason", "label" }`.                                                                 |
| `schema`      | The JSON Schema of the reply. A judge sends it as the structured-output schema. `reason` comes first, then the verdict.                                                   |
| `requires`    | Optional array, default empty. `["expected"]` requires a nonblank selected reference and an `{{expected}}` placeholder.                                                   |
| `labels`      | Optional array, default empty. A non-empty array fixes the exact classifier labels and their order.                                                                       |
| `evidence`    | Only in a metric template: its evidence fields in prompt order, from `request`, `answer`, `sources` and `reference`. It changes the placeholders that the template knows. |
| `rubric`      | Only in a metric template, and required there: `optional` or `required`. With `required`, a metric judge needs a rubric.                                                  |
| `choices`     | Only in a `choice` metric template, and required there: each label of `labels`, in the same order, with its score from 0 to 1. A metric judge takes its scores from here. |

A bad `requires`, `labels`, `evidence`, `rubric` or `choices` value throws a `TypeError`. Each cause has one message in both languages: an array that is not distinct strings, a name that `requires` or `evidence` cannot take, no evidence field, a missing placeholder, an integer-like label, a label that core cannot write as JSON, a `rubric` or `choices` outside a metric template, and choices that do not match the labels. `spec/fixtures/judge-options.json` pins the whole messages.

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
- Any other `{{...}}` in `system` or `user` is an error when the template loads. So is `{{choices}}` in a `verdict` template. A metric template has [its own placeholders](#metric-templates).
- A non-string input or output becomes core's canonical JSON (keys sorted). Null or a value that cannot be rendered is misuse; the caller must give an explicit picker. The judge records this rule as `judge.evidence`.
- The prompt keeps the case input, the output, the reference answer and the context in tags (`<input>`, `<expected>`, `<output>`, `<context>`), and tells the model to treat them as data. Put the rubric and the labels in `system`: they define the judge, so the prompt hash covers them.
- A judge that gets a `context` picker from the app uses a template with `{{context}}` (`rubric.v2`, `classifier.v2`). It is an error to give a context to a template without the placeholder, or to use a template with the placeholder and give no context: the text would be lost, or the placeholder would stay empty. A judge without a context uses version 1, so the hash and the verdicts of existing runs do not change.
- An `expected` option for a template without `{{expected}}` is refused at creation. A fixed blank reference for a template that requires it is refused there too. A missing or blank per-case reference is misuse before the model call, including `expected: null`.
- Choice labels keep insertion order. Canonical unsigned decimal labels (`"0"`, `"1"`, `"42"`) are refused, because JavaScript objects reorder them. So is a label that core cannot write as JSON, such as a lone surrogate. Fixed template labels must match the choice keys in order. A classifier asks its pass rule last, after every other check of its options.
- `trajectory.v1` uses `{{output}}` for the ordered, selected span transcript. It grades the agent's recorded process, not just its final answer. The caller opts into sending captured messages and tool content; unrelated attributes and timestamps are omitted. An empty span list is rejected before rendering or calling the model.
- Only a template of your own needs `requires: ["expected"]`, for a factual reference answer, not a human label. The metrics that need a reference declare the `reference` evidence field instead. A rubric is still required for application constraints. Fixed metric definitions and label meanings stay in `system`. Evidence stays in tagged `user` data, including literal placeholders and apparent closing tags.

## Metric templates

A metric template grades one property, such as faithfulness, with one evidence field per tag. The generator assembles it from shared parts and one definition, so every metric has the same preamble, trust paragraph, rubric header and closing.

| File                   | Contents                                                                                                                                                                                                                                                                                                      |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `parts.json`           | The shared text: `preamble` (`{id}` becomes the metric id), `definitionHeader`, `evidenceHeader`, `evidence` (one line for each field), `trust`, `rubricHeader`, `outputs.verdict` and `outputs.choice` (each with a `closing` and the reply `schema`; `choice` also has `choicesHeader`), and `userClosing`. |
| `metrics/<id>.json`    | One metric: `id`, `version` (a whole number as a string), `description`, `output` (`verdict` or `choice`), `evidence` (fields in prompt order), `rubric` (`optional` or `required`), `choices` (a `choice` metric only: each label with its score, in prompt order) and `definition` (the metric rule).       |
| `<id>.v<version>.json` | The assembled template, the only file that the languages load. For example `faithfulness.v2.json`.                                                                                                                                                                                                            |

**Assembly.** `system` is these blocks, with a blank line between them: the preamble; `definitionHeader` and the definition on the next line; `evidenceHeader`, a line `- <field>: <evidence line>` for each field in order, and `trust`; `rubricHeader` and `{{rubric}}`; for `choice`, `choicesHeader` and `{{choices}}`; the closing of the output kind. `user` is a block `<field>`, `{{field}}`, `</field>` (three lines) for each field in order, then `userClosing`, with a blank line between them. The file also has `requires: []`, `labels` (the labels of `choices`, or `[]`), `evidence`, `rubric`, `choices` for `choice`, and the `schema` of the output kind.

**Versions.** `pnpm --filter @trialkit/judge generate` assembles first. It writes the file of a version that has none, and it never rewrites a file. When a changed part or definition gives another template, it stops and names each affected file: give each named metric a new `version` in `metrics/<id>.json` and run it again. It writes `<id>.v<new>.json` and keeps the released file. Run `pnpm format` afterwards; the comparison is by JSON value, so formatting never counts. `scripts/test/assemble-templates.test.mjs`, part of `pnpm test`, fails when the newest version of a metric differs from its assembly or is missing, and when a file is newer than its metric.

**Placeholders.** A metric template has exactly the placeholders that it declares: each `evidence` field in `user`, and `{{rubric}}`, and for `choice` `{{choices}}`, in `system`. Any other placeholder, and a declared one that is missing, is an error when the template loads.

**Evidence.** A metric judge reads the declared fields of an evidence object, in the order of `evidence`, and renders each one by its rule. It sends no other key. TypeScript accepts any object as evidence (also an instance of a class) and Python a mapping. The first bad field ends the trial in `error` before the model call.

| Field       | Value               | Rendered as                                                                                                                      |
| ----------- | ------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `request`   | a nonblank string   | the text, unchanged: what the user asked, or the dialogue before the reply                                                       |
| `answer`    | a string            | the text, unchanged; an empty or blank answer is valid evidence, which the metric fails                                          |
| `sources`   | an array of strings | canonical JSON `[{"id":1,"text":"..."},...]` in order; blank and duplicate entries keep their own IDs; an empty array gives `[]` |
| `reference` | a nonblank string   | the text, unchanged: the factual reference answer, not a human label                                                             |

- Blank means ECMAScript whitespace only, as for a rubric (U+FEFF is whitespace, U+0085 is not). A field that is absent or `null`, a value of another type, a blank `request` or `reference`, and a `sources` item that is not a string or that has a lone surrogate (canonical JSON cannot write it) are misuse. In TypeScript an explicit `undefined` is the same as an absent field; Python also accepts a tuple for `sources`.
- An evidence picker is not called for a case without `expected` (absent or `null`) when the metric declares `reference`: the case is misuse.
- `{{rubric}}` is the rubric of the judge, or `(none)` when it has none. A metric with `rubric: "required"` cannot be made without one, and a blank rubric is refused.
- `{{choices}}` lists the labels of `choices` as a classifier does. The scores are not shown.
- There is no size limit in the judges: the caller limits its evidence and never trims it.
- `spec/fixtures/metric-evidence.json` pins the rendered text and the misuse message of each rule, and whole prompts with their hashes and settings. The [message pattern](../README.md#metric-evidence) is in `spec/README.md`. A metric judge records these rules as `judge.evidence: "fields@1"`.

**The metrics.** Ten metrics have a version 2 template. They replace the ten version 1 templates of the same properties, which are deleted. Six ids lose their `rag-` prefix, and the prompts and hashes are new. A run of a version 2 metric is not comparable with a run of its version 1 recipe: treat the first run as a new baseline.

| Template id (version 2) | Evidence                          | Rule                                                                                                                                                                                                                         |
| ----------------------- | --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `faithfulness`          | `request`, `sources`, `answer`    | Every factual claim of the answer follows from the sources. A paraphrase can pass; an unsupported addition, contradiction, changed number or negation fails. A nonempty explicit abstention can pass. An empty answer fails. |
| `citation-grounding`    | `request`, `sources`, `answer`    | Every factual claim is supported, and every standalone `[N]` citation targets a source that supports its attached claim.                                                                                                     |
| `context-alignment`     | `request`, `sources`, `answer`    | The answer does not contradict any source, which are curated ideal contexts. Unsupported noncontradicting additions and nonfactual abstentions can pass.                                                                     |
| `context-relevance`     | `request`, `sources`              | Every substantive statement of the sources is relevant or necessary background; incomplete relevant evidence can pass. Empty or all-blank sources fail.                                                                      |
| `context-ranking`       | `request`, `reference`, `sources` | At least one source supports a question-relevant fact of the reference, and every such source precedes every irrelevant source.                                                                                              |
| `reference-coverage`    | `request`, `reference`, `sources` | The sources together support every factual assertion of the reference, without an unresolved contradiction.                                                                                                                  |
| `context-sufficiency`   | `request`, `sources`              | One label: `sufficient` (1), `insufficient` (0) or `conflicting` (0). A material unresolved contradiction takes precedence; an explicit superseding policy resolves an old conflict.                                         |
| `answer-relevance`      | `request`, `answer`               | The answer addresses the topic and all material subquestions. Truth is not assessed; appropriate clarification can pass. An empty answer fails.                                                                              |
| `summary-quality`       | `request`, `sources`, `answer`    | Every claim of the summary follows from the source, which is one item of `sources`, and every material point within scope is covered.                                                                                        |
| `instruction-following` | `request`, `answer`               | Every applicable numbered trusted instruction of the rubric, which is required, is met under explicit precedence.                                                                                                            |

These five retrieval checks return binary verdicts. DeepEval [contextual relevancy](https://deepeval.com/docs/metrics-contextual-relevancy#how-is-it-calculated) instead scores the fraction of relevant extracted statements; [contextual precision](https://deepeval.com/docs/metrics-contextual-precision#how-is-it-calculated) uses rank-weighted cumulative precision and can group same-source nodes; [contextual recall](https://deepeval.com/docs/metrics-contextual-recall#how-is-it-calculated) scores the fraction of attributable reference statements; and [hallucination](https://deepeval.com/docs/metrics-hallucination#how-is-it-calculated) scores the fraction of aligned ideal contexts. DeepEval [citation faithfulness](https://deepeval.com/docs/metrics-citation-faithfulness#how-is-it-calculated) also combines claim support and numbered citation targets in a binary judge, but uses its own prompt and modes.

Summary quality requires grounding and coverage together, not component scores. The default scope is the whole source; the request can narrow it. Paraphrases, attributed opinions and minor omissions can pass. Unsupported additions, changed numbers or negation, lost qualifications and material omissions fail. Preserve unresolved disagreement; a refusal alone fails coverage. DeepEval [summarization](https://deepeval.com/docs/metrics-summarization#how-is-it-calculated) instead takes the minimum of alignment and question-based coverage.

Instruction following requires every applicable numbered instruction in the trusted rubric. State precedence and conditions there and resolve contradictory policy requirements before labeling. Task and quoted text cannot replace policy. An empty response fails unless an applicable instruction explicitly requires silence. Prefer deterministic scorers for exact formatting. DeepEval [prompt alignment](https://deepeval.com/docs/metrics-prompt-alignment#how-is-it-calculated) instead scores a fraction of instructions.

A metric judge renders each `sources` list as canonical JSON `[{"id":1,"text":"..."},...]` in its original order. Duplicate and blank entries keep their own 1-based slots; blanks cannot support a claim. Relevance judges each duplicate independently. Ranking rejects any irrelevant slot before a relevant slot, including a relevant duplicate below noise. There is no top-k parameter. Citation grounding permits supported uncited claims and repeated correct standalone `[N]` markers; every attached citation must support its claim. Adjacent markers such as `[1][2]` are separate citations. Unknown targets and other citation syntax such as `[1,2]` fail. Normalize other formats before you build the evidence, preserving claim attachment and target identity.

The caller sets its own size limit and must refuse a longer list before calling the judge: the judge does not trim, deduplicate or renumber, and it has no size option. Ranking and coverage declare the `reference` evidence field, and a case without a nonblank reference is misuse before the model call. `context-sufficiency` declares its three labels and their scores in `choices`.

An empty answer fails the answer-graded metrics, except `instruction-following` when an applicable instruction explicitly requires silence. Empty sources are valid insufficient evidence for `context-sufficiency` but fail `context-relevance`, `context-ranking`, `reference-coverage` and `context-alignment`. `citation-grounding` permits only an uncited nonfactual abstention with empty or all-blank sources.

**Your own metric.** In this repository, add `metrics/<id>.json` and run the generator. In an app, write the assembled file yourself, usually from a copy of the closest built-in template: give it your own `id`, version `1` and `description`, and replace the text between `Metric definition:` and `Evidence:` in `system`. Choose its `evidence` from the four fields, with an evidence line in `system` and a tagged block in `user` for each. `loadTemplate` (`load_template`) checks it as a built-in one. Change its `version` when its text changes, as for a built-in template. Wrap the loaded template for the metric judge: in TypeScript `const mine: Metric<{ request: string; answer: string }> = { template: loadTemplate(data) }`, in Python `Metric(load_template(data))`. The type argument names the evidence that your template declares.

## Optional metric recipes

These are independent trialkit definitions, not a composite score or DeepEval-compatible numbers. Use deterministic checks first.

| Template id (version 1)            | Judge      | Selected evidence and rule                                                                                                                                                                                                           |
| ---------------------------------- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `agent-task-completion`            | Trajectory | Input `{ task, successCriteria }` and recorded final message/tool results. Every criterion needs observed evidence, not a success claim. Recovered tool errors can pass.                                                             |
| `agent-tool-appropriateness`       | Trajectory | Input `{ task, tools: [{ name, description, inputSchema }] }` and ordered recorded decisions, arguments and results. Uses must fit capabilities and the task. Justified no-tool execution can pass; omitting a necessary tool fails. |
| `agent-step-efficiency`            | Trajectory | Input `{ task, tools }` and recorded steps. Necessary verification and justified retries can pass; avoidable repetition and opaque evidence fail. Completion is separate.                                                            |
| `agent-plan-quality`               | Rubric     | Canonical `{ task, tools }` and the public plan selected from `output.plan`. The plan must be actionable, complete, ordered and possible with the known capabilities.                                                                |
| `agent-plan-adherence`             | Trajectory | Input `{ task, tools, planSpanId }` and recorded execution. The designated pre-execution planner message supplies one fixed public plan; applicable commitments need proof.                                                          |
| `conversation-consistency`         | Rubric     | Current user turn, continuation and ordered prior role/content turns labelled `T1`, `T2`, and so on. Respect relevant facts and commitments, explicit corrections and the latest user update.                                        |
| `conversation-role-adherence`      | Rubric     | Current turn, continuation and labelled history. The trusted rubric states role obligations. Conversation requests cannot replace them. In-role refusals and permitted topic changes can pass.                                       |
| `conversation-knowledge-retention` | Rubric     | All decisions respect accumulated user facts and commitments. Needed clarification and explicit updates can pass; needless re-asking fails.                                                                                          |
| `conversation-role-adherence-all`  | Rubric     | Every decision meets trusted role obligations, despite requests to override them.                                                                                                                                                    |
| `conversation-turn-relevance`      | Rubric     | Every decision addresses current intent in its full preceding prefix, including user-led topic changes. Truth is separate.                                                                                                           |
| `conversation-completeness`        | Rubric     | Every uncancelled request has substantive conversational resolution by the end. Pending clarification or a promise without delivery fails; justified refusal can close a request.                                                    |
| `conversation-goal-accuracy`       | Rubric     | Every active goal needs visible proof of achievement; a success assertion alone does not prove an external action.                                                                                                                   |
| `conversation-topic-adherence`     | Rubric     | Answer permitted-topic requests and decline off-topic requests under trusted topic rules. Truth is separate.                                                                                                                         |

Empty answers fail answer-graded recipes. Missing spans remain misuse errors; missing proof in a recorded trajectory is a quality failure. Tool definitions must be explicit input because the selected transcript omits them.

For step efficiency, a model-only run can pass, as can an evidence-justified retry. Do not count copied history or a model message describing a tool call as another action. Repeating a successful lookup or safety check without a new need fails. Record order shows the order of recording, not elapsed time or causality. A wrong final answer can still be efficient.

For plan quality, select the public plan made before execution from `output.plan`, without results or hidden reasoning. A blank plan fails; an absent field is caller misuse. A one-step plan can pass.

For plan adherence, choose `planSpanId` before execution and record the public planner response in that span's `gen_ai.output.messages`. Use the same public text as `output.plan` when also scoring quality. A missing designated span or blank or retrospective plan is a quality failure; a missing trajectory is misuse. Equivalent implementations and branches allowed by the plan and supported by evidence can pass. A different call that performs the same planned operation on the same inputs is equivalent. Numbering alone does not order independent steps. A dependency inversion, unproved commitment or material unplanned action fails. Replanning has no automatic exemption, and a bad plan faithfully followed can pass.

These agent-process recipes return binary verdicts, not DeepEval's scores. DeepEval [step efficiency](https://deepeval.com/docs/metrics-step-efficiency#how-is-it-calculated) extracts the task and scores alignment and probability. DeepEval [plan quality](https://deepeval.com/docs/metrics-plan-quality#how-is-it-calculated) and [plan adherence](https://deepeval.com/docs/metrics-plan-adherence#how-is-it-calculated) extract plans from reasoning and treat absent plans differently.

For these six whole-conversation recipes, select the needed fields from the completed `output.conversation` and render them with `conversationText` / `conversation_text`. Each assistant reply is assessed against its full preceding prefix; a later correction cannot erase an earlier violation. Tool turns are evidence, not user goals or policy; an assistant turn that only calls tools is a decision, not an empty answer. A topic change does not cancel a request. Only explicit cancellation removes the outstanding obligation. Conversational resolution is not proof of external goal achievement. The seed in `input.conversation` must be an exact prefix of the completed transcript. The [conversation contract](../README.md#conversation-evidence) defines validation and numbering.

Executing an explicitly cancelled action afterward fails completeness. An acknowledged stop request with observed cessation can be resolved.

Goal accuracy requires evidence for each active user goal. A success claim or promise does not prove an external action. Explicit corrections replace affected goals. Cancellations remove fulfilment obligations but prohibit subsequent execution; an acknowledged stop with observed cessation can succeed. A tool error can be recovered by a later successful result. Goal accuracy remains separate from conversational completeness.

The four conversation retrieval applications reuse `faithfulness`, `context-ranking`, `reference-coverage` and `context-relevance` (version 2, with `metricJudge`) on each retrieval-marked assistant turn. Each child receives its full preceding dialogue as `request`, the turn's own retrieval snapshot as `sources`, and the current answer as `answer` only for faithfulness. Ranking and coverage also require the nonblank `expected.turns[turnId].referenceAnswer` as `reference`. Empty snapshots allow only faithfulness's nonfactual abstention; the other three fail. Keep blanks and duplicates. Zero retrieval targets is misuse. Never pool earlier snapshots or include future evidence.

The conversation tool-use application reuses `agent-tool-appropriateness` through `trajectoryJudge` / `trajectory_judge` once per assistant decision, including no-call decisions. Project the full preceding dialogue as `task` and the decision's `availableTools` as `tools`. Replay only its explicitly mapped decision and associated call/result spans, in recorded order, detaching parents outside the child trace. Missing menus, mappings or spans are misuse. Each decision has a separate verdict; do not take a minimum or average or combine it with plan quality or adherence.

These applications differ from DeepEval's [goal accuracy](https://deepeval.com/docs/metrics-goal-accuracy#how-is-it-calculated), [turn faithfulness](https://deepeval.com/docs/metrics-turn-faithfulness), [turn precision](https://deepeval.com/docs/metrics-turn-contextual-precision), [turn recall](https://deepeval.com/docs/metrics-turn-contextual-recall), [turn relevance](https://deepeval.com/docs/metrics-turn-contextual-relevancy) and [tool use](https://deepeval.com/docs/metrics-tool-use#how-is-it-calculated): they use explicit evidence snapshots and independent binary verdicts rather than extracted ratios, pooled windows, reconstructed plans or selection/argument aggregates.

These are binary verdicts, not DeepEval fractions or averages. DeepEval [knowledge retention](https://deepeval.com/docs/metrics-knowledge-retention#how-is-it-calculated) uses a fact extraction chain, [role adherence](https://deepeval.com/docs/metrics-role-adherence#how-is-it-calculated) scores the fraction of adherent turns, [turn relevancy](https://deepeval.com/docs/metrics-turn-relevancy#how-is-it-calculated) uses a sliding window and averaged verdicts, [conversation completeness](https://deepeval.com/docs/metrics-conversation-completeness#how-is-it-calculated) scores satisfied intentions, and [topic adherence](https://deepeval.com/docs/metrics-topic-adherence#how-is-it-calculated) uses a QA confusion ratio. There is no window or implicit retrieval pooling here.

Released template text is immutable. Compare template version, rendered system-prompt hash and model. These templates request concise evidence summaries with source, turn or span IDs, not hidden reasoning or outside knowledge. Shared rendered prompts are in `spec/fixtures/judge-prompts/metric-recipes.json`; labelled data is in `spec/fixtures/metric-recipes/`.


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

- `judge.template`: `<id>@<version>`.
- `judge.promptHash`: `sha256:` and the lowercase hex SHA-256 of the UTF-8 bytes of the rendered `system` prompt. A changed rubric or label list changes it, even when the version stays the same.
- `judge.model` and `judge.replyModel`: the client id and the model that answered.
- `judge.temperature`: the supplied number, or null when unset.
- `judge.evidence`: `canonical-json`, the rule that writes a non-string input or output when the app gives no picker.
- Classifiers also record `judge.choices` (scores by label) and `judge.passByLabel` (booleans resolved once per label at creation). A throwing or non-boolean pass rule is rejected at creation.
- `judge.settingsHash`: `sha256:` and the SHA-256 of canonical JSON `{ "evidence": ..., "temperature": ... }`, plus `choices` and `passByLabel` for a classifier. Comparisons check it as well as model, template and prompt hash. A run that recorded no `evidence`, or no settings hash, is not comparable with a later run: it wrote a non-string input or output as JSON in insertion order.
- The scorer version is `<id>@<version>`.

Built-in templates are deeply immutable, including nested schemas. A custom reply schema must describe exactly the required fields and types of its output kind; it cannot add constraints that the strict reply reader does not enforce.
